import { FulfillmentType, Prisma, ProductPriceCurrency } from '@prisma/client';
import { AsaasService } from '../../../asaas/asaas.service';
import { PrismaService } from '../../../common/prisma/prisma.service';
import { ExchangeRateService } from '../../../common/exchange-rate/exchange-rate.service';
import { ChargesService } from '../charges.service';

/**
 * Harness de teste do ChargesService.create com Prisma em memória.
 * Reproduz somente as chamadas que create() faz; captura tudo o que seria
 * persistido para que os testes verifiquem valores exatos ao centavo.
 */
export type HarnessSupplier = {
  id: string;
  name?: string;
  type?: string;
  active?: boolean;
  deletedAt?: Date | null;
  walletId?: string | null;
  fulfillmentType: FulfillmentType | null;
};

export type HarnessProduct = {
  id: string;
  name: string;
  sku?: string | null;
  defaultPrice: string;
  productType: string | null;
  supplierSubaccountId: string | null;
  priceCurrency?: ProductPriceCurrency;
  fulfillmentType?: FulfillmentType;
};

export type HarnessOptions = {
  settings?: Record<string, string>;
  suppliers?: HarnessSupplier[];
  doctors?: Array<{ id: string; name?: string; walletId?: string | null }>;
  products?: HarnessProduct[];
  usdRate?: string;
  /** Força falha dentro da transação depois de gravar os itens. */
  failAfterItems?: boolean;
};

export type Persisted = {
  charge: any;
  items: any[];
  shipments: any[];
  splits: any[];
};

export function createChargeHarness(options: HarnessOptions = {}) {
  const settings = {
    product_supplier_percentage: '70',
    product_doctor_percentage: '5',
    consultation_doctor_percentage: '85',
    international_shipping_default: '150.00',
    charge_link_expiration_days: '7',
    checkout_base_url: 'https://pagar.example.test',
    ...(options.settings ?? {}),
  };
  const suppliers = (options.suppliers ?? []).map((supplier) => ({
    name: 'Fornecedor ' + supplier.id,
    type: 'SUPPLIER',
    active: true,
    deletedAt: null,
    walletId: 'wallet-' + supplier.id,
    ...supplier,
  }));
  const doctors = (options.doctors ?? []).map((doctor) => ({
    name: 'Médico ' + doctor.id,
    walletId: 'wallet-' + doctor.id,
    ...doctor,
  }));
  const products = (options.products ?? []).map((product) => ({
    sku: null,
    priceCurrency: ProductPriceCurrency.BRL,
    fulfillmentType: FulfillmentType.NATIONAL,
    ...product,
    defaultPrice: new Prisma.Decimal(product.defaultPrice),
    active: true,
  }));

  const persisted: Persisted = { charge: null, items: [], shipments: [], splits: [] };
  const calls = { supplierLookups: [] as string[][] };

  const findDoctor = async ({ where }: any) => {
    const doctor = doctors.find((entry) => entry.id === where.id);
    return doctor ? { id: doctor.id, name: doctor.name, walletId: doctor.walletId } : null;
  };

  const tx = {
    subaccount: { findFirst: jest.fn(findDoctor) },
    customer: {
      findFirst: jest.fn(async () => null),
      create: jest.fn(async ({ data }: any) => ({ id: 'customer-1', asaasCustomerId: null, ...data })),
      update: jest.fn(),
    },
    charge: {
      create: jest.fn(async ({ data }: any) => {
        persisted.charge = data;
        return data;
      }),
      findUnique: jest.fn(async () => ({
        ...persisted.charge,
        items: persisted.items,
        shipments: persisted.shipments,
        splits: persisted.splits,
        payments: [],
      })),
    },
    chargeItem: {
      createMany: jest.fn(async ({ data }: any) => {
        persisted.items = data;
        if (options.failAfterItems) throw new Error('falha simulada');
        return { count: data.length };
      }),
    },
    shipment: {
      createMany: jest.fn(async ({ data }: any) => {
        persisted.shipments = data;
        return { count: data.length };
      }),
    },
    chargeSplit: {
      createMany: jest.fn(async ({ data }: any) => {
        persisted.splits = data;
        return { count: data.length };
      }),
    },
  };

  const prisma = {
    setting: {
      findMany: jest.fn(async ({ where }: any) =>
        Object.entries(settings)
          .filter(([key]) => !where?.key?.in || where.key.in.includes(key))
          .map(([key, value]) => ({ key, value })),
      ),
      findUnique: jest.fn(async ({ where }: any) =>
        settings[where.key as keyof typeof settings] !== undefined
          ? { key: where.key, value: settings[where.key as keyof typeof settings] }
          : null,
      ),
    },
    product: {
      findMany: jest.fn(async ({ where }: any) =>
        products.filter((product) => where.id.in.includes(product.id)),
      ),
    },
    subaccount: {
      findMany: jest.fn(async ({ where }: any) => {
        calls.supplierLookups.push([...where.id.in]);
        return suppliers.filter((supplier) => where.id.in.includes(supplier.id));
      }),
      findFirst: jest.fn(findDoctor),
    },
    $transaction: jest.fn(async (callback: (client: typeof tx) => unknown) => callback(tx)),
  };

  const exchangeRates = {
    getUsdBrlQuote: jest.fn(async () => ({
      pair: 'USD-BRL',
      rate: new Prisma.Decimal(options.usdRate ?? '5.30'),
      quotedAt: new Date('2026-12-01T12:00:00Z'),
      source: 'TEST',
    })),
  };

  const service = new ChargesService(
    prisma as unknown as PrismaService,
    {} as AsaasService,
    exchangeRates as unknown as ExchangeRateService,
  );

  return { service, prisma, tx, persisted, calls, exchangeRates };
}

export const baseChargeDto = {
  orderKind: 'PRODUCT',
  customerName: 'Cliente Teste',
  customerCpfCnpj: '12345678909',
} as const;

/** Resumo financeiro em strings (2 casas) para asserções exatas. */
export function financialSummary(result: any, persisted: Persisted) {
  const money = (value: unknown) => new Prisma.Decimal(value as any).toFixed(2);
  return {
    subtotal: money(persisted.charge.subtotal),
    discount: money(persisted.charge.discountAmount),
    shipping: money(persisted.charge.shippingAmount),
    total: money(persisted.charge.totalAmount),
    main: money(result.mainAccountValue),
    margin: money(result.platformMarginBeforeDiscount),
    shipments: persisted.shipments.map((row) => ({
      type: row.type,
      amount: money(row.shippingAmount),
      source: row.quoteSource,
    })),
    splits: persisted.splits.map((row) => ({
      subaccountId: row.subaccountId,
      recipientType: row.recipientType,
      calculationType: row.calculationType,
      basis: money(row.basisAmount),
      value: money(row.calculatedValue),
    })),
    items: persisted.items.map((row) => ({
      name: row.productName,
      supplier: row.supplierSubaccountId,
      fulfillment: row.fulfillmentType,
      lineTotal: money(row.lineTotal),
      currency: row.sourceCurrency,
    })),
  };
}
