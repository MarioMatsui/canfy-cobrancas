import { BadRequestException, Logger } from '@nestjs/common';
import { FulfillmentType, Prisma, ProductPriceCurrency, ShipmentType } from '@prisma/client';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { CreateChargeDto } from '../charges.dto';
import {
  baseChargeDto,
  createChargeHarness,
  financialSummary,
  HarnessOptions,
} from './charge-test-harness';

/**
 * Modalidade CANFY: produto avulso operado pela conta principal, sem
 * fornecedor externo, com frete próprio retido pela conta principal.
 * Percentuais ilustrativos: fornecedor 70%, médico 5% (settings padrão do harness).
 */

const env = (overrides: Partial<HarnessOptions> = {}): HarnessOptions => ({
  settings: { canfy_fulfillment_enabled: 'true' },
  suppliers: [
    { id: 'nat-1', fulfillmentType: FulfillmentType.NATIONAL },
    { id: 'nat-2', fulfillmentType: FulfillmentType.NATIONAL },
    { id: 'int-1', fulfillmentType: FulfillmentType.INTERNATIONAL },
    { id: 'int-2', fulfillmentType: FulfillmentType.INTERNATIONAL },
  ],
  doctors: [{ id: 'doctor-1' }],
  products: [
    {
      id: 'prod-brl',
      name: 'Catálogo BRL',
      defaultPrice: '100.00',
      productType: 'OIL',
      supplierSubaccountId: 'nat-1',
    },
    {
      id: 'prod-usd',
      name: 'Catálogo USD',
      defaultPrice: '20.00',
      productType: 'CAPSULE',
      supplierSubaccountId: 'int-1',
      priceCurrency: ProductPriceCurrency.USD,
    },
  ],
  ...overrides,
});

const canfyItem = (unitPrice: number, quantity = 1, extra: Record<string, unknown> = {}) => ({
  productName: 'Produto Canfy',
  productType: 'OIL',
  fulfillmentType: 'CANFY',
  unitPrice,
  quantity,
  ...extra,
});
const supplierItem = (supplier: string, unitPrice: number, quantity = 1) => ({
  productName: 'Produto ' + supplier,
  productType: 'OIL',
  supplierSubaccountId: supplier,
  unitPrice,
  quantity,
});

async function create(payload: Record<string, unknown>, options: HarnessOptions = env()) {
  const h = createChargeHarness(options);
  const result = await h.service.create({ ...baseChargeDto, ...payload } as any, 'user-1');
  return { h, result, summary: financialSummary(result, h.persisted) };
}

async function rejects(payload: Record<string, unknown>, message: string | RegExp, options = env()) {
  const h = createChargeHarness(options);
  await expect(h.service.create({ ...baseChargeDto, ...payload } as any, 'user-1')).rejects.toThrow(
    message,
  );
  // Nada é persistido quando a validação falha.
  expect(h.prisma.$transaction).not.toHaveBeenCalled();
  return h;
}

const splitValue = (summary: any, id: string) =>
  summary.splits.find((split: any) => split.subaccountId === id)?.value;

beforeAll(() => {
  jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
});

describe('Modalidade Canfy — cenários financeiros obrigatórios (A–F)', () => {
  it('A: apenas produto Canfy, sem médico e sem frete', async () => {
    const { summary, h } = await create({ items: [canfyItem(100)] });
    expect(summary).toMatchObject({
      subtotal: '100.00',
      shipping: '0.00',
      total: '100.00',
      main: '100.00',
      margin: '100.00',
      splits: [],
    });
    expect(summary.items).toEqual([
      { name: 'Produto Canfy', supplier: null, fulfillment: 'CANFY', lineTotal: '100.00', currency: 'BRL' },
    ]);
    // Frete Canfy ausente persiste como linha CANFY de R$ 0,00 (modalidade registrada).
    expect(summary.shipments).toEqual([{ type: 'CANFY', amount: '0.00', source: 'MANUAL' }]);
    expect(h.tx.chargeSplit.createMany).not.toHaveBeenCalled();
    expect(h.calls.supplierLookups).toEqual([]);
  });

  it('B: produto Canfy com frete', async () => {
    const { summary } = await create({ items: [canfyItem(100)], canfyShippingAmount: 30 });
    expect(summary).toMatchObject({
      subtotal: '100.00',
      shipping: '30.00',
      total: '130.00',
      main: '130.00',
      margin: '100.00',
      splits: [],
    });
    expect(summary.shipments).toEqual([{ type: 'CANFY', amount: '30.00', source: 'MANUAL' }]);
  });

  it('C: produto Canfy com médico e frete', async () => {
    const { summary } = await create({
      items: [canfyItem(100)],
      canfyShippingAmount: 30,
      doctorSubaccountId: 'doctor-1',
    });
    expect(summary).toMatchObject({ subtotal: '100.00', total: '130.00', main: '125.00', margin: '95.00' });
    expect(summary.splits).toEqual([
      {
        subaccountId: 'doctor-1',
        recipientType: 'DOCTOR',
        calculationType: 'PERCENTAGE',
        basis: '100.00',
        value: '5.00',
      },
    ]);
  });

  it('D: produto Nacional e produto Canfy', async () => {
    const { summary } = await create({
      items: [supplierItem('nat-1', 100), canfyItem(100)],
      nationalShippingAmount: 20,
      canfyShippingAmount: 30,
    });
    expect(summary).toMatchObject({ subtotal: '200.00', shipping: '50.00', total: '250.00', main: '160.00' });
    expect(summary.splits).toEqual([
      expect.objectContaining({ subaccountId: 'nat-1', basis: '100.00', value: '90.00' }),
    ]);
  });

  it('E: as três modalidades simultaneamente, com médico', async () => {
    const { summary } = await create({
      items: [supplierItem('nat-1', 100), supplierItem('int-1', 100), canfyItem(100)],
      nationalShippingAmount: 20,
      internationalShippingAmount: 150,
      canfyShippingAmount: 30,
      doctorSubaccountId: 'doctor-1',
    });
    expect(summary).toMatchObject({
      subtotal: '300.00',
      shipping: '200.00',
      total: '500.00',
      margin: '145.00',
      main: '175.00',
    });
    expect(splitValue(summary, 'nat-1')).toBe('90.00');
    expect(splitValue(summary, 'int-1')).toBe('220.00');
    expect(splitValue(summary, 'doctor-1')).toBe('15.00');
    const distributed = summary.splits.reduce(
      (sum: Prisma.Decimal, split: any) => sum.plus(split.value),
      new Prisma.Decimal(0),
    );
    expect(distributed.toFixed(2)).toBe('325.00');
    expect(summary.shipments).toEqual([
      { type: 'NATIONAL', amount: '20.00', source: 'MANUAL' },
      { type: 'INTERNATIONAL', amount: '150.00', source: 'FIXED' },
      { type: 'CANFY', amount: '30.00', source: 'MANUAL' },
    ]);
  });

  it('F: as três modalidades com desconto de R$ 20,00', async () => {
    const { summary } = await create({
      items: [supplierItem('nat-1', 100), supplierItem('int-1', 100), canfyItem(100)],
      nationalShippingAmount: 20,
      internationalShippingAmount: 150,
      canfyShippingAmount: 30,
      doctorSubaccountId: 'doctor-1',
      discountType: 'FIXED',
      discountValue: 20,
    });
    expect(summary).toMatchObject({
      subtotal: '300.00',
      shipping: '200.00',
      discount: '20.00',
      total: '480.00',
      margin: '145.00',
      main: '155.00', // 125,00 de margem após desconto + 30,00 de frete Canfy
    });
    expect(splitValue(summary, 'nat-1')).toBe('90.00');
    expect(splitValue(summary, 'int-1')).toBe('220.00');
    expect(splitValue(summary, 'doctor-1')).toBe('15.00');
  });
});

describe('Modalidade Canfy — resolução e validação dos itens', () => {
  it('item Canfy válido não consulta subconta, fica sem fornecedor e em BRL', async () => {
    const { h } = await create({ items: [canfyItem(49.9, 3)] });
    expect(h.prisma.subaccount.findMany).not.toHaveBeenCalled();
    expect(h.persisted.items[0]).toMatchObject({
      supplierSubaccountId: null,
      fulfillmentType: FulfillmentType.CANFY,
      productId: null,
      productType: 'OIL',
      sourceCurrency: ProductPriceCurrency.BRL,
      exchangeRate: null,
    });
    expect(h.persisted.items[0].lineTotal.toFixed(2)).toBe('149.70');
  });

  it('rejeita Canfy com fornecedor externo (payload contraditório) sem consultar a subconta', async () => {
    const h = await rejects(
      { items: [canfyItem(100, 1, { supplierSubaccountId: 'nat-1' })] },
      'não pode ter fornecedor externo',
    );
    expect(h.prisma.subaccount.findMany).not.toHaveBeenCalled();
  });

  it('item avulso sem fornecedor e sem Canfy explícito continua rejeitado', async () => {
    await rejects(
      { items: [{ productName: 'Sem fornecedor', productType: 'OIL', unitPrice: 100, quantity: 1 }] },
      'informe o fornecedor',
    );
  });

  it('produto do catálogo não pode ser classificado como Canfy', async () => {
    await rejects(
      { items: [{ productId: 'prod-brl', quantity: 1, fulfillmentType: 'CANFY' }] },
      'produtos do catálogo não podem usar a modalidade Canfy',
    );
  });

  it('produto do catálogo continua exigindo fornecedor configurado', async () => {
    await rejects(
      { items: [{ productId: 'prod-sem-fornecedor', quantity: 1 }] },
      'não possui fornecedor configurado',
      env({
        products: [
          {
            id: 'prod-sem-fornecedor',
            name: 'Sem fornecedor',
            defaultPrice: '10.00',
            productType: 'OIL',
            supplierSubaccountId: null,
          },
        ],
      }),
    );
  });

  it('Canfy exige o tipo comercial do produto', async () => {
    await rejects({ items: [canfyItem(100, 1, { productType: undefined })] }, 'informe o tipo do produto');
  });

  it('Canfy exige nome do item', async () => {
    await rejects({ items: [canfyItem(100, 1, { productName: '  ' })] }, 'informe um produto do catálogo ou o nome');
  });

  it('Canfy exige valor unitário positivo', async () => {
    await rejects({ items: [canfyItem(0)] }, 'valor unitário deve ser maior que zero');
  });

  it('Canfy é bloqueado quando canfy_fulfillment_enabled não é exatamente "true"', async () => {
    for (const value of [undefined, 'false', 'TRUE', '1', '']) {
      const settings: Record<string, string> = {};
      if (value !== undefined) settings.canfy_fulfillment_enabled = value;
      await rejects({ items: [canfyItem(100)] }, 'modalidade Canfy está desabilitada', env({ settings }));
    }
  });

  it('chave desligada não afeta cobranças Nacional/Internacional', async () => {
    const { summary } = await create(
      { items: [supplierItem('nat-1', 100)], nationalShippingAmount: 10 },
      env({ settings: {} }),
    );
    expect(summary.total).toBe('110.00');
  });

  it('consulta médica não aceita item Canfy', async () => {
    await rejects(
      {
        orderKind: 'CONSULTATION',
        items: [{ productName: 'Consulta', unitPrice: 300, quantity: 1, fulfillmentType: 'CANFY' }],
      },
      'não se aplica a consultas',
    );
  });

  it('consulta médica não aceita frete Canfy', async () => {
    await rejects(
      {
        orderKind: 'CONSULTATION',
        items: [{ productName: 'Consulta', unitPrice: 300, quantity: 1 }],
        doctorSubaccountId: 'doctor-1',
        canfyShippingAmount: 10,
      },
      'Consulta médica não deve possuir frete',
    );
  });

  it('consulta médica permanece inalterada (snapshot NATIONAL, sem frete, sem fornecedor)', async () => {
    const { summary, h } = await create({
      orderKind: 'CONSULTATION',
      items: [{ productName: 'Consulta médica', unitPrice: 300, quantity: 1 }],
      doctorSubaccountId: 'doctor-1',
    });
    expect(summary).toMatchObject({ total: '300.00', main: '45.00', shipments: [] });
    expect(h.persisted.items[0]).toMatchObject({ fulfillmentType: 'NATIONAL', supplierSubaccountId: null });
  });

  it('produto internacional do catálogo preserva a conversão USD→BRL ao lado de item Canfy', async () => {
    const { h } = await create(
      { items: [{ productId: 'prod-usd', quantity: 1 }, canfyItem(10)] },
      env({ usdRate: '5.4321' }),
    );
    expect(h.persisted.items[0]).toMatchObject({
      fulfillmentType: 'INTERNATIONAL',
      sourceCurrency: 'USD',
    });
    expect(h.persisted.items[0].unitPrice.toFixed(2)).toBe('108.64');
    expect(h.persisted.items[1]).toMatchObject({ fulfillmentType: 'CANFY', sourceCurrency: 'BRL' });
  });

  it.each([
    ['inexistente', 'nao-existe', 'não encontrado'],
    ['inativo', 'inativo', 'está inativo'],
    ['excluído', 'excluido', 'foi excluído'],
    ['com tipo inválido', 'medico', 'não está classificada como Fornecedor'],
    ['sem wallet', 'sem-wallet', 'não possui walletId'],
    ['sem modalidade', 'sem-modalidade', 'ainda não possui modalidade'],
  ])('fornecedor %s continua rejeitado junto de item Canfy', async (_label, supplierId, message) => {
    await rejects(
      { items: [canfyItem(100), supplierItem(supplierId, 100)] },
      message,
      env({
        suppliers: [
          { id: 'inativo', fulfillmentType: FulfillmentType.NATIONAL, active: false },
          { id: 'excluido', fulfillmentType: FulfillmentType.NATIONAL, deletedAt: new Date() },
          { id: 'medico', fulfillmentType: null, type: 'DOCTOR' },
          { id: 'sem-wallet', fulfillmentType: FulfillmentType.NATIONAL, walletId: null },
          { id: 'sem-modalidade', fulfillmentType: null },
        ],
      }),
    );
  });

  it('modalidade explícita divergente do fornecedor é rejeitada (avulso e catálogo)', async () => {
    await rejects(
      { items: [{ ...supplierItem('nat-1', 100), fulfillmentType: 'INTERNATIONAL' }] },
      'diverge da modalidade do fornecedor',
    );
    await rejects(
      { items: [{ productId: 'prod-brl', quantity: 1, fulfillmentType: 'INTERNATIONAL' }] },
      'diverge da modalidade do fornecedor',
    );
  });
});

describe('Modalidade Canfy — fretes', () => {
  it('frete Canfy com centavos', async () => {
    const { summary } = await create({ items: [canfyItem(10.1)], canfyShippingAmount: 12.34 });
    expect(summary).toMatchObject({ total: '22.44', main: '22.44' });
  });

  it('frete Canfy explícito zero', async () => {
    const { summary } = await create({ items: [canfyItem(10)], canfyShippingAmount: 0 });
    expect(summary.shipments).toEqual([{ type: 'CANFY', amount: '0.00', source: 'MANUAL' }]);
    expect(summary.total).toBe('10.00');
  });

  it('frete Canfy não herda frete padrão internacional nem o nacional', async () => {
    const { summary } = await create({
      items: [canfyItem(10), supplierItem('nat-1', 10)],
      nationalShippingAmount: 25,
    });
    expect(summary.shipments).toEqual([
      { type: 'NATIONAL', amount: '25.00', source: 'MANUAL' },
      { type: 'CANFY', amount: '0.00', source: 'MANUAL' },
    ]);
  });

  it('múltiplos itens Canfy têm um único frete agregado (não multiplica)', async () => {
    const { summary } = await create({
      items: [canfyItem(10, 2), canfyItem(20, 3), canfyItem(5.55)],
      canfyShippingAmount: 30,
    });
    expect(summary.shipments).toEqual([{ type: 'CANFY', amount: '30.00', source: 'MANUAL' }]);
    expect(summary).toMatchObject({ subtotal: '85.55', total: '115.55', main: '115.55' });
  });

  it('frete Canfy positivo sem item Canfy é rejeitado', async () => {
    await rejects(
      { items: [supplierItem('nat-1', 100)], canfyShippingAmount: 0.01 },
      'Frete Canfy informado, mas o pedido não possui item Canfy',
    );
  });

  it('frete Canfy zero sem item Canfy é ignorado, como nas demais modalidades', async () => {
    const { summary } = await create({ items: [supplierItem('nat-1', 100)], canfyShippingAmount: 0 });
    expect(summary.shipments).toEqual([{ type: 'NATIONAL', amount: '0.00', source: 'MANUAL' }]);
  });

  it.each([[-1], [10.005], [Number.NaN], [Number.POSITIVE_INFINITY]])(
    'frete Canfy monetariamente inválido (%p) é rejeitado pelo serviço',
    async (value) => {
      await rejects({ items: [canfyItem(10)], canfyShippingAmount: value }, 'Frete Canfy inválido');
    },
  );

  it.each([[-1], [10.005], ['abc'], [Number.NaN]])(
    'frete Canfy inválido (%p) é rejeitado pelo DTO',
    async (value) => {
      const dto = plainToInstance(CreateChargeDto, {
        ...baseChargeDto,
        items: [canfyItem(10)],
        canfyShippingAmount: value,
      });
      const errors = await validate(dto);
      expect(errors.map((error) => error.property)).toContain('canfyShippingAmount');
    },
  );

  it('DTO aceita fulfillmentType CANFY no item e rejeita valores desconhecidos', async () => {
    const ok = await validate(
      plainToInstance(CreateChargeDto, { ...baseChargeDto, items: [canfyItem(10)], canfyShippingAmount: 30 }),
    );
    expect(ok).toHaveLength(0);
    const bad = await validate(
      plainToInstance(CreateChargeDto, {
        ...baseChargeDto,
        items: [canfyItem(10, 1, { fulfillmentType: 'OWN' })],
      }),
    );
    expect(bad).toHaveLength(1);
  });

  it('frete internacional explicitamente zerado permanece zero (padrão só quando ausente)', async () => {
    const zero = await create({ items: [supplierItem('int-1', 100), canfyItem(10)], internationalShippingAmount: 0 });
    expect(zero.summary.shipments[0]).toEqual({ type: 'INTERNATIONAL', amount: '0.00', source: 'FIXED' });
    const absent = await create({ items: [supplierItem('int-1', 100), canfyItem(10)] });
    expect(absent.summary.shipments[0]).toEqual({ type: 'INTERNATIONAL', amount: '150.00', source: 'FIXED' });
  });

  it('frete Canfy nunca entra no rateio entre fornecedores (base exclui itens Canfy)', async () => {
    const { summary } = await create({
      items: [supplierItem('nat-1', 100), supplierItem('nat-2', 200), canfyItem(700)],
      nationalShippingAmount: 10,
      canfyShippingAmount: 99.99,
    });
    // Rateio nacional 10,00 por 100/300 e 200/300: 3,33 + 6,67 (centavo remanescente no último).
    expect(splitValue(summary, 'nat-1')).toBe('73.33');
    expect(splitValue(summary, 'nat-2')).toBe('146.67');
    expect(summary).toMatchObject({ subtotal: '1000.00', total: '1109.99' });
    // principal = (1000 - 70 - 140) + 99,99
    expect(summary.main).toBe('889.99');
  });

  it('rateio entre múltiplos fornecedores por modalidade preserva centavos com item Canfy', async () => {
    const { summary } = await create({
      items: [
        supplierItem('nat-1', 33.33),
        supplierItem('nat-2', 66.67),
        supplierItem('int-1', 10),
        supplierItem('int-2', 20),
        canfyItem(1),
      ],
      nationalShippingAmount: 0.1,
      internationalShippingAmount: 100,
      canfyShippingAmount: 0.01,
    });
    // nacional 0,10: 0,03 (33,33%) + 0,07 ; internacional 100: 33,33 + 66,67
    expect(splitValue(summary, 'nat-1')).toBe(new Prisma.Decimal('23.33').plus('0.03').toFixed(2));
    expect(splitValue(summary, 'nat-2')).toBe(new Prisma.Decimal('46.67').plus('0.07').toFixed(2));
    expect(splitValue(summary, 'int-1')).toBe('40.33');
    expect(splitValue(summary, 'int-2')).toBe('80.67');
    expect(summary.main).toBe(new Prisma.Decimal('131').minus('91').plus('0.01').toFixed(2));
  });
});

describe('Modalidade Canfy — repasses, margem e descontos', () => {
  it('repasse médico fixo em cobrança só Canfy', async () => {
    const { summary } = await create({
      items: [canfyItem(100)],
      doctorSubaccountId: 'doctor-1',
      splits: [{ subaccountId: 'doctor-1', calculationType: 'FIXED', value: 12.34 }],
    });
    expect(summary.splits).toEqual([expect.objectContaining({ calculationType: 'FIXED', value: '12.34' })]);
    expect(summary.main).toBe('87.66');
  });

  it('repasse de fornecedor fixo e percentual convivem com item Canfy', async () => {
    const { summary } = await create({
      items: [supplierItem('nat-1', 100), supplierItem('int-1', 200), canfyItem(50)],
      splits: [
        { subaccountId: 'nat-1', calculationType: 'FIXED', value: 55.55 },
        { subaccountId: 'int-1', calculationType: 'PERCENTAGE', value: 60 },
      ],
      internationalShippingAmount: 0,
    });
    expect(splitValue(summary, 'nat-1')).toBe('55.55');
    expect(splitValue(summary, 'int-1')).toBe('120.00');
    expect(summary.main).toBe('174.45');
  });

  it('override para fornecedor que deixou a cobrança (virou Canfy) é rejeitado', async () => {
    await rejects(
      {
        items: [canfyItem(100)],
        splits: [{ subaccountId: 'nat-1', calculationType: 'PERCENTAGE', value: 70 }],
      },
      'não pertence a esta cobrança',
    );
  });

  it('repasse fixo acima da base do médico é rejeitado', async () => {
    await rejects(
      {
        items: [canfyItem(100)],
        doctorSubaccountId: 'doctor-1',
        splits: [{ subaccountId: 'doctor-1', calculationType: 'FIXED', value: 100.01 }],
      },
      'excede a base',
    );
  });

  it('desconto igual à margem máxima é aceito; frete Canfy não amplia a margem', async () => {
    const ok = await create({
      items: [canfyItem(100)],
      doctorSubaccountId: 'doctor-1',
      canfyShippingAmount: 30,
      discountType: 'FIXED',
      discountValue: 95,
    });
    expect(ok.summary).toMatchObject({ total: '35.00', main: '30.00', margin: '95.00' });

    await rejects(
      {
        items: [canfyItem(100)],
        doctorSubaccountId: 'doctor-1',
        canfyShippingAmount: 30,
        discountType: 'FIXED',
        discountValue: 95.01,
      },
      'excede a margem disponível da CanFy de R$ 95.00',
    );
  });

  it('desconto percentual sobre subtotal com item Canfy', async () => {
    const { summary } = await create({
      items: [supplierItem('nat-1', 100), canfyItem(100)],
      discountType: 'PERCENTAGE',
      discountValue: 10,
      nationalShippingAmount: 0,
    });
    expect(summary).toMatchObject({ discount: '20.00', total: '180.00', main: '110.00' });
  });

  it('desconto de 100% em cobrança só Canfy com frete mantém total positivo pelo frete', async () => {
    const { summary } = await create({
      items: [canfyItem(100)],
      canfyShippingAmount: 0.01,
      discountType: 'PERCENTAGE',
      discountValue: 100,
    });
    expect(summary).toMatchObject({ total: '0.01', main: '0.01' });
  });

  it('total zero continua rejeitado', async () => {
    await rejects(
      { items: [canfyItem(100)], discountType: 'PERCENTAGE', discountValue: 100 },
      'O total da cobrança deve ser maior que zero',
    );
  });

  it('quantidades elevadas e valores altos fecham ao centavo', async () => {
    const { summary } = await create({
      items: [canfyItem(99999.99, 999), supplierItem('nat-1', 12345.67, 999)],
      nationalShippingAmount: 0.03,
      canfyShippingAmount: 1234.56,
      doctorSubaccountId: 'doctor-1',
    });
    // 99.999,99 × 999 = 99.899.990,01 ; 12.345,67 × 999 = 12.333.324,33
    expect(summary.subtotal).toBe('112233314.34');
    // médico 5% de 112.233.314,34 = 5.611.665,717 -> 5.611.665,72
    expect(splitValue(summary, 'doctor-1')).toBe('5611665.72');
    // fornecedor 70% de 12.333.324,33 = 8.633.327,031 -> 8.633.327,03 + frete 0,03
    expect(splitValue(summary, 'nat-1')).toBe('8633327.06');
    expect(summary.total).toBe('112234548.93');
    // principal = 112.234.548,93 − 5.611.665,72 − 8.633.327,06
    expect(summary.main).toBe('97989556.15');
  });
});

describe('Modalidade Canfy — combinações de modalidades', () => {
  const combos: Array<[string, Array<'N' | 'I' | 'C'>]> = [
    ['Nacional', ['N']],
    ['Internacional', ['I']],
    ['Canfy', ['C']],
    ['Nacional + Internacional', ['N', 'I']],
    ['Nacional + Canfy', ['N', 'C']],
    ['Internacional + Canfy', ['I', 'C']],
    ['Nacional + Internacional + Canfy', ['N', 'I', 'C']],
  ];

  it.each(combos)('%s (múltiplos itens e fornecedores) fecha a composição', async (_name, kinds) => {
    const items: Record<string, unknown>[] = [];
    if (kinds.includes('N')) items.push(supplierItem('nat-1', 10.01, 2), supplierItem('nat-2', 33.33));
    if (kinds.includes('I')) items.push(supplierItem('int-1', 77.77), supplierItem('int-2', 0.99, 3));
    if (kinds.includes('C')) items.push(canfyItem(12.5, 2), canfyItem(0.01));
    const payload = {
      items,
      doctorSubaccountId: 'doctor-1',
      ...(kinds.includes('N') ? { nationalShippingAmount: 9.99 } : {}),
      ...(kinds.includes('I') ? { internationalShippingAmount: 100.01 } : {}),
      ...(kinds.includes('C') ? { canfyShippingAmount: 7.77 } : {}),
    };
    const { summary } = await create(payload);
    const expected = referenceModel(payload);
    expect(summary).toMatchObject(expected.summary);
    expect(summary.shipments.map((row: any) => row.type)).toEqual(
      (['N', 'I', 'C'] as const)
        .filter((kind) => kinds.includes(kind))
        .map((kind) => ({ N: 'NATIONAL', I: 'INTERNATIONAL', C: 'CANFY' })[kind]),
    );
  });
});

describe('Modalidade Canfy — invariantes financeiras', () => {
  const payload = {
    items: [supplierItem('nat-1', 100), supplierItem('int-1', 100), canfyItem(100)],
    nationalShippingAmount: 20,
    internationalShippingAmount: 150,
    canfyShippingAmount: 30,
    doctorSubaccountId: 'doctor-1',
  };
  const D = (value: string) => new Prisma.Decimal(value);

  async function violated(mutate: (service: any) => void, message: string) {
    const h = createChargeHarness(env());
    mutate(h.service as any);
    await expect(h.service.create({ ...baseChargeDto, ...payload } as any, 'user-1')).rejects.toThrow(
      new BadRequestException(message),
    );
    expect(h.prisma.$transaction).not.toHaveBeenCalled();
  }

  it('1. frete total = frete de fornecedores + frete Canfy', async () => {
    await violated((service) => {
      const original = service.summarizeShipping.bind(service);
      jest.spyOn(service, 'summarizeShipping').mockImplementation((rows: any) => ({
        ...original(rows),
        mainAccountTotal: D('0'),
      }));
    }, 'Composição de frete inconsistente nesta cobrança');
  });

  it('2. frete Canfy nunca é distribuído a fornecedor', async () => {
    await violated((service) => {
      const original = service.allocateShippingToSuppliers.bind(service);
      jest.spyOn(service, 'allocateShippingToSuppliers').mockImplementation((items: any, rows: any) => {
        const allocations = original(items, rows);
        allocations.set('nat-1', allocations.get('nat-1').plus(30));
        return allocations;
      });
    }, 'Não foi possível distribuir integralmente o frete Nacional/Internacional entre os fornecedores');
  });

  it('2b. todo frete de fornecedor precisa ser distribuído', async () => {
    await violated((service) => {
      const original = service.allocateShippingToSuppliers.bind(service);
      jest.spyOn(service, 'allocateShippingToSuppliers').mockImplementation((items: any, rows: any) => {
        const allocations = original(items, rows);
        allocations.delete('int-1');
        return allocations;
      });
    }, 'Não foi possível distribuir integralmente o frete Nacional/Internacional entre os fornecedores');
  });

  it('3. somente fornecedores recebem frete', async () => {
    await violated((service) => {
      const original = service.buildSplits.bind(service);
      jest.spyOn(service, 'buildSplits').mockImplementation((...args: any[]) =>
        original(...args).map((split: any) =>
          split.recipientType === 'DOCTOR'
            ? { ...split, shippingValue: D('1'), calculatedValue: split.calculatedValue.plus(1) }
            : split.subaccountId === 'nat-1'
              ? { ...split, shippingValue: split.shippingValue.minus(1), calculatedValue: split.calculatedValue.minus(1) }
              : split,
        ),
      );
    }, 'Somente fornecedores podem receber repasse de frete');
  });

  it('4. repasses = comerciais + frete de fornecedores', async () => {
    await violated((service) => {
      const original = service.buildSplits.bind(service);
      jest.spyOn(service, 'buildSplits').mockImplementation((...args: any[]) =>
        original(...args).map((split: any) =>
          split.subaccountId === 'int-1' ? { ...split, calculatedValue: split.calculatedValue.plus(30) } : split,
        ),
      );
    }, 'Não foi possível distribuir integralmente o frete entre os fornecedores');
  });
});

/* ------------------------------------------------------------------------- */
/* Modelo de referência independente + teste de propriedade                   */
/* ------------------------------------------------------------------------- */

type RefSplit = { subaccountId: string; basis: string; value: string };

/**
 * Oráculo escrito de forma independente do serviço, a partir das regras de
 * negócio: base de fornecedor = seus itens; base do médico = subtotal; frete
 * N/I rateado proporcionalmente (ordem de aparição, centavo remanescente no
 * último); frete Canfy fica na conta principal.
 */
function referenceModel(payload: any) {
  const D = (v: Prisma.Decimal.Value) => new Prisma.Decimal(v);
  const r2 = (v: Prisma.Decimal) => v.toDecimalPlaces(2);
  const supplierType: Record<string, 'N' | 'I'> = { 'nat-1': 'N', 'nat-2': 'N', 'int-1': 'I', 'int-2': 'I' };
  const lines = payload.items.map((item: any) => ({
    supplier: item.fulfillmentType === 'CANFY' ? null : (item.supplierSubaccountId as string),
    kind: item.fulfillmentType === 'CANFY' ? 'C' : supplierType[item.supplierSubaccountId],
    total: r2(D(item.unitPrice).toDecimalPlaces(2).mul(item.quantity)),
  }));
  const subtotal = r2(lines.reduce((s: Prisma.Decimal, l: any) => s.plus(l.total), D(0)));
  const has = (k: string) => lines.some((l: any) => l.kind === k);
  const ship = {
    N: has('N') ? r2(D(payload.nationalShippingAmount ?? 0)) : D(0),
    I: has('I') ? r2(D(payload.internationalShippingAmount ?? 150)) : D(0),
    C: has('C') ? r2(D(payload.canfyShippingAmount ?? 0)) : D(0),
  };
  const bases = new Map<string, Prisma.Decimal>();
  for (const l of lines) if (l.supplier) bases.set(l.supplier, (bases.get(l.supplier) ?? D(0)).plus(l.total));
  const shippingOf = new Map<string, Prisma.Decimal>();
  for (const kind of ['N', 'I'] as const) {
    const amount = ship[kind];
    if (amount.lte(0)) continue;
    const entries = [...bases.entries()].filter(([id]) => supplierType[id] === kind);
    const totalBasis = entries.reduce((s, [, b]) => s.plus(b), D(0));
    let allocated = D(0);
    entries.forEach(([id, basis], index) => {
      const remaining = r2(amount.minus(allocated));
      const proportional = r2(amount.mul(basis).div(totalBasis));
      const share = index === entries.length - 1 ? remaining : Prisma.Decimal.min(proportional, remaining);
      allocated = r2(allocated.plus(share));
      shippingOf.set(id, r2((shippingOf.get(id) ?? D(0)).plus(share)));
    });
  }
  const overrides = new Map<string, any>((payload.splits ?? []).map((s: any) => [s.subaccountId, s]));
  const commercialOf = (id: string, basis: Prisma.Decimal, pct: number) => {
    const o = overrides.get(id);
    if (o?.calculationType === 'FIXED') return r2(D(o.value));
    return r2(basis.mul(o ? o.value : pct).div(100));
  };
  const splits: RefSplit[] = [];
  let commercial = D(0);
  let distributed = D(0);
  for (const [id, basis] of bases) {
    const c = commercialOf(id, r2(basis), 70);
    commercial = commercial.plus(c);
    const v = r2(c.plus(shippingOf.get(id) ?? 0));
    distributed = distributed.plus(v);
    splits.push({ subaccountId: id, basis: r2(basis).toFixed(2), value: v.toFixed(2) });
  }
  if (payload.doctorSubaccountId) {
    const c = commercialOf(payload.doctorSubaccountId, subtotal, 5);
    commercial = commercial.plus(c);
    distributed = distributed.plus(c);
    splits.push({ subaccountId: payload.doctorSubaccountId, basis: subtotal.toFixed(2), value: c.toFixed(2) });
  }
  const discount =
    payload.discountType === 'FIXED'
      ? r2(D(payload.discountValue))
      : payload.discountType === 'PERCENTAGE'
        ? r2(subtotal.mul(payload.discountValue).div(100))
        : D(0);
  const shippingTotal = ship.N.plus(ship.I).plus(ship.C);
  const total = r2(subtotal.minus(discount).plus(shippingTotal));
  const margin = r2(subtotal.minus(commercial));
  return {
    margin,
    commercial,
    canfyShipping: ship.C,
    summary: {
      subtotal: subtotal.toFixed(2),
      discount: discount.toFixed(2),
      shipping: shippingTotal.toFixed(2),
      total: total.toFixed(2),
      margin: margin.toFixed(2),
      main: r2(total.minus(distributed)).toFixed(2),
      splits: splits.map((s) => expect.objectContaining(s)),
    },
  };
}

/** PRNG determinístico (mulberry32): reprodutível sem dependência externa. */
function prng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function randomCanfyPayload(rand: () => number) {
  const cents = (max: number) => (1 + Math.floor(rand() * max)) / 100;
  const pick = <T,>(list: T[]) => list[Math.floor(rand() * list.length)];
  const items = Array.from({ length: 1 + Math.floor(rand() * 6) }, () => {
    const kind = pick(['nat-1', 'nat-2', 'int-1', 'int-2', 'C', 'C']);
    const unitPrice = cents(250000);
    const quantity = 1 + Math.floor(rand() * 5);
    return kind === 'C' ? canfyItem(unitPrice, quantity) : supplierItem(kind, unitPrice, quantity);
  });
  const payload: any = { items };
  const shipping = () => (rand() < 0.2 ? 0 : rand() < 0.2 ? undefined : cents(40000));
  const n = shipping();
  const i = shipping();
  const c = shipping();
  if (n !== undefined) payload.nationalShippingAmount = n;
  if (i !== undefined) payload.internationalShippingAmount = i;
  if (c !== undefined) payload.canfyShippingAmount = c;
  const kinds = new Set(items.map((item: any) => (item.fulfillmentType === 'CANFY' ? 'C' : item.supplierSubaccountId[0])));
  if (!kinds.has('n')) delete payload.nationalShippingAmount;
  if (!kinds.has('i')) delete payload.internationalShippingAmount;
  if (!kinds.has('C')) delete payload.canfyShippingAmount;
  if (rand() < 0.5) payload.doctorSubaccountId = 'doctor-1';
  const recipients = [...new Set(items.map((item: any) => item.supplierSubaccountId).filter(Boolean))] as string[];
  if (payload.doctorSubaccountId) recipients.push('doctor-1');
  payload.splits = recipients
    .filter(() => rand() < 0.3)
    .map((id) => ({ subaccountId: id, calculationType: 'PERCENTAGE', value: Math.floor(rand() * 9000) / 100 }));
  return payload;
}

describe('Modalidade Canfy — propriedade (2.000 cobranças aleatórias, seed fixa)', () => {
  it('composição fecha ao centavo e coincide com o modelo de referência', async () => {
    const rand = prng(20261210);
    let checked = 0;
    for (let run = 0; run < 2000; run += 1) {
      const payload = randomCanfyPayload(rand);
      const reference = referenceModel(payload);
      if (reference.commercial.gt(reference.summary.subtotal)) continue; // inválido por construção
      // Desconto aleatório dentro da margem (às vezes exatamente a margem).
      const roll = rand();
      if (roll < 0.3 && reference.margin.gt(0)) {
        payload.discountType = 'FIXED';
        payload.discountValue = Number(
          (roll < 0.05 ? reference.margin : reference.margin.mul(rand()).toDecimalPlaces(2, 1)).toFixed(2),
        );
        if (payload.discountValue <= 0) delete payload.discountType;
      }
      const expected = referenceModel(payload);
      if (new Prisma.Decimal(expected.summary.total).lte(0)) continue;

      const { summary, h } = await create(payload);
      expect(summary).toMatchObject(expected.summary);

      const D = (v: string) => new Prisma.Decimal(v);
      const distributed = summary.splits.reduce((s: Prisma.Decimal, x: any) => s.plus(x.value), D('0'));
      // Conservação: total = repasses a terceiros + saldo residual bruto.
      expect(distributed.plus(summary.main).toFixed(2)).toBe(summary.total);
      // Saldo residual bruto = margem após desconto + frete Canfy.
      expect(D(summary.margin).minus(summary.discount).plus(expected.canfyShipping).toFixed(2)).toBe(
        summary.main,
      );
      expect(D(summary.main).gte(0)).toBe(true);
      // Frete total = soma das linhas; CANFY presente sse houver item Canfy.
      const hasCanfy = summary.items.some((item: any) => item.fulfillment === 'CANFY');
      expect(summary.shipments.some((row: any) => row.type === ShipmentType.CANFY)).toBe(hasCanfy);
      // Item Canfy nunca tem fornecedor; nenhum split sem base real.
      for (const item of h.persisted.items) {
        if (item.fulfillmentType === 'CANFY') expect(item.supplierSubaccountId).toBeNull();
      }
      checked += 1;
    }
    expect(checked).toBeGreaterThan(1500);
  });
});

export { referenceModel };
