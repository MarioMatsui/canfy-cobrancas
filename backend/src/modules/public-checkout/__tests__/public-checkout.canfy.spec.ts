import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { AsaasService } from '../../../asaas/asaas.service';
import { PrismaService } from '../../../common/prisma/prisma.service';
import { PublicCheckoutService } from '../public-checkout.service';

/**
 * Checkout público com itens Canfy. Decisão registrada: o payload do Asaas não
 * muda. Sem repasses, o serviço já envia `split: []` (como em consultas sem
 * médico); o frete Canfy entra no total cobrado e em nenhum split.
 */
const D = (value: string) => ({ toString: () => value }) as any;
const token = '42495a27-9d2d-4cc4-8aaf-dcc6bd95c248';

function startCharge(total: string, splits: unknown[], overrides: Record<string, unknown> = {}) {
  return {
    id: 'charge-canfy',
    publicToken: token,
    orderStatus: 'READY',
    orderKind: 'PRODUCT',
    isActive: true,
    expiresAt: new Date(Date.now() + 86_400_000),
    dueDate: null,
    description: 'Pedido Canfy',
    totalAmount: D(total),
    maxInstallments: 6,
    customer: {
      id: 'customer-1',
      name: 'Cliente Teste',
      email: 'cliente@example.test',
      cpfCnpj: '12345678909',
      asaasCustomerId: 'cus_existing',
    },
    splits,
    payments: [],
    ...overrides,
  };
}

const doctorSplit = (value: string) => ({
  subaccountId: 'doctor-1',
  recipientType: 'DOCTOR',
  calculatedValue: D(value),
  subaccount: { walletId: 'wallet_doctor' },
});
const supplierSplit = (value: string, wallet = 'wallet_supplier', id = 'supplier-1') => ({
  subaccountId: id,
  recipientType: 'SUPPLIER',
  calculatedValue: D(value),
  subaccount: { walletId: wallet },
});

describe('PublicCheckoutService — cobranças com modalidade Canfy', () => {
  let service: PublicCheckoutService;
  let prisma: any;
  let tx: any;
  let asaas: any;

  beforeEach(async () => {
    tx = {
      $queryRaw: jest.fn().mockResolvedValue([]),
      charge: {
        findUnique: jest.fn(),
        update: jest.fn().mockResolvedValue({}),
        findUniqueOrThrow: jest.fn().mockResolvedValue({ orderStatus: 'PENDING_PAYMENT', status: 'PENDING', netValue: null }),
      },
      customer: { findUnique: jest.fn(), update: jest.fn().mockResolvedValue({}) },
      payment: {
        create: jest.fn().mockResolvedValue({}),
        update: jest.fn().mockResolvedValue({}),
        findMany: jest.fn().mockResolvedValue([]),
        count: jest.fn().mockResolvedValue(0),
        findUnique: jest.fn().mockResolvedValue({ chargeId: 'charge-canfy' }),
        findUniqueOrThrow: jest.fn(async ({ where }: { where: { id: string } }) => ({
          id: where.id,
          chargeId: 'charge-canfy',
          status: 'PENDING',
          paidAt: null,
          netValue: null,
        })),
      },
      subaccount: { updateMany: jest.fn().mockResolvedValue({ count: 0 }) },
      paymentStateEvent: { create: jest.fn().mockResolvedValue({}) },
    };
    prisma = {
      charge: { findUnique: jest.fn() },
      $transaction: jest.fn(async (callback: (client: typeof tx) => unknown) => callback(tx)),
    };
    asaas = {
      get: jest.fn().mockResolvedValue({ encodedImage: 'QR', payload: 'PAYLOAD', expirationDate: null, data: [] }),
      post: jest.fn().mockResolvedValue({ id: 'pay_1', status: 'PENDING', invoiceUrl: 'https://sandbox.example/i/pay_1' }),
      delete: jest.fn().mockResolvedValue(undefined),
      runInLane: jest.fn((_lane: string, fn: () => unknown) => fn()),
    };
    const mod = await Test.createTestingModule({
      providers: [
        PublicCheckoutService,
        { provide: PrismaService, useValue: prisma },
        { provide: AsaasService, useValue: asaas },
        { provide: ConfigService, useValue: { get: jest.fn(() => undefined) } },
      ],
    }).compile();
    service = mod.get(PublicCheckoutService);
  });

  function start(charge: ReturnType<typeof startCharge>) {
    tx.charge.findUnique.mockResolvedValue(charge);
    tx.customer.findUnique.mockResolvedValue(charge.customer);
  }
  const providerBody = () => asaas.post.mock.calls.find((call: any[]) => call[0] === '/payments')?.[1];

  it('Pix de cobrança só Canfy (cenário B, R$ 130,00) sem repasses envia split vazio e o total integral', async () => {
    start(startCharge('130.00', []));
    await service.startPayment(token, { method: 'PIX' });
    const body = providerBody();
    expect(body).toMatchObject({ billingType: 'PIX', value: 130, split: [] });
    expect(JSON.stringify(body)).not.toContain('walletId');
  });

  it('cartão à vista sem repasses envia split vazio', async () => {
    start(startCharge('130.00', []));
    await service.startPayment(token, { method: 'CARD' });
    expect(providerBody()).toMatchObject({ billingType: 'CREDIT_CARD', value: 130, split: [] });
  });

  it('cartão parcelado sem repasses envia totalValue integral e split vazio', async () => {
    start(startCharge('130.00', []));
    asaas.post.mockResolvedValue({ id: 'pay_first', installment: 'inst_3', status: 'PENDING', invoiceUrl: 'https://sandbox.example/i/pay_first' });
    await service.startPayment(token, { method: 'CARD', installments: 3 });
    const body = providerBody();
    expect(body).toMatchObject({ billingType: 'CREDIT_CARD', installmentCount: 3, totalValue: 130, split: [] });
    expect(body).not.toHaveProperty('value');
  });

  it('cenário C: apenas o médico recebe repasse; frete Canfy fica fora do split', async () => {
    start(startCharge('130.00', [doctorSplit('5.00')]));
    await service.startPayment(token, { method: 'PIX' });
    expect(providerBody()).toMatchObject({ value: 130, split: [{ walletId: 'wallet_doctor', fixedValue: 5 }] });
  });

  it('cenário E parcelado: repasses de fornecedores e médico sem nenhuma wallet da conta principal', async () => {
    start(
      startCharge('500.00', [
        supplierSplit('90.00', 'wallet_nat', 'nat-1'),
        supplierSplit('220.00', 'wallet_int', 'int-1'),
        doctorSplit('15.00'),
      ]),
    );
    asaas.post.mockResolvedValue({ id: 'pay_first', installment: 'inst_4', status: 'PENDING', invoiceUrl: 'https://sandbox.example/i/pay_first' });
    await service.startPayment(token, { method: 'CARD', installments: 4 });
    const body = providerBody();
    expect(body.totalValue).toBe(500);
    expect(body.split).toEqual([
      { walletId: 'wallet_nat', totalFixedValue: 90 },
      { walletId: 'wallet_int', totalFixedValue: 220 },
      { walletId: 'wallet_doctor', totalFixedValue: 15 },
    ]);
    // 500 − 325 = 175 (margem 145 + frete Canfy 30) permanece na conta emissora.
    const splitTotal = body.split.reduce((sum: number, split: any) => sum + split.totalFixedValue, 0);
    expect(body.totalValue - splitTotal).toBe(175);
  });

  it('GET público exibe item e envio Canfy sem expor dados internos', async () => {
    prisma.charge.findUnique.mockResolvedValue({
      publicToken: token,
      orderStatus: 'READY',
      orderKind: 'PRODUCT',
      customerName: 'Cliente Teste',
      description: 'Pedido Canfy',
      subtotal: D('200.00'),
      discountAmount: D('0.00'),
      shippingAmount: D('50.00'),
      totalAmount: D('250.00'),
      value: D('250.00'),
      billingType: 'UNDEFINED',
      asaasId: null,
      invoiceUrl: null,
      pixQrCode: null,
      pixCopiaECola: null,
      maxInstallments: 6,
      expiresAt: new Date(Date.now() + 86_400_000),
      isActive: true,
      items: [
        { productName: 'Nacional', productType: 'OIL', quantity: 1, unitPrice: D('100.00'), lineTotal: D('100.00'), fulfillmentType: 'NATIONAL' },
        { productName: 'Canfy', productType: 'OIL', quantity: 1, unitPrice: D('100.00'), lineTotal: D('100.00'), fulfillmentType: 'CANFY' },
      ],
      shipments: [
        { type: 'NATIONAL', shippingAmount: D('20.00'), estimatedDaysMin: 3, estimatedDaysMax: 5 },
        { type: 'CANFY', shippingAmount: D('30.00'), estimatedDaysMin: null, estimatedDaysMax: null },
      ],
      payments: [],
    });

    const result = await service.findByToken(token);
    expect(result.totalAmount).toBe(250);
    expect(result.items.map((item: any) => item.fulfillmentType)).toEqual(['NATIONAL', 'CANFY']);
    expect(result.shipments).toEqual([
      expect.objectContaining({ type: 'NATIONAL', shippingAmount: 20 }),
      expect.objectContaining({ type: 'CANFY', shippingAmount: 30 }),
    ]);
    const json = JSON.stringify(result).toLowerCase();
    for (const forbidden of ['wallet', 'split', 'supplier', 'calculatedvalue', 'cpf']) {
      expect(json).not.toContain(forbidden);
    }
    expect(asaas.post).not.toHaveBeenCalled();
  });
});
