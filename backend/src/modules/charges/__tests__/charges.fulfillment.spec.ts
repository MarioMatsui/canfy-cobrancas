import { BadRequestException } from '@nestjs/common';
import {
  FulfillmentType,
  OrderKind,
  Prisma,
  ProductPriceCurrency,
} from '@prisma/client';
import { AsaasService } from '../../../asaas/asaas.service';
import { PrismaService } from '../../../common/prisma/prisma.service';
import { ExchangeRateService } from '../../../common/exchange-rate/exchange-rate.service';
import { ChargesService } from '../charges.service';

describe('ChargesService supplier fulfillment', () => {
  let service: ChargesService;
  let prisma: any;

  beforeEach(() => {
    prisma = {
      product: {
        findMany: jest.fn().mockResolvedValue([]),
      },
      subaccount: {
        findMany: jest.fn().mockResolvedValue([]),
      },
    };

    service = new ChargesService(
      prisma as PrismaService,
      {} as AsaasService,
      {
        getUsdBrlQuote: jest.fn().mockResolvedValue({
          pair: 'USD-BRL',
          rate: new Prisma.Decimal('5.30'),
          quotedAt: new Date('2026-10-02T03:00:00Z'),
          source: 'AWESOME_API',
        }),
      } as unknown as ExchangeRateService,
    );
  });

  const manualItem = (overrides: Record<string, unknown> = {}) => ({
    productName: 'Óleo teste',
    productType: 'OIL',
    quantity: 1,
    unitPrice: 100,
    supplierSubaccountId: 'supplier-1',
    ...overrides,
  });

  const supplier = (overrides: Record<string, unknown> = {}) => ({
    id: 'supplier-1',
    name: 'Fornecedor teste',
    type: 'SUPPLIER',
    active: true,
    deletedAt: null,
    walletId: 'wallet-1',
    fulfillmentType: FulfillmentType.NATIONAL,
    ...overrides,
  });

  async function resolve(items: any[]) {
    return (service as any).resolveItems(items, OrderKind.PRODUCT, { canfyEnabled: true });
  }

  it('resolve NATIONAL pelo fornecedor quando a modalidade é omitida', async () => {
    prisma.subaccount.findMany.mockResolvedValue([supplier()]);

    const items = await resolve([manualItem()]);

    expect(items[0].fulfillmentType).toBe(FulfillmentType.NATIONAL);
  });

  it('aceita modalidade explícita igual à do fornecedor', async () => {
    prisma.subaccount.findMany.mockResolvedValue([supplier()]);

    const items = await resolve([manualItem({ fulfillmentType: FulfillmentType.NATIONAL })]);

    expect(items[0].fulfillmentType).toBe(FulfillmentType.NATIONAL);
  });

  // Antes, a modalidade enviada era ignorada silenciosamente. Agora uma
  // divergência explícita é rejeitada (nunca sobrescreve o fornecedor).
  it('rejeita modalidade explícita divergente da modalidade do fornecedor', async () => {
    prisma.subaccount.findMany.mockResolvedValue([supplier()]);

    await expect(
      resolve([manualItem({ fulfillmentType: FulfillmentType.INTERNATIONAL })]),
    ).rejects.toThrow('diverge da modalidade do fornecedor');
  });

  it('produto de catálogo usa o fornecedor, não Product.fulfillmentType', async () => {
    prisma.product.findMany.mockResolvedValue([
      {
        id: 'product-1',
        name: 'Produto catálogo',
        sku: 'SKU-1',
        defaultPrice: new Prisma.Decimal(120),
        productType: 'OIL',
        supplierSubaccountId: 'supplier-1',
        priceCurrency: ProductPriceCurrency.BRL,
        fulfillmentType: FulfillmentType.INTERNATIONAL,
      },
    ]);
    prisma.subaccount.findMany.mockResolvedValue([supplier()]);

    // Product.fulfillmentType (legado, INTERNATIONAL) não influencia: vale o fornecedor.
    const items = await resolve([{ productId: 'product-1', quantity: 1 }]);

    expect(items[0].supplierSubaccountId).toBe('supplier-1');
    expect(items[0].fulfillmentType).toBe(FulfillmentType.NATIONAL);
    expect(items[0].sourceCurrency).toBe(ProductPriceCurrency.BRL);
  });

  it('converte produto internacional de USD para BRL e congela a auditoria cambial', async () => {
    prisma.product.findMany.mockResolvedValue([
      {
        id: 'product-usd',
        name: 'Produto importado',
        sku: 'USD-1',
        defaultPrice: new Prisma.Decimal(100),
        priceCurrency: ProductPriceCurrency.USD,
        productType: 'OIL',
        supplierSubaccountId: 'supplier-1',
        fulfillmentType: FulfillmentType.NATIONAL,
      },
    ]);
    prisma.subaccount.findMany.mockResolvedValue([
      supplier({ fulfillmentType: FulfillmentType.INTERNATIONAL }),
    ]);

    const items = await resolve([{ productId: 'product-usd', quantity: 2 }]);

    expect(items[0].unitPrice.toFixed(2)).toBe('530.00');
    expect(items[0].lineTotal.toFixed(2)).toBe('1060.00');
    expect(items[0].sourceUnitPrice.toFixed(2)).toBe('100.00');
    expect(items[0].sourceCurrency).toBe(ProductPriceCurrency.USD);
    expect(items[0].exchangeRate.toString()).toBe('5.3');
  });

  it('produto de catálogo resolve productType pelo catálogo e rejeita sobrescrita divergente', async () => {
    prisma.product.findMany.mockResolvedValue([
      {
        id: 'product-1',
        name: 'Produto catálogo',
        sku: 'SKU-1',
        defaultPrice: new Prisma.Decimal(120),
        productType: 'GUMMY',
        supplierSubaccountId: 'supplier-1',
        priceCurrency: ProductPriceCurrency.BRL,
        fulfillmentType: FulfillmentType.INTERNATIONAL,
      },
    ]);
    prisma.subaccount.findMany.mockResolvedValue([supplier()]);

    const items = await resolve([{ productId: 'product-1', quantity: 1 }]);
    expect(items[0].productType).toBe('GUMMY');

    await expect(
      resolve([{ productId: 'product-1', productType: 'OIL', quantity: 1 }]),
    ).rejects.toThrow('o tipo enviado diverge do catálogo');
  });

  it('produto de catálogo rejeita fornecedor enviado que diverge do catálogo', async () => {
    prisma.product.findMany.mockResolvedValue([
      {
        id: 'product-1',
        name: 'Produto catálogo',
        sku: 'SKU-1',
        defaultPrice: new Prisma.Decimal(120),
        productType: 'OIL',
        supplierSubaccountId: 'supplier-1',
        priceCurrency: ProductPriceCurrency.BRL,
        fulfillmentType: FulfillmentType.INTERNATIONAL,
      },
    ]);
    prisma.subaccount.findMany.mockResolvedValue([supplier()]);

    await expect(
      resolve([
        {
          productId: 'product-1',
          quantity: 1,
          supplierSubaccountId: 'supplier-2',
        },
      ]),
    ).rejects.toThrow('o fornecedor enviado diverge do catálogo');
  });

  it('resolve cobrança mista com modalidades de fornecedores diferentes', async () => {
    prisma.subaccount.findMany.mockResolvedValue([
      supplier(),
      supplier({
        id: 'supplier-2',
        name: 'Fornecedor internacional',
        walletId: 'wallet-2',
        fulfillmentType: FulfillmentType.INTERNATIONAL,
      }),
    ]);

    const items = await resolve([
      manualItem(),
      manualItem({
        productName: 'Gummy teste',
        productType: 'GUMMY',
        supplierSubaccountId: 'supplier-2',
      }),
    ]);

    expect(items.map((item: any) => item.fulfillmentType)).toEqual([
      FulfillmentType.NATIONAL,
      FulfillmentType.INTERNATIONAL,
    ]);
  });

  it('bloqueia fornecedor sem modalidade configurada com mensagem clara', async () => {
    prisma.subaccount.findMany.mockResolvedValue([
      supplier({ fulfillmentType: null }),
    ]);

    await expect(resolve([manualItem()])).rejects.toThrow(
      'ainda não possui modalidade Nacional/Internacional configurada',
    );
  });

  it.each([
    ['inativo', { active: false }],
    ['tipo inválido', { type: 'DOCTOR' }],
    ['excluído', { deletedAt: new Date() }],
    ['sem wallet', { walletId: null }],
  ])('bloqueia fornecedor %s', async (_label, overrides) => {
    prisma.subaccount.findMany.mockResolvedValue([supplier(overrides)]);

    await expect(resolve([manualItem()])).rejects.toBeInstanceOf(
      BadRequestException,
    );
  });

  it('mantém o fluxo de frete nacional, internacional e misto usando os snapshots resolvidos', async () => {
    prisma.subaccount.findMany.mockResolvedValue([
      supplier(),
      supplier({
        id: 'supplier-2',
        name: 'Fornecedor internacional',
        walletId: 'wallet-2',
        fulfillmentType: FulfillmentType.INTERNATIONAL,
      }),
    ]);

    const resolved = await resolve([
      manualItem(),
      manualItem({
        productName: 'Gummy teste',
        productType: 'GUMMY',
        supplierSubaccountId: 'supplier-2',
      }),
    ]);

    const rules = { internationalShipping: new Prisma.Decimal(150) };
    const nationalOnly = (service as any).calculateShipping(
      { nationalShippingAmount: 25 },
      OrderKind.PRODUCT,
      [resolved[0]],
      rules,
    );
    expect(nationalOnly.rows.map((row: any) => row.type)).toEqual(['NATIONAL']);

    const internationalOnly = (service as any).calculateShipping(
      {},
      OrderKind.PRODUCT,
      [resolved[1]],
      rules,
    );
    expect(internationalOnly.rows.map((row: any) => row.type)).toEqual(['INTERNATIONAL']);
    expect(Number(internationalOnly.total)).toBe(150);

    const mixed = (service as any).calculateShipping(
      { nationalShippingAmount: 25, internationalShippingAmount: 150 },
      OrderKind.PRODUCT,
      resolved,
      rules,
    );
    expect(mixed.rows.map((row: any) => row.type)).toEqual([
      'NATIONAL',
      'INTERNATIONAL',
    ]);
    expect(Number(mixed.total)).toBe(175);
  });

  it('mantém o valor resolvido como snapshot mesmo se o fornecedor mudar depois', async () => {
    const storedSupplier = supplier();
    prisma.subaccount.findMany.mockResolvedValue([storedSupplier]);

    const items = await resolve([manualItem()]);
    const supplierAfterChange = {
      ...storedSupplier,
      fulfillmentType: FulfillmentType.INTERNATIONAL,
    };

    expect(supplierAfterChange.fulfillmentType).toBe(FulfillmentType.INTERNATIONAL);
    expect(items[0].fulfillmentType).toBe(FulfillmentType.NATIONAL);
  });

  it('consulta não consulta fornecedor e continua sem frete', async () => {
    const consultationItems = await (service as any).resolveItems(
      [
        {
          productName: 'Consulta médica',
          quantity: 1,
          unitPrice: 99,
        },
      ],
      OrderKind.CONSULTATION,
    );

    expect(prisma.subaccount.findMany).not.toHaveBeenCalled();

    const shipping = (service as any).calculateShipping(
      { nationalShippingAmount: 0, internationalShippingAmount: 0 },
      OrderKind.CONSULTATION,
      consultationItems,
      {},
    );

    expect(shipping.rows).toEqual([]);
    expect(Number(shipping.total)).toBe(0);
  });
});
