import { ConfigService } from '@nestjs/config';
import { PaymentStatus } from '@prisma/client';
import { Job, Queue } from 'bull';
import { AsaasApiException } from '../asaas/asaas.service';
import { PrismaService } from '../common/prisma/prisma.service';
import { reconcileInstallmentGroup } from '../modules/public-checkout/installment-reconciliation';
import { SyncService } from '../modules/sync/sync.service';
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

const WALLET_A = '11111111-aaaa-4aaa-8aaa-111111111111';
const WALLET_B = '22222222-bbbb-4bbb-8bbb-222222222222';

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

function makeInbox(env: Record<string, string> = {}) {
  const config = { get: (key: string, fallback?: string) => env[key] ?? fallback } as ConfigService;
  const queue = { client: { status: 'ready' }, add: jest.fn().mockResolvedValue({}), getJob: jest.fn().mockResolvedValue(null) };
  return { inbox: new WebhookInboxService(prisma, config, queue as unknown as Queue), queue };
}

function makeProcessor(asaas: FakeAsaas, env: Record<string, string> = {}) {
  const { inbox } = makeInbox(env);
  return { processor: new WebhooksProcessor(prisma, asaas.asService(), inbox), inbox };
}

let eventSeq = 0;
async function deliver(
  processor: WebhooksProcessor,
  event: string,
  payment: Record<string, unknown>,
  extra: Record<string, unknown> = {},
) {
  const payload = { id: 'evt_' + ++eventSeq, event, payment, ...extra };
  const log = await prisma.webhookLog.create({
    data: { providerEventId: payload.id, event, payload: payload as object, status: 'RECEIVED' },
  });
  await processor.handleWebhookEvent({ data: { webhookLogId: log.id } } as Job<{ webhookLogId: string }>);
  return prisma.webhookLog.findUniqueOrThrow({ where: { id: log.id } });
}

async function stateOf(paymentId: string) {
  const payment = await prisma.payment.findUniqueOrThrow({ where: { id: paymentId }, include: { charge: true } });
  return { payment: payment.status, order: payment.charge.orderStatus, legacy: payment.charge.status };
}

async function paidSale(options: { splits?: Array<{ wallet: string; value: string }> } = {}) {
  const subs = [];
  for (const split of options.splits ?? [{ wallet: WALLET_A, value: '80.00' }]) {
    subs.push({ sub: await createSubaccount(prisma, split.wallet), value: split.value });
  }
  const charge = await createCharge(prisma, {
    splits: subs.map((item) => ({ subaccountId: item.sub.id, calculatedValue: item.value })),
  });
  const payment = await createPayment(prisma, charge.id, { providerPaymentId: 'pay_main' });
  return { charge, payment, subs: subs.map((item) => item.sub) };
}

describe('Webhooks: cenários preservados', () => {
  it('localiza primeiro por Payment.providerPaymentId e promove Charge para PAID', async () => {
    const { payment } = await paidSale();
    const asaas = new FakeAsaas().on('GET', '/payments/pay_main', {
      id: 'pay_main', status: 'RECEIVED', netValue: 106.5,
      split: [{ id: 'spl_1', walletId: WALLET_A, totalValue: 80, status: 'PENDING' }],
    });
    const { processor } = makeProcessor(asaas);
    const log = await deliver(processor, 'PAYMENT_RECEIVED', { id: 'pay_main', status: 'RECEIVED' });

    expect(log.status).toBe('PROCESSED');
    expect(log.paymentId).toBe(payment.id);
    expect(await stateOf(payment.id)).toEqual({ payment: 'RECEIVED', order: 'PAID', legacy: 'RECEIVED' });
    const stored = await prisma.payment.findUniqueOrThrow({ where: { id: payment.id } });
    expect(Number(stored.netValue)).toBe(106.5);
    expect(stored.paidAt).not.toBeNull();
  });

  it('também promove a Charge para PAID quando o cartão é confirmado', async () => {
    const { charge } = await paidSale();
    const card = await createPayment(prisma, charge.id, { providerPaymentId: 'pay_card_only', billingType: 'CREDIT_CARD' });
    const asaas = new FakeAsaas().on('GET', '/payments/pay_card_only', {
      id: 'pay_card_only', status: 'CONFIRMED', billingType: 'CREDIT_CARD', netValue: 105,
    });
    asaas.on('DELETE', /.*/, { deleted: true });
    const { processor } = makeProcessor(asaas);
    const log = await deliver(processor, 'PAYMENT_CONFIRMED', {
      id: 'pay_card_only', status: 'CONFIRMED', billingType: 'CREDIT_CARD',
    });

    expect(log.status).toBe('PROCESSED');
    expect(await stateOf(card.id)).toMatchObject({ payment: 'CONFIRMED', order: 'PAID' });
  });

  it('cancela no Asaas o outro método pendente quando um pagamento é confirmado', async () => {
    const { charge, payment } = await paidSale();
    const card = await createPayment(prisma, charge.id, { providerPaymentId: 'pay_card', billingType: 'CREDIT_CARD' });
    const asaas = new FakeAsaas()
      .on('GET', '/payments/pay_main', { status: 'CONFIRMED', split: [] })
      .on('GET', '/payments/pay_card', { status: 'PENDING' })
      .on('DELETE', '/payments/pay_card', { deleted: true });
    const { processor } = makeProcessor(asaas);
    await deliver(processor, 'PAYMENT_CONFIRMED', { id: 'pay_main', status: 'CONFIRMED' });

    expect(asaas.count('DELETE', '/payments/pay_card')).toBe(1);
    expect((await stateOf(card.id)).payment).toBe('CANCELLED');
    expect(await stateOf(payment.id)).toMatchObject({ payment: 'CONFIRMED', order: 'PAID' });
  });

  it('não remove o método alternativo se ele também já estiver pago', async () => {
    const { charge } = await paidSale();
    const card = await createPayment(prisma, charge.id, { providerPaymentId: 'pay_card', billingType: 'CREDIT_CARD' });
    const asaas = new FakeAsaas()
      .on('GET', '/payments/pay_main', { status: 'CONFIRMED', split: [] })
      .on('GET', '/payments/pay_card', { status: 'CONFIRMED', split: [] });
    const { processor } = makeProcessor(asaas);
    await deliver(processor, 'PAYMENT_CONFIRMED', { id: 'pay_main', status: 'CONFIRMED' });

    expect(asaas.count('DELETE', /.*/)).toBe(0);
    expect((await stateOf(card.id)).payment).toBe('CONFIRMED');
  });

  it('vincula SplitResult ao paymentId, usa o valor efetivo e só conclui com evidência', async () => {
    const { payment, subs } = await paidSale({
      splits: [{ wallet: WALLET_A, value: '80.00' }, { wallet: WALLET_B, value: '10.00' }],
    });
    const asaas = new FakeAsaas().on('GET', '/payments/pay_main', {
      status: 'RECEIVED',
      split: [
        { id: 'spl_a', walletId: WALLET_A, totalValue: 79.5, status: 'AWAITING_CREDIT' },
        { id: 'spl_b', walletId: WALLET_B, totalValue: 10, status: 'DONE' },
      ],
    });
    const { processor } = makeProcessor(asaas);
    await deliver(processor, 'PAYMENT_RECEIVED', { id: 'pay_main', status: 'RECEIVED' });

    const results = await prisma.splitResult.findMany({ where: { paymentId: payment.id } });
    const byRecipient = Object.fromEntries(results.map((row) => [row.receiverSubaccountId, row]));
    expect(results).toHaveLength(2);
    expect(Number(byRecipient[subs[0].id].value)).toBe(79.5);
    expect(byRecipient[subs[0].id].status).toBe('PENDING');
    expect(byRecipient[subs[0].id].providerStatus).toBe('AWAITING_CREDIT');
    expect(byRecipient[subs[0].id].providerSplitId).toBe('spl_a');
    expect(byRecipient[subs[1].id].status).toBe('COMPLETED');
  });

  it('sem dados de split do Asaas o repasse nasce PENDING com o valor travado', async () => {
    const { payment } = await paidSale();
    const asaas = new FakeAsaas().on('GET', '/payments/pay_main', { status: 'RECEIVED' });
    const { processor } = makeProcessor(asaas);
    await deliver(processor, 'PAYMENT_RECEIVED', { id: 'pay_main', status: 'RECEIVED' });
    const [row] = await prisma.splitResult.findMany({ where: { paymentId: payment.id } });
    expect(row.status).toBe('PENDING');
    expect(Number(row.value)).toBe(80);
  });

  it('reprocessamento é idempotente (um repasse por destinatário)', async () => {
    const { payment } = await paidSale();
    const asaas = new FakeAsaas().on('GET', '/payments/pay_main', {
      status: 'CONFIRMED', split: [{ id: 'spl_a', walletId: WALLET_A, totalValue: 80, status: 'PENDING' }],
    });
    const { processor } = makeProcessor(asaas);
    await deliver(processor, 'PAYMENT_CONFIRMED', { id: 'pay_main', status: 'CONFIRMED' });
    await deliver(processor, 'PAYMENT_CONFIRMED', { id: 'pay_main', status: 'CONFIRMED' });
    expect(await prisma.splitResult.count({ where: { paymentId: payment.id } })).toBe(1);
  });

  it('mapeia PAYMENT_OVERDUE para Payment OVERDUE sem marcar a Charge como paga', async () => {
    const { payment } = await paidSale();
    const { processor } = makeProcessor(new FakeAsaas());
    await deliver(processor, 'PAYMENT_OVERDUE', { id: 'pay_main', status: 'OVERDUE' });
    expect(await stateOf(payment.id)).toMatchObject({ payment: 'OVERDUE', order: 'PENDING_PAYMENT', legacy: 'OVERDUE' });
  });

  it('preserva o estado financeiro durante chargeback em disputa', async () => {
    const { payment } = await paidSale();
    await prisma.payment.update({ where: { id: payment.id }, data: { status: 'CONFIRMED' } });
    await prisma.charge.update({ where: { id: payment.chargeId }, data: { orderStatus: 'PAID' } });
    const { processor } = makeProcessor(new FakeAsaas());
    const log = await deliver(processor, 'PAYMENT_CHARGEBACK_DISPUTE', { id: 'pay_main', status: 'CHARGEBACK_DISPUTE' });
    expect(log.status).toBe('PROCESSED');
    expect(await stateOf(payment.id)).toMatchObject({ payment: 'CONFIRMED', order: 'PAID' });
  });

  it('mapeia PAYMENT_REFUNDED para REFUNDED', async () => {
    const { payment } = await paidSale();
    await prisma.payment.update({ where: { id: payment.id }, data: { status: 'RECEIVED' } });
    await prisma.charge.update({ where: { id: payment.chargeId }, data: { orderStatus: 'PAID' } });
    const { processor } = makeProcessor(new FakeAsaas());
    await deliver(processor, 'PAYMENT_REFUNDED', { id: 'pay_main', status: 'REFUNDED' });
    expect(await stateOf(payment.id)).toMatchObject({ payment: 'REFUNDED', order: 'REFUNDED', legacy: 'REFUNDED' });
  });
});

describe('Webhooks: eventos fora de ordem e duplicados', () => {
  async function paidState(status: PaymentStatus = 'RECEIVED') {
    const sale = await paidSale();
    await prisma.payment.update({ where: { id: sale.payment.id }, data: { status, paidAt: new Date() } });
    await prisma.charge.update({ where: { id: sale.charge.id }, data: { orderStatus: 'PAID', status } });
    return sale;
  }

  it('PAYMENT_OVERDUE atrasado não sobrescreve pagamento confirmado', async () => {
    const { payment } = await paidState('CONFIRMED');
    const { processor } = makeProcessor(new FakeAsaas());
    await deliver(processor, 'PAYMENT_OVERDUE', { id: 'pay_main', status: 'OVERDUE' });
    expect(await stateOf(payment.id)).toMatchObject({ payment: 'CONFIRMED', order: 'PAID' });
  });

  it('PAYMENT_CONFIRMED tardio não rebaixa RECEIVED', async () => {
    const { payment } = await paidState('RECEIVED');
    const asaas = new FakeAsaas().on('GET', '/payments/pay_main', new AsaasApiException(503));
    const { processor } = makeProcessor(asaas);
    await deliver(processor, 'PAYMENT_CONFIRMED', { id: 'pay_main', status: 'CONFIRMED' });
    expect(await stateOf(payment.id)).toMatchObject({ payment: 'RECEIVED', order: 'PAID', legacy: 'RECEIVED' });
  });

  it('PAYMENT_RESTORED não reabre pedido pago; PAYMENT_DELETED sobre pago vira conflito auditado', async () => {
    const { payment } = await paidState('RECEIVED');
    const { processor } = makeProcessor(new FakeAsaas());
    await deliver(processor, 'PAYMENT_RESTORED', { id: 'pay_main', status: 'PENDING' });
    await deliver(processor, 'PAYMENT_DELETED', { id: 'pay_main', status: 'RECEIVED', deleted: true });
    expect(await stateOf(payment.id)).toMatchObject({ payment: 'RECEIVED', order: 'PAID' });
    const conflict = await prisma.paymentStateEvent.findFirst({ where: { paymentId: payment.id, toStatus: 'CONFLICT:CANCELLED' } });
    expect(conflict).not.toBeNull();
    const stored = await prisma.payment.findUniqueOrThrow({ where: { id: payment.id } });
    expect(stored.providerNextCheckAt).not.toBeNull();
  });

  it('PAYMENT_DELETED seguido de PAYMENT_RESTORED reabre o pagamento', async () => {
    const { payment } = await paidSale();
    const { processor } = makeProcessor(new FakeAsaas());
    await deliver(processor, 'PAYMENT_DELETED', { id: 'pay_main', status: 'PENDING', deleted: true });
    expect(await stateOf(payment.id)).toMatchObject({ payment: 'CANCELLED', order: 'READY' });
    await deliver(processor, 'PAYMENT_RESTORED', { id: 'pay_main', status: 'PENDING' });
    expect(await stateOf(payment.id)).toMatchObject({ payment: 'PENDING', order: 'PENDING_PAYMENT' });
  });

  it('estorno de pagamento duplicado não estorna o pedido pago por outro método', async () => {
    const { charge, payment } = await paidState('RECEIVED');
    const duplicate = await createPayment(prisma, charge.id, {
      providerPaymentId: 'pay_dup', billingType: 'CREDIT_CARD', status: 'CONFIRMED', paidAt: new Date(),
    });
    const { processor } = makeProcessor(new FakeAsaas());
    await deliver(processor, 'PAYMENT_REFUNDED', { id: 'pay_dup', status: 'REFUNDED' });
    expect((await stateOf(duplicate.id)).payment).toBe('REFUNDED');
    expect(await stateOf(payment.id)).toMatchObject({ payment: 'RECEIVED', order: 'PAID' });
  });

  it('pagamento confirmado depois de estornado não reabre (estorno é final)', async () => {
    const { payment } = await paidSale();
    await prisma.payment.update({ where: { id: payment.id }, data: { status: 'REFUNDED' } });
    await prisma.charge.update({ where: { id: payment.chargeId }, data: { orderStatus: 'REFUNDED' } });
    const asaas = new FakeAsaas().on('GET', '/payments/pay_main', new AsaasApiException(undefined));
    const { processor } = makeProcessor(asaas);
    await deliver(processor, 'PAYMENT_CONFIRMED', { id: 'pay_main', status: 'CONFIRMED' });
    expect(await stateOf(payment.id)).toMatchObject({ payment: 'REFUNDED', order: 'REFUNDED' });
  });

  it('o mesmo evento entregue em paralelo é processado uma única vez', async () => {
    const { payment } = await paidSale();
    let gets = 0;
    const asaas = new FakeAsaas().on('GET', '/payments/pay_main', () => {
      gets++;
      return { status: 'RECEIVED', split: [] };
    });
    const { processor } = makeProcessor(asaas);
    const log = await prisma.webhookLog.create({
      data: {
        providerEventId: 'evt_parallel', event: 'PAYMENT_RECEIVED', status: 'RECEIVED',
        payload: { id: 'evt_parallel', event: 'PAYMENT_RECEIVED', payment: { id: 'pay_main', status: 'RECEIVED' } },
      },
    });
    const job = { data: { webhookLogId: log.id } } as Job<{ webhookLogId: string }>;
    await Promise.all([1, 2, 3, 4].map(() => processor.handleWebhookEvent(job)));
    expect(gets).toBe(1);
    const stored = await prisma.webhookLog.findUniqueOrThrow({ where: { id: log.id } });
    expect(stored).toMatchObject({ status: 'PROCESSED', attempts: 1 });
    expect((await stateOf(payment.id)).payment).toBe('RECEIVED');
  });

  it('falha transitória é reagendada no banco e desiste após o limite', async () => {
    await paidSale();
    const asaas = new FakeAsaas().on('GET', '/payments/pay_main', new AsaasApiException(502));
    // Sem fallback: o evento CONFIRMED usa o payload, então força falha no banco do pagamento.
    const { processor } = makeProcessor(asaas, { WEBHOOK_MAX_ATTEMPTS: '2' });
    jest.spyOn(processor as never, 'handlePaymentConfirmed' as never).mockRejectedValue(new AsaasApiException(502) as never);
    const first = await deliver(processor, 'PAYMENT_CONFIRMED', { id: 'pay_main', status: 'CONFIRMED' });
    expect(first.status).toBe('RECEIVED');
    expect(first.errorMessage).toBe('RETRY_SCHEDULED:ASAAS_PROVIDER_UNAVAILABLE_502');
    expect(first.nextAttemptAt!.getTime()).toBeGreaterThan(Date.now());

    await processor.handleWebhookEvent({ data: { webhookLogId: first.id } } as Job<{ webhookLogId: string }>);
    const second = await prisma.webhookLog.findUniqueOrThrow({ where: { id: first.id } });
    expect(second.status).toBe('FAILED');
    expect(second.errorMessage).toBe('GAVE_UP:ASAAS_PROVIDER_UNAVAILABLE_502');
  });
});

describe('Repasses (split) por destinatário', () => {
  async function confirmedTwoRecipients() {
    const sale = await paidSale({
      splits: [{ wallet: WALLET_A, value: '80.00' }, { wallet: WALLET_B, value: '10.00' }],
    });
    const splits = [
      { id: 'spl_a', walletId: WALLET_A, totalValue: 80, status: 'PENDING' },
      { id: 'spl_b', walletId: WALLET_B, totalValue: 10, status: 'PENDING' },
    ];
    const asaas = new FakeAsaas().on('GET', '/payments/pay_main', { status: 'RECEIVED', split: splits });
    const { processor } = makeProcessor(asaas);
    await deliver(processor, 'PAYMENT_RECEIVED', { id: 'pay_main', status: 'RECEIVED' });
    return { ...sale, processor, splits, asaas };
  }

  async function statuses(paymentId: string) {
    const rows = await prisma.splitResult.findMany({ where: { paymentId }, include: { receiver: true } });
    return Object.fromEntries(rows.map((row) => [row.receiver.walletId, row.status]));
  }

  it('PAYMENT_SPLIT_DONE conclui só o split identificado (additionalInfo.splitId)', async () => {
    const { payment, processor, splits } = await confirmedTwoRecipients();
    await deliver(processor, 'PAYMENT_SPLIT_DONE', { id: 'pay_main', status: 'RECEIVED', split: splits },
      { additionalInfo: { splitId: 'spl_a' } });
    expect(await statuses(payment.id)).toEqual({ [WALLET_A]: 'COMPLETED', [WALLET_B]: 'PENDING' });

    await deliver(processor, 'PAYMENT_SPLIT_DONE', {
      id: 'pay_main', status: 'RECEIVED', split: [{ ...splits[0], status: 'DONE' }, splits[1]],
    }, { additionalInfo: { splitId: 'spl_b' } });
    expect(await statuses(payment.id)).toEqual({ [WALLET_A]: 'COMPLETED', [WALLET_B]: 'COMPLETED' });
  });

  it('evento antigo não desfaz liquidação; estorno posterior à liquidação é registrado', async () => {
    const { payment, processor, splits } = await confirmedTwoRecipients();
    await deliver(processor, 'PAYMENT_SPLIT_DONE', { id: 'pay_main', status: 'RECEIVED', split: splits },
      { additionalInfo: { splitId: 'spl_a' } });
    // Evento antigo (split ainda PENDING no payload) chega depois.
    await deliver(processor, 'PAYMENT_SPLIT_DIVERGENCE_BLOCK_FINISHED', { id: 'pay_main', status: 'RECEIVED', split: splits });
    expect((await statuses(payment.id))[WALLET_A]).toBe('COMPLETED');

    await deliver(processor, 'PAYMENT_REFUNDED', {
      id: 'pay_main', status: 'REFUNDED',
      split: splits.map((row) => ({ ...row, status: 'REFUNDED' })),
    });
    expect(await statuses(payment.id)).toEqual({ [WALLET_A]: 'REFUNDED', [WALLET_B]: 'REFUNDED' });
    expect((await stateOf(payment.id)).order).toBe('REFUNDED');
  });

  it('split cancelado por WALLET_UNABLE_TO_RECEIVE registra a restrição da subconta, e liquidação a encerra', async () => {
    const { payment, processor, splits, subs } = await confirmedTwoRecipients();
    await deliver(processor, 'PAYMENT_SPLIT_CANCELLED', {
      id: 'pay_main', status: 'RECEIVED',
      split: [{ ...splits[0], status: 'CANCELLED', cancellationReason: 'WALLET_UNABLE_TO_RECEIVE' }, splits[1]],
    });
    const rows = await prisma.splitResult.findMany({ where: { paymentId: payment.id, receiverSubaccountId: subs[0].id } });
    expect(rows[0]).toMatchObject({ status: 'CANCELLED', providerCancellationReason: 'WALLET_UNABLE_TO_RECEIVE' });
    let sub = await prisma.subaccount.findUniqueOrThrow({ where: { id: subs[0].id } });
    expect(sub.splitRestrictionCode).toBe('WALLET_UNABLE_TO_RECEIVE');
    expect(sub.splitRestrictionDetectedAt).not.toBeNull();
    // Valores e destinatários não mudam.
    expect(Number(rows[0].value)).toBe(80);

    await deliver(processor, 'PAYMENT_SPLIT_DONE', { id: 'pay_main', status: 'RECEIVED', split: splits },
      { additionalInfo: { splitId: 'spl_a' } });
    // DONE não sobrescreve um split já cancelado (finais excludentes)...
    expect((await statuses(payment.id))[WALLET_A]).toBe('CANCELLED');
    sub = await prisma.subaccount.findUniqueOrThrow({ where: { id: subs[0].id } });
    // ...mas comprova que a wallet voltou a receber.
    expect(sub.splitRestrictionCode).toBeNull();
    expect(sub.splitRestrictionClearedAt).not.toBeNull();
  });
});

describe('Tentativa do checkout com resultado incerto', () => {
  async function uncertainAttempt() {
    const sub = await createSubaccount(prisma, WALLET_A);
    const charge = await createCharge(prisma, { splits: [{ subaccountId: sub.id, calculatedValue: '80.00' }] });
    const attempt = await createPayment(prisma, charge.id, { providerPaymentId: null, status: 'FAILED' });
    await prisma.payment.update({
      where: { id: attempt.id },
      data: { failureReason: 'ASAAS_OUTCOME_UNKNOWN_TIMEOUT' },
    });
    return { charge, attempt };
  }

  it('webhook com externalReference vincula a tentativa e conclui o pedido', async () => {
    const { attempt } = await uncertainAttempt();
    const asaas = new FakeAsaas().on('GET', '/payments/pay_late', {
      id: 'pay_late', status: 'RECEIVED', netValue: 106,
      split: [{ id: 'spl_late', walletId: WALLET_A, totalValue: 80, status: 'PENDING' }],
    });
    const { processor } = makeProcessor(asaas);

    const log = await deliver(processor, 'PAYMENT_RECEIVED', {
      id: 'pay_late', status: 'RECEIVED', externalReference: 'canfy-payment-' + attempt.id,
    });

    expect(log.status).toBe('PROCESSED');
    expect(log.paymentId).toBe(attempt.id);
    const stored = await prisma.payment.findUniqueOrThrow({ where: { id: attempt.id } });
    expect(stored).toMatchObject({ providerPaymentId: 'pay_late', status: 'RECEIVED', failureReason: null });
    expect(await stateOf(attempt.id)).toMatchObject({ order: 'PAID' });
    const events = await prisma.paymentStateEvent.findMany({ where: { paymentId: attempt.id } });
    expect(events.some((e) => e.fromStatus === 'FAILED' && e.toStatus === 'PENDING'
      && (e.reference ?? '').startsWith('linked-by-external-reference'))).toBe(true);
  });

  it('sem externalReference o evento não vincula nada', async () => {
    const { attempt } = await uncertainAttempt();
    const { processor } = makeProcessor(new FakeAsaas());

    await deliver(processor, 'PAYMENT_RECEIVED', { id: 'pay_other', status: 'RECEIVED' });

    const stored = await prisma.payment.findUniqueOrThrow({ where: { id: attempt.id } });
    expect(stored).toMatchObject({ providerPaymentId: null, status: 'FAILED' });
  });

  it('não altera pagamento que já tem outro id do Asaas', async () => {
    const { charge } = await uncertainAttempt();
    const linked = await createPayment(prisma, charge.id, { providerPaymentId: 'pay_original' });
    const { processor } = makeProcessor(new FakeAsaas());

    await deliver(processor, 'PAYMENT_CREATED', {
      id: 'pay_intruder', status: 'PENDING', externalReference: 'canfy-payment-' + linked.id,
    });

    const stored = await prisma.payment.findUniqueOrThrow({ where: { id: linked.id } });
    expect(stored.providerPaymentId).toBe('pay_original');
  });
});

describe('Cobranças legadas (sem Payment)', () => {
  it('link reutilizável: o segundo pagamento não sobrescreve os repasses do primeiro', async () => {
    const sub = await createSubaccount(prisma, WALLET_A);
    const charge = await createCharge(prisma, { splits: [{ subaccountId: sub.id, calculatedValue: '80.00' }] });
    await prisma.charge.update({ where: { id: charge.id }, data: { asaasId: 'lnk_reusable', chargeType: 'REUSABLE' } });
    const asaas = new FakeAsaas();
    asaas.on('GET', '/payments/pay_first', {
      id: 'pay_first', status: 'RECEIVED', paymentLink: 'lnk_reusable', netValue: 100,
      split: [{ id: 'spl_first', walletId: WALLET_A, totalValue: 80, status: 'DONE' }],
    });
    asaas.on('GET', '/payments/pay_second', {
      id: 'pay_second', status: 'RECEIVED', paymentLink: 'lnk_reusable', netValue: 100,
      split: [{ id: 'spl_second', walletId: WALLET_A, totalValue: 55, status: 'PENDING' }],
    });
    const { processor } = makeProcessor(asaas);

    await deliver(processor, 'PAYMENT_RECEIVED', { id: 'pay_first', status: 'RECEIVED' });
    const first = await prisma.splitResult.findMany({ where: { chargeId: charge.id } });
    expect(first).toHaveLength(1);
    expect(first[0]).toMatchObject({ status: 'COMPLETED', providerSplitId: 'spl_first' });
    expect(Number(first[0].value)).toBe(80);

    await deliver(processor, 'PAYMENT_RECEIVED', { id: 'pay_second', status: 'RECEIVED' });
    const after = await prisma.splitResult.findMany({ where: { chargeId: charge.id } });
    expect(after).toHaveLength(1);
    expect(after[0]).toMatchObject({ status: 'COMPLETED', providerSplitId: 'spl_first' });
    expect(Number(after[0].value)).toBe(80);
    expect((await prisma.charge.findUniqueOrThrow({ where: { id: charge.id } })).orderStatus).toBe('PAID');
  });
});

describe('Parcelamentos', () => {
  const four = [
    { id: 'pay-1', installmentNumber: 1, value: 329.41, status: 'CONFIRMED' },
    { id: 'pay-2', installmentNumber: 2, value: 329.41, status: 'PENDING' },
    { id: 'pay-3', installmentNumber: 3, value: 329.41, status: 'PENDING' },
    { id: 'pay-4', installmentNumber: 4, value: 329.42, status: 'PENDING' },
  ];

  async function installmentSale() {
    const sub = await createSubaccount(prisma, WALLET_A);
    const charge = await createCharge(prisma, {
      total: '1317.65', splits: [{ subaccountId: sub.id, calculatedValue: '1187.37' }],
    });
    const payment = await createPayment(prisma, charge.id, {
      providerPaymentId: 'pay-1', providerInstallmentId: 'inst-4', installments: 4,
      amount: '1317.65', billingType: 'CREDIT_CARD',
    });
    return { charge, payment, sub };
  }

  it('não confirma a venda quando só uma das quatro parcelas está confirmada', async () => {
    const { payment } = await installmentSale();
    const asaas = new FakeAsaas().on('GET', '/installments/inst-4/payments', { data: four });
    expect(await reconcileInstallmentGroup(prisma, asaas.asService(), payment.id)).toBe('PENDING');
    expect(await prisma.paymentInstallment.count({ where: { paymentId: payment.id } })).toBe(4);
    expect(await stateOf(payment.id)).toMatchObject({ payment: 'PENDING', order: 'PENDING_PAYMENT' });
    expect(await prisma.splitResult.count()).toBe(0);
  });

  it('confirma uma única venda depois de conciliar todas as parcelas e mantém split total', async () => {
    const { payment, sub } = await installmentSale();
    const members = four.map((member) => ({
      ...member, status: 'CONFIRMED',
      split: [{ id: 'spl-' + member.id, walletId: WALLET_A, totalValue: 296.84, status: 'PENDING' }],
    }));
    const asaas = new FakeAsaas().on('GET', '/installments/inst-4/payments', { data: members });
    expect(await reconcileInstallmentGroup(prisma, asaas.asService(), payment.id)).toBe('PAID');
    expect(await stateOf(payment.id)).toMatchObject({ payment: 'CONFIRMED', order: 'PAID' });
    const [row] = await prisma.splitResult.findMany({ where: { paymentId: payment.id } });
    expect(row).toMatchObject({ receiverSubaccountId: sub.id, status: 'PENDING', providerStatus: 'PENDING:4' });
    expect(Number(row.value)).toBe(1187.36);
    expect(Number(row.fixedValue)).toBe(1187.37);

    // Liquidação parcial (2 de 4) continua PENDING; todas liquidadas → COMPLETED.
    members[0].split[0].status = 'DONE';
    members[1].split[0].status = 'DONE';
    await reconcileInstallmentGroup(prisma, asaas.asService(), payment.id);
    expect((await prisma.splitResult.findFirstOrThrow({ where: { paymentId: payment.id } })).status).toBe('PENDING');
    members.forEach((member) => (member.split[0].status = 'DONE'));
    await reconcileInstallmentGroup(prisma, asaas.asService(), payment.id);
    const done = await prisma.splitResult.findFirstOrThrow({ where: { paymentId: payment.id } });
    expect(done).toMatchObject({ status: 'COMPLETED', providerStatus: 'DONE:4' });
  });

  it('webhook de qualquer parcela concilia o grupo inteiro', async () => {
    const { payment } = await installmentSale();
    const asaas = new FakeAsaas().on('GET', '/installments/inst-4/payments', {
      data: four.map((member) => ({ ...member, status: 'RECEIVED' })),
    });
    const { processor } = makeProcessor(asaas);
    const log = await deliver(processor, 'PAYMENT_RECEIVED', { id: 'pay-3', installment: 'inst-4', status: 'RECEIVED' });
    expect(log.paymentId).toBe(payment.id);
    expect(await stateOf(payment.id)).toMatchObject({ payment: 'RECEIVED', order: 'PAID' });
  });

  it('falha sem alterar o pedido quando o grupo retornado está incompleto', async () => {
    const { payment } = await installmentSale();
    const asaas = new FakeAsaas().on('GET', /installments|payments\?installment/, { data: four.slice(0, 3) });
    await expect(reconcileInstallmentGroup(prisma, asaas.asService(), payment.id))
      .rejects.toThrow('ASAAS_INSTALLMENT_MEMBERS_INCOMPLETE');
    expect(await stateOf(payment.id)).toMatchObject({ payment: 'PENDING', order: 'PENDING_PAYMENT' });
  });
});

describe('Sincronização periódica', () => {
  function makeSync(asaas: FakeAsaas, batch = 50) {
    const config = { get: (key: string) => (key === 'SYNC_BATCH_SIZE' ? String(batch) : undefined) } as ConfigService;
    return new SyncService(prisma, asaas.asService(), config);
  }

  it('marca a Charge PAID e cancela o método alternativo quando o polling encontra um Pix recebido', async () => {
    const { charge, payment } = await paidSale();
    const card = await createPayment(prisma, charge.id, { providerPaymentId: 'pay_card', billingType: 'CREDIT_CARD' });
    const asaas = new FakeAsaas()
      .on('GET', '/payments/pay_main', { status: 'RECEIVED', netValue: 106.5, split: [] })
      .on('GET', '/payments/pay_card', { status: 'PENDING' })
      .on('DELETE', '/payments/pay_card', { deleted: true });
    await makeSync(asaas).syncChargeStatuses();
    expect(await stateOf(payment.id)).toMatchObject({ payment: 'RECEIVED', order: 'PAID' });
    expect((await stateOf(card.id)).payment).toBe('CANCELLED');
    expect(asaas.count('DELETE', '/payments/pay_card')).toBe(1);
  });

  it('mantém intacto um pagamento ainda pendente e agenda a próxima consulta', async () => {
    const { payment } = await paidSale();
    const asaas = new FakeAsaas().on('GET', '/payments/pay_main', { status: 'PENDING' });
    await makeSync(asaas).syncChargeStatuses();
    const stored = await prisma.payment.findUniqueOrThrow({ where: { id: payment.id } });
    expect(stored.status).toBe('PENDING');
    expect(stored.providerCheckedAt).not.toBeNull();
    const delay = stored.providerNextCheckAt!.getTime() - Date.now();
    expect(delay).toBeGreaterThan(4 * 60_000);
    expect(delay).toBeLessThanOrEqual(5 * 60_000);

    // Antes de vencer a agenda não há nova consulta.
    await makeSync(asaas).syncChargeStatuses();
    expect(asaas.count('GET', '/payments/pay_main')).toBe(1);
  });

  it('cobrança removida no Asaas (404) é encerrada', async () => {
    const { payment } = await paidSale();
    const asaas = new FakeAsaas();
    await makeSync(asaas).syncChargeStatuses();
    const stored = await prisma.payment.findUniqueOrThrow({ where: { id: payment.id }, include: { charge: true } });
    expect(stored).toMatchObject({ status: 'CANCELLED', failureReason: 'PROVIDER_PAYMENT_NOT_FOUND', providerNextCheckAt: null });
    expect(stored.charge.orderStatus).toBe('READY');
  });

  it('não consulta histórico pago nem pagamentos encerrados sem agenda', async () => {
    const charge = await createCharge(prisma, { orderStatus: 'PAID' });
    await createPayment(prisma, charge.id, { status: 'RECEIVED', paidAt: new Date() });
    await createPayment(prisma, charge.id, { status: 'CANCELLED' });
    const asaas = new FakeAsaas();
    await makeSync(asaas).syncChargeStatuses();
    expect(asaas.calls).toHaveLength(0);
  });

  it('429 interrompe o ciclo e reagenda o restante sem novas chamadas', async () => {
    const charge = await createCharge(prisma);
    for (let i = 0; i < 5; i++) await createPayment(prisma, charge.id, { providerPaymentId: 'pay_rl_' + i });
    const quota = new AsaasApiException(429, [], { kind: 'RATE_LIMIT_QUOTA' });
    const asaas = new FakeAsaas().on('GET', /^\/payments\/pay_rl_/, quota);
    await makeSync(asaas).syncChargeStatuses();
    expect(asaas.calls).toHaveLength(1);
    const scheduled = await prisma.payment.findMany({ where: { chargeId: charge.id } });
    for (const row of scheduled) {
      expect(row.status).toBe('PENDING');
      expect(row.providerNextCheckAt!.getTime()).toBeGreaterThan(Date.now() + 50_000);
    }
  });

  it('volume contínuo de pagamentos novos não impede legadas e links reutilizáveis', async () => {
    const charge = await createCharge(prisma);
    await prisma.payment.createMany({
      data: Array.from({ length: 120 }, (_, i) => ({
        chargeId: charge.id, providerPaymentId: 'pay_flood_' + i, billingType: 'PIX',
        amount: '10.00', status: PaymentStatus.PENDING,
      })),
    });
    for (let i = 0; i < 3; i++) {
      const legacy = await createCharge(prisma);
      await prisma.charge.update({ where: { id: legacy.id }, data: { asaasId: 'pay_legacy_' + i, chargeType: 'CUSTOM' } });
    }
    for (let i = 0; i < 2; i++) {
      const link = await createCharge(prisma);
      await prisma.charge.update({
        where: { id: link.id },
        data: { asaasId: 'lnk_' + i, chargeType: 'REUSABLE', isActive: true },
      });
    }
    const asaas = new FakeAsaas()
      .on('GET', /^\/payments\/pay_flood_/, { status: 'PENDING' })
      .on('GET', /^\/payments\/pay_legacy_/, { status: 'PENDING' })
      .on('GET', /^\/payments\?paymentLink=/, { data: [] });
    const sync = makeSync(asaas, 10);

    await sync.syncChargeStatuses();

    expect(asaas.count('GET', /^\/payments\/pay_flood_/)).toBe(6);
    expect(asaas.count('GET', /^\/payments\/pay_legacy_/)).toBe(2);
    expect(asaas.count('GET', /^\/payments\?paymentLink=/)).toBe(2);
    expect(asaas.calls).toHaveLength(10);
  });

  it('sem pagamentos novos vencidos, as cobranças legadas usam o orçamento inteiro', async () => {
    for (let i = 0; i < 12; i++) {
      const legacy = await createCharge(prisma);
      await prisma.charge.update({ where: { id: legacy.id }, data: { asaasId: 'pay_legacy_' + i, chargeType: 'CUSTOM' } });
    }
    const asaas = new FakeAsaas().on('GET', /^\/payments\/pay_legacy_/, { status: 'PENDING' });

    await makeSync(asaas, 10).syncChargeStatuses();

    expect(asaas.count('GET', /^\/payments\/pay_legacy_/)).toBe(10);
  });

  it('claims concorrentes cobrem 500+ pagamentos sem sobreposição nem starvation', async () => {
    const charge = await createCharge(prisma);
    const base = Date.now() - 3 * 24 * 3600_000;
    await prisma.payment.createMany({
      data: Array.from({ length: 520 }, (_, i) => ({
        chargeId: charge.id, providerPaymentId: 'pay_bulk_' + i, billingType: 'PIX',
        amount: '10.00', status: PaymentStatus.PENDING, createdAt: new Date(base + i * 1000),
      })),
    });
    const sync = makeSync(new FakeAsaas(), 50);
    const claim = (sync as unknown as {
      claim: (table: 'payments', where: unknown, limit: number) => Promise<string[]>;
    }).claim.bind(sync);
    const { Prisma } = await import('@prisma/client');
    const where = Prisma.sql`provider = 'ASAAS' AND provider_payment_id IS NOT NULL AND (
      (status IN ('PENDING','OVERDUE') AND provider_next_check_at IS NULL) OR provider_next_check_at <= now())`;

    const seen = new Set<string>();
    let duplicates = 0;
    for (let round = 0; round < 6; round++) {
      const [a, b] = await Promise.all([claim('payments', where, 50), claim('payments', where, 50)]);
      for (const id of [...a, ...b]) {
        if (seen.has(id)) duplicates++;
        seen.add(id);
      }
    }
    expect(duplicates).toBe(0);
    expect(seen.size).toBe(520);
  });
});
