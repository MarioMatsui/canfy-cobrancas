import { FulfillmentType, ProductPriceCurrency } from '@prisma/client';
import { HarnessOptions } from './charge-test-harness';

/**
 * Cenários legados (somente Nacional/Internacional/catálogo/consulta).
 * Os valores esperados foram capturados com o código anterior à modalidade
 * Canfy (commit a556882) e não podem mudar.
 */
export const legacyEnvironment: HarnessOptions = {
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
      sku: 'SKU-BRL',
      defaultPrice: '89.90',
      productType: 'OIL',
      supplierSubaccountId: 'nat-1',
      priceCurrency: ProductPriceCurrency.BRL,
    },
    {
      id: 'prod-usd',
      name: 'Catálogo USD',
      sku: 'SKU-USD',
      defaultPrice: '37.33',
      productType: 'CAPSULE',
      supplierSubaccountId: 'int-1',
      priceCurrency: ProductPriceCurrency.USD,
      fulfillmentType: FulfillmentType.INTERNATIONAL,
    },
  ],
  usdRate: '5.4321',
};

const manual = (name: string, supplier: string, unitPrice: number, quantity = 1) => ({
  productName: name,
  productType: 'OIL',
  supplierSubaccountId: supplier,
  unitPrice,
  quantity,
});

export const legacyScenarios: Record<string, Record<string, unknown>> = {
  nacionalSimples: {
    items: [manual('N1', 'nat-1', 100)],
    nationalShippingAmount: 20,
  },
  internacionalPadrao: {
    items: [manual('I1', 'int-1', 100)],
  },
  internacionalZerado: {
    items: [manual('I1', 'int-1', 100)],
    internationalShippingAmount: 0,
  },
  nacionalGratis: {
    items: [manual('N1', 'nat-1', 59.9, 2)],
    nationalShippingAmount: 0,
  },
  mistoComplexo: {
    items: [
      manual('N1', 'nat-1', 100.33, 2),
      manual('N2', 'nat-2', 49.99),
      manual('I1', 'int-1', 200),
      manual('I2', 'int-2', 133.37, 3),
    ],
    doctorSubaccountId: 'doctor-1',
    discountType: 'FIXED',
    discountValue: 10,
    nationalShippingAmount: 25.55,
    internationalShippingAmount: 150.01,
    splits: [
      { subaccountId: 'nat-2', calculationType: 'FIXED', value: 30 },
      { subaccountId: 'doctor-1', calculationType: 'FIXED', value: 7 },
      { subaccountId: 'int-2', calculationType: 'PERCENTAGE', value: 65.5 },
    ],
  },
  catalogoMisto: {
    items: [
      { productId: 'prod-brl', quantity: 3 },
      { productId: 'prod-usd', quantity: 2 },
    ],
    discountType: 'PERCENTAGE',
    discountValue: 5,
    nationalShippingAmount: 18.9,
    doctorSubaccountId: 'doctor-1',
  },
  consulta: {
    orderKind: 'CONSULTATION',
    items: [{ productName: 'Consulta médica', quantity: 1, unitPrice: 300 }],
    doctorSubaccountId: 'doctor-1',
  },
};
