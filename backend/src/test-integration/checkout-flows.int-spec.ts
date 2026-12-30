import { ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PaymentStatus } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { Job, Queue } from 'bull';
import { AsaasApiException } from '../asaas/asaas.service';
import { PrismaService } from '../common/prisma/prisma.service';
import { PublicCheckoutService } from '../modules/public-checkout/public-checkout.service';
import { WebhookInboxService } from '../modules/webhooks/webhook-inbox.service';
import { WebhooksProcessor } from '../modules/webhooks/webhooks.processor';
import {
  FakeAsaas,
  createCharge,
  createPayment,
  createPrisma,
  createSubaccount,
  quietLogs,
  resetDatabase,
} from './harness';

const WALLET = '33333333-cccc-4ccc-8ccc-333333333333';

let prisma: PrismaService;

beforeAll(() => {
  prisma = createPrisma();
});
afterAll(async () => {
  await prisma.$disconnect();
});
beforeEach(async () => {
  quietLogs();
  await resetDatabase(prisma);
});
afterEach(() => jest.restoreAllMocks());

function checkout(asaas: FakeAsaas) {
  const config = { get: () => undefined } as unknown as ConfigService;
  return new PublicCheckoutService(prisma, asaas.asService(), config);
}

function processor(asaas: FakeAsaas) {
  const config = { get: (_key: string, fallback?: string) => fallback } as ConfigService;
  const queue = { client: { status: 'ready' }, add: jest.fn().mockResolvedValue({}), getJob: jest.fn().mockResolvedValue(null) };
  const inbox = new WebhookInboxService(prisma, config, queue as unknown as Queue);
  return new WebhooksProcessor(prisma, asaas.asService(), inbox);
}

async function sale() {
  const sub = await createSubaccount(prisma, WALLET);
  const customer = await prisma.customer.create({
    data: { name: 'Paciente', cpfCnpj: '12345678909', asaasCustomerId: 'cus_1' },
  });
  const charge = await createCharge(prisma, {
    orderStatus: 'READY',
    splits: [{ subaccountId: sub.id, calculatedValue: '90.00' }],
  });
  await prisma.charge.update({
    where: { id: charge.id },
    data: { customerId: customer.id, publicToken: randomUUID(), maxInstallments: 1, expiresAt: new Date(Date.now() + 86_400_000) },
  });
  return { sub, charge: await prisma.charge.findUniqueOrThrow({ where: { id: charge.id } }) };
}

describe('Checkout consistente com webhook e sync', () => {
  it('webhook RECEIVED antes do checkout: leitura CONFIRMED atrasada não rebaixa nem troca o paidAt', async () => {
    const { charge } = await sale();
    const paidAt = new Date('2026-11-30T12:00:00Z');
    const pix = await createPayment(prisma, charge.id, { providerPaymentId: 'pay_pix', status: PaymentStatus.PENDING });
    await prisma.charge.update({ where: { id: charge.id }, data: { orderStatus: 'PENDING_PAYMENT' } });

    const asaas = new FakeAsaas()
      .on('GET', '/payments/pay_pix', { id: 'pay_pix', status: 'RECEIVED', value: 110, netValue: 108 });
    const log = await prisma.webhookLog.create({
      data: {
        providerEventId: 'evt_r',
        event: 'PAYMENT_RECEIVED',
        payload: { id: 'evt_r', event: 'PAYMENT_RECEIVED', payment: { id: 'pay_pix', status: 'RECEIVED' } },
        status: 'RECEIVED',
      },
    });
    await processor(asaas).handleWebhookEvent({ data: { webhookLogId: log.id } } as Job<{ webhookLogId: string }>);
    await prisma.payment.update({ where: { id: pix.id }, data: { paidAt } });

    // Paciente volta ao checkout e escolhe cartão; o Asaas ainda responde CONFIRMED.
    asaas.on('GET', '/payments/pay_pix', { id: 'pay_pix', status: 'CONFIRMED' });
    const result = await checkout(asaas).startPayment(charge.publicToken!, { method: 'CARD' });

    expect(result).toEqual({ orderStatus: 'PAID' });
    const after = await prisma.payment.findUniqueOrThrow({ where: { id: pix.id }, include: { charge: true } });
    expect(after.status).toBe(PaymentStatus.RECEIVED);
    expect(after.paidAt?.toISOString()).toBe(paidAt.toISOString());
    expect(after.charge.orderStatus).toBe('PAID');
    expect(after.charge.status).toBe('RECEIVED');
    expect(asaas.count('POST', '/payments')).toBe(0);
  });

  it('POST com timeout não duplica a cobrança: a próxima tentativa recupera pelo externalReference', async () => {
    const { charge } = await sale();
    const asaas = new FakeAsaas().on(
      'POST',
      '/payments',
      new AsaasApiException(undefined, [], { kind: 'TIMEOUT', outcomeUnknown: true }),
    );
    const service = checkout(asaas);

    await expect(service.startPayment(charge.publicToken!, { method: 'PIX' })).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
    const [failed] = await prisma.payment.findMany({ where: { chargeId: charge.id } });
    expect(failed.status).toBe(PaymentStatus.FAILED);
    expect(failed.failureReason).toBe('ASAAS_OUTCOME_UNKNOWN_TIMEOUT');

    // O Asaas tinha criado a cobrança apesar do timeout.
    asaas
      .on('GET', /externalReference=canfy-payment-/, { data: [{ id: 'pay_late', status: 'PENDING' }] })
      .on('GET', '/payments/pay_late/pixQrCode', { encodedImage: 'QR', payload: 'PAYLOAD' });

    const result = await service.startPayment(charge.publicToken!, { method: 'PIX' });

    expect(result.orderStatus).toBe('PENDING_PAYMENT');
    expect(asaas.count('POST', '/payments')).toBe(1);
    const payments = await prisma.payment.findMany({ where: { chargeId: charge.id } });
    expect(payments).toHaveLength(1);
    expect(payments[0]).toMatchObject({ providerPaymentId: 'pay_late', status: 'PENDING', failureReason: null });
    const events = await prisma.paymentStateEvent.findMany({ where: { paymentId: payments[0].id } });
    expect(events.map((event) => `${event.fromStatus}->${event.toStatus}`)).toContain('FAILED->PENDING');
  });

  it('ausência imediata no Asaas não libera nova cobrança; só depois da janela de acomodação', async () => {
    const { charge } = await sale();
    const asaas = new FakeAsaas().on(
      'POST',
      '/payments',
      new AsaasApiException(undefined, [], { kind: 'TIMEOUT', outcomeUnknown: true }),
    );
    const service = checkout(asaas);
    await expect(service.startPayment(charge.publicToken!, { method: 'PIX' })).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );

    // Nova tentativa logo em seguida, por Pix ou por cartão: a listagem ainda
    // não mostra a cobrança, mas isso não prova que ela não existe.
    asaas.on('GET', /externalReference=canfy-payment-/, { data: [] });
    for (const method of ['PIX', 'CARD'] as const) {
      await expect(service.startPayment(charge.publicToken!, { method })).rejects.toBeInstanceOf(
        ServiceUnavailableException,
      );
    }
    expect(asaas.count('POST', '/payments')).toBe(1);
    let payments = await prisma.payment.findMany({ where: { chargeId: charge.id } });
    expect(payments).toHaveLength(1);
    expect(payments[0].failureReason).toBe('ASAAS_OUTCOME_UNKNOWN_TIMEOUT');

    // Passada a janela (11 min), a ausência encerra a tentativa e o novo
    // pagamento é criado normalmente.
    await prisma.payment.update({
      where: { id: payments[0].id },
      data: { createdAt: new Date(Date.now() - 11 * 60_000) },
    });
    asaas
      .on('POST', '/payments', { id: 'pay_new', status: 'PENDING' })
      .on('GET', '/payments/pay_new/pixQrCode', { encodedImage: 'QR', payload: 'PAYLOAD' });

    const result = await service.startPayment(charge.publicToken!, { method: 'PIX' });

    expect(result.orderStatus).toBe('PENDING_PAYMENT');
    expect(asaas.count('POST', '/payments')).toBe(2);
    payments = await prisma.payment.findMany({ where: { chargeId: charge.id }, orderBy: { createdAt: 'asc' } });
    expect(payments).toHaveLength(2);
    expect(payments[0].failureReason).toBe('ASAAS_OUTCOME_NOT_FOUND_TIMEOUT');
    expect(payments[1]).toMatchObject({ providerPaymentId: 'pay_new', status: 'PENDING' });
  });

  it('recusa por wallet bloqueada registra a restrição citada; cobrança aceita depois a encerra', async () => {
    const { charge, sub } = await sale();
    const asaas = new FakeAsaas().on(
      'POST',
      '/payments',
      new AsaasApiException(400, ['invalid_action'], {
        kind: 'FINANCIAL_RESTRICTION',
        financialRestriction: 'SPLIT_WALLET_BLOCKED',
        walletIds: [WALLET],
      }),
    );
    const service = checkout(asaas);

    await expect(service.startPayment(charge.publicToken!, { method: 'PIX' })).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
    let subaccount = await prisma.subaccount.findUniqueOrThrow({ where: { id: sub.id } });
    expect(subaccount.splitRestrictionCode).toBe('SPLIT_WALLET_BLOCKED');
    const [failed] = await prisma.payment.findMany({ where: { chargeId: charge.id } });
    expect(failed.failureReason).toBe('ASAAS_HTTP_400_INVALID_ACTION_SPLIT_WALLET_BLOCKED');
    const order = await prisma.charge.findUniqueOrThrow({ where: { id: charge.id } });
    expect(order.orderStatus).toBe('READY');

    asaas
      .on('POST', '/payments', { id: 'pay_ok', status: 'PENDING' })
      .on('GET', '/payments/pay_ok/pixQrCode', { encodedImage: 'QR', payload: 'PAYLOAD' });
    await service.startPayment(charge.publicToken!, { method: 'PIX' });

    // Recusa definitiva não gerou consulta de recuperação.
    expect(asaas.count('GET', /externalReference=/)).toBe(0);
    subaccount = await prisma.subaccount.findUniqueOrThrow({ where: { id: sub.id } });
    expect(subaccount.splitRestrictionCode).toBeNull();
    expect(subaccount.splitRestrictionClearedAt).not.toBeNull();
    // Split enviado sem alteração de destinatário nem valor.
    const splitRows = await prisma.chargeSplit.findMany({ where: { chargeId: charge.id } });
    expect(splitRows).toHaveLength(1);
    expect(Number(splitRows[0].calculatedValue)).toBe(90);
  });
});
