import { ConfigService } from '@nestjs/config';
import { FulfillmentType, Prisma, SubaccountType } from '@prisma/client';
import { Job, Queue } from 'bull';
import { ExchangeRateService } from '../common/exchange-rate/exchange-rate.service';
import { PrismaService } from '../common/prisma/prisma.service';
import { ChargesService } from '../modules/charges/charges.service';
import { IntegrationReadService } from '../modules/integrations/integration-read.service';
import { IntegrationWriteService } from '../modules/integrations/integration-write.service';
import { PublicCheckoutService } from '../modules/public-checkout/public-checkout.service';
import { WebhookInboxService } from '../modules/webhooks/webhook-inbox.service';
import { WebhooksProcessor } from '../modules/webhooks/webhooks.processor';
import { FakeAsaas, createPrisma, createSubaccount, quietLogs, resetDatabase } from './harness';

/**
 * Modalidade Canfy contra PostgreSQL real: persistência, restrições do banco,
 * releitura pelos contratos públicos, checkout (Asaas falso) e webhooks.
 */
const WALLET_NAT = '44444444-dddd-4ddd-8ddd-444444444444';
const WALLET_INT = '55555555-eeee-4eee-8eee-555555555555';
const WALLET_DOC = '66666666-ffff-4fff-8fff-666666666666';
const FLAG = 'canfy_fulfillment_enabled';

let prisma: PrismaService;
const doctorIds: string[] = [];

beforeAll(async () => {
  prisma = createPrisma();
  await prisma.setting.upsert({ where: { key: FLAG }, create: { key: FLAG, value: 'true' }, update: { value: 'true' } });
});
afterAll(async () => {
  await prisma.setting.deleteMany({ where: { key: FLAG } });
  await resetDatabase(prisma);
  await prisma.doctor.deleteMany({ where: { id: { in: doctorIds } } });
  await prisma.$disconnect();
});
beforeEach(async () => {
  quietLogs();
  await resetDatabase(prisma);
  await prisma.setting.upsert({ where: { key: FLAG }, create: { key: FLAG, value: 'true' }, update: { value: 'true' } });
});
afterEach(() => jest.restoreAllMocks());

const exchangeRates = { getUsdBrlQuote: jest.fn() } as unknown as ExchangeRateService;
const charges = () => new ChargesService(prisma, new FakeAsaas().asService(), exchangeRates);

async function fixtures() {
  const nat = await createSubaccount(prisma, WALLET_NAT, {
    type: SubaccountType.SUPPLIER,
    fulfillmentType: FulfillmentType.NATIONAL,
  });
  const int = await createSubaccount(prisma, WALLET_INT, {
    type: SubaccountType.SUPPLIER,
    fulfillmentType: FulfillmentType.INTERNATIONAL,
  });
  const docSub = await createSubaccount(prisma, WALLET_DOC, { type: SubaccountType.DOCTOR });
  const doctor = await prisma.doctor.create({
    data: { fullName: 'Dra. Teste', registrationStatus: 'VERIFIED', enabled: true },
  });
  doctorIds.push(doctor.id);
  await prisma.doctorFinancialLink.create({
    data: { doctorId: doctor.id, subaccountId: docSub.id, status: 'VERIFIED', active: true },
  });
  return { nat, int, doc: docSub };
}

const base = { orderKind: 'PRODUCT', customerName: 'Cliente Teste', customerCpfCnpj: '12345678909' } as const;
const canfyItem = (unitPrice: number) => ({
  productName: 'Produto Canfy',
  productType: 'OIL',
  fulfillmentType: 'CANFY',
  unitPrice,
  quantity: 1,
});

function scenarioE(ids: { nat: { id: string }; int: { id: string }; doc: { id: string } }) {
  return {
    ...base,
    items: [
      { productName: 'Nacional', productType: 'OIL', supplierSubaccountId: ids.nat.id, unitPrice: 100, quantity: 1 },
      { productName: 'Internacional', productType: 'OIL', supplierSubaccountId: ids.int.id, unitPrice: 100, quantity: 1 },
      canfyItem(100),
    ],
    nationalShippingAmount: 20,
    internationalShippingAmount: 150,
    canfyShippingAmount: 30,
    doctorSubaccountId: ids.doc.id,
  };
}

const D = (value: Prisma.Decimal | string | null | undefined) => new Prisma.Decimal(value ?? 0).toFixed(2);

describe('Canfy — persistência real', () => {
  it('cenário E grava item CANFY sem fornecedor, linha de frete CANFY e apenas repasses a terceiros', async () => {
    const ids = await fixtures();
    const created = await charges().create(scenarioE(ids) as any, null);

    const row = await prisma.charge.findUniqueOrThrow({
      where: { id: created.id },
      include: { items: { orderBy: { createdAt: 'asc' } }, shipments: true, splits: true },
    });
    expect(D(row.subtotal)).toBe('300.00');
    expect(D(row.shippingAmount)).toBe('200.00');
    expect(D(row.totalAmount)).toBe('500.00');
    const distributed = row.splits.reduce((sum, s) => sum.plus(s.calculatedValue ?? 0), new Prisma.Decimal(0));
    // Saldo residual bruto da conta principal = margem após desconto (145) + frete Canfy (30).
    expect(D(row.totalAmount.minus(distributed))).toBe('175.00');

    const canfy = row.items.find((item) => item.fulfillmentType === 'CANFY');
    expect(canfy).toMatchObject({ supplierSubaccountId: null, productId: null, sourceCurrency: 'BRL' });
    expect(row.shipments.map((s) => [s.type, D(s.shippingAmount), s.quoteSource]).sort()).toEqual([
      ['CANFY', '30.00', 'MANUAL'],
      ['INTERNATIONAL', '150.00', 'FIXED'],
      ['NATIONAL', '20.00', 'MANUAL'],
    ]);
    const splitBy = new Map(row.splits.map((s) => [s.subaccountId, s]));
    expect(row.splits).toHaveLength(3);
    expect(D(splitBy.get(ids.nat.id)!.calculatedValue)).toBe('90.00');
    expect(D(splitBy.get(ids.int.id)!.calculatedValue)).toBe('220.00');
    expect(D(splitBy.get(ids.doc.id)!.calculatedValue)).toBe('15.00');
    // Nenhum split para a própria conta principal.
    expect(row.splits.every((s) => ['SUPPLIER', 'DOCTOR'].includes(s.recipientType))).toBe(true);
  });

  it('cobrança só Canfy é relida por findOne, GET público e integração', async () => {
    await fixtures();
    const created = await charges().create({ ...base, items: [canfyItem(100)], canfyShippingAmount: 30 } as any, null);

    const detail: any = await charges().findOne(created.id);
    expect(detail.splits).toEqual([]);
    expect(D(detail.mainAccountValue)).toBe('130.00');

    const checkout = new PublicCheckoutService(prisma, new FakeAsaas().asService(), { get: () => undefined } as unknown as ConfigService);
    const publicView = await checkout.findByToken(created.publicToken!);
    expect(publicView.totalAmount).toBe(130);
    expect(publicView.items[0].fulfillmentType).toBe('CANFY');
    expect(publicView.shipments).toEqual([expect.objectContaining({ type: 'CANFY', shippingAmount: 30 })]);
  });

  it('chave desligada impede a criação e nada é gravado', async () => {
    await prisma.setting.update({ where: { key: FLAG }, data: { value: 'false' } });
    await expect(charges().create({ ...base, items: [canfyItem(100)] } as any, null)).rejects.toThrow(
      'modalidade Canfy está desabilitada',
    );
    expect(await prisma.charge.count()).toBe(0);
  });

  it('transação é atômica: falha ao gravar repasses não deixa cobrança, itens nem fretes', async () => {
    const ids = await fixtures();
    const service = charges();
    const original = prisma.$transaction.bind(prisma);
    jest.spyOn(prisma, '$transaction').mockImplementation(((fn: any, options: any) =>
      original(async (tx: any) => {
        tx.chargeSplit.createMany = () => Promise.reject(new Error('falha simulada'));
        return fn(tx);
      }, options)) as any);
    await expect(service.create(scenarioE(ids) as any, null)).rejects.toThrow('falha simulada');
    expect(await prisma.charge.count()).toBe(0);
    expect(await prisma.chargeItem.count()).toBe(0);
    expect(await prisma.shipment.count()).toBe(0);
  });
});

describe('Canfy — restrições do banco (CHECK)', () => {
  it('rejeita subconta e produto com modalidade CANFY e item CANFY com fornecedor', async () => {
    const { nat } = await fixtures();
    await expect(
      prisma.subaccount.update({ where: { id: nat.id }, data: { fulfillmentType: 'CANFY' } }),
    ).rejects.toThrow(/subaccounts_fulfillment_type_external_check/);
    await expect(
      prisma.product.create({
        data: { name: 'Produto inválido', defaultPrice: '10.00', fulfillmentType: 'CANFY' },
      }),
    ).rejects.toThrow(/products_fulfillment_type_external_check/);

    const created = await charges().create({ ...base, items: [canfyItem(10)] } as any, null);
    const [item] = await prisma.chargeItem.findMany({ where: { chargeId: created.id } });
    await expect(
      prisma.chargeItem.update({ where: { id: item.id }, data: { supplierSubaccountId: nat.id } }),
    ).rejects.toThrow(/charge_items_canfy_without_supplier_check/);
  });
});

describe('Canfy — checkout e webhooks (Asaas falso)', () => {
  async function readySale(payload: Record<string, unknown>) {
    const customer = await prisma.customer.create({
      data: { name: 'Cliente Teste', cpfCnpj: '12345678909', asaasCustomerId: 'cus_canfy' },
    });
    const created = await charges().create(payload as any, null);
    await prisma.charge.update({ where: { id: created.id }, data: { customerId: customer.id, maxInstallments: 6 } });
    return created;
  }

  function capturingAsaas(paymentId: string, installment?: string) {
    const asaas = new FakeAsaas()
      .on('GET', /\/payments\?/, { data: [] })
      .on('GET', new RegExp('/payments/' + paymentId + '/pixQrCode'), { encodedImage: 'QR', payload: 'PAYLOAD' });
    const bodies: any[] = [];
    const post = asaas.post;
    asaas.on('POST', '/payments', {
      id: paymentId,
      status: 'PENDING',
      invoiceUrl: 'https://sandbox.example.test/i/' + paymentId,
      ...(installment ? { installment } : {}),
    });
    (asaas as any).post = (path: string, body: unknown) => {
      bodies.push(body);
      return post(path);
    };
    return { asaas, bodies };
  }

  const checkout = (asaas: FakeAsaas) =>
    new PublicCheckoutService(prisma, asaas.asService(), { get: () => undefined } as unknown as ConfigService);

  it('Pix de cobrança só Canfy envia o total integral e split vazio', async () => {
    await fixtures();
    const created = await readySale({ ...base, items: [canfyItem(100)], canfyShippingAmount: 30 });
    const { asaas, bodies } = capturingAsaas('pay_canfy_pix');
    await checkout(asaas).startPayment(created.publicToken!, { method: 'PIX' });
    expect(bodies[0]).toMatchObject({ billingType: 'PIX', value: 130, split: [] });
  });

  it('cartão parcelado do cenário E envia totalFixedValue só para fornecedores e médico', async () => {
    const ids = await fixtures();
    const created = await readySale(scenarioE(ids));
    const { asaas, bodies } = capturingAsaas('pay_canfy_card', 'inst_canfy');
    await checkout(asaas).startPayment(created.publicToken!, { method: 'CARD', installments: 3 });
    expect(bodies[0]).toMatchObject({ installmentCount: 3, totalValue: 500 });
    expect(bodies[0].split).toEqual(
      expect.arrayContaining([
        { walletId: WALLET_NAT, totalFixedValue: 90 },
        { walletId: WALLET_INT, totalFixedValue: 220 },
        { walletId: WALLET_DOC, totalFixedValue: 15 },
      ]),
    );
    expect(bodies[0].split).toHaveLength(3);
  });

  it('webhook confirma e estorna cobrança só Canfy sem criar SplitResult', async () => {
    await fixtures();
    const created = await readySale({ ...base, items: [canfyItem(100)], canfyShippingAmount: 30 });
    const { asaas } = capturingAsaas('pay_canfy_hook');
    await checkout(asaas).startPayment(created.publicToken!, { method: 'PIX' });

    const config = { get: (_key: string, fallback?: string) => fallback } as ConfigService;
    const queue = { client: { status: 'ready' }, add: jest.fn().mockResolvedValue({}), getJob: jest.fn().mockResolvedValue(null) };
    const processor = new WebhooksProcessor(
      prisma,
      asaas.asService(),
      new WebhookInboxService(prisma, config, queue as unknown as Queue),
    );
    let seq = 0;
    const deliver = async (event: string, status: string) => {
      const payload = { id: 'evt_canfy_' + ++seq, event, payment: { id: 'pay_canfy_hook', status, value: 130, netValue: 128.01 } };
      const log = await prisma.webhookLog.create({
        data: { providerEventId: payload.id, event, payload: payload as object, status: 'RECEIVED' },
      });
      await processor.handleWebhookEvent({ data: { webhookLogId: log.id } } as Job<{ webhookLogId: string }>);
      return prisma.webhookLog.findUniqueOrThrow({ where: { id: log.id } });
    };

    asaas.on('GET', '/payments/pay_canfy_hook', { id: 'pay_canfy_hook', status: 'RECEIVED', value: 130, netValue: 128.01 });
    expect((await deliver('PAYMENT_RECEIVED', 'RECEIVED')).status).toBe('PROCESSED');
    let charge = await prisma.charge.findUniqueOrThrow({ where: { id: created.id } });
    expect(charge.orderStatus).toBe('PAID');
    expect(await prisma.splitResult.count()).toBe(0);

    // Leitura de integração da venda paga.
    const read = new IntegrationReadService(prisma, exchangeRates);
    const sale: any = await read.getCharge(created.id);
    expect(sale.items[0]).toMatchObject({ fulfillmentType: 'CANFY', supplier: null });
    expect(sale.totals).toMatchObject({ shipping: '30.00', total: '130.00' });

    asaas.on('GET', '/payments/pay_canfy_hook', { id: 'pay_canfy_hook', status: 'REFUNDED', value: 130 });
    expect((await deliver('PAYMENT_REFUNDED', 'REFUNDED')).status).toBe('PROCESSED');
    charge = await prisma.charge.findUniqueOrThrow({ where: { id: created.id } });
    expect(charge.orderStatus).toBe('REFUNDED');
    expect(await prisma.splitResult.count()).toBe(0);
  });
});

describe('Canfy — integração (MsgDesk) e painel produzem o mesmo resultado', () => {
  it('mesmo payload pela API de integração e pelo painel gera valores idênticos', async () => {
    const ids = await fixtures();
    const payload = { ...scenarioE(ids), discountType: 'FIXED', discountValue: 20 };
    const panel = await charges().create(payload as any, null);

    const integration = await prisma.integrationApiKey.create({
      data: { name: 'Integração Teste', keyPrefix: 'canfytest' + Date.now(), keyHash: 'hash-canfy-' + Date.now(), scopes: ['charges:create'] },
    });
    const write = new IntegrationWriteService(prisma, charges());
    const viaApi = await write.createCharge(payload as any, { id: integration.id, name: integration.name, scopes: ['charges:create'] } as any, 'canfy-parity-1');

    const [a, b] = await Promise.all(
      [panel.id, viaApi.id].map((id) =>
        prisma.charge.findUniqueOrThrow({ where: { id }, include: { splits: true, shipments: true } }),
      ),
    );
    const summary = (row: typeof a) => ({
      subtotal: D(row.subtotal),
      discount: D(row.discountAmount),
      shipping: D(row.shippingAmount),
      total: D(row.totalAmount),
      main: D(row.totalAmount.minus(row.splits.reduce((sum, s) => sum.plus(s.calculatedValue ?? 0), new Prisma.Decimal(0)))),
      splits: row.splits.map((s) => [s.subaccountId, D(s.calculatedValue)]).sort(),
      shipments: row.shipments.map((s) => [s.type, D(s.shippingAmount)]).sort(),
    });
    expect(summary(b)).toEqual(summary(a));
    expect(summary(a)).toMatchObject({ total: '480.00', main: '155.00' });
    await prisma.charge.deleteMany({ where: { createdByIntegrationId: integration.id } });
    await prisma.integrationApiKey.delete({ where: { id: integration.id } });
  });
});
