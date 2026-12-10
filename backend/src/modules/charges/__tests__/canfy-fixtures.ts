import { FulfillmentType, ProductPriceCurrency } from '@prisma/client';
import { HarnessOptions } from './charge-test-harness';

/**
 * Ambiente e geradores determinísticos dos testes da modalidade Canfy,
 * compartilhados entre o spec do motor e o spec de paridade do painel.
 * Percentuais padrão do harness: fornecedor 70%, médico 5%.
 */
export const env = (overrides: Partial<HarnessOptions> = {}): HarnessOptions => ({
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

export const canfyItem = (unitPrice: number, quantity = 1, extra: Record<string, unknown> = {}) => ({
  productName: 'Produto Canfy',
  productType: 'OIL',
  fulfillmentType: 'CANFY',
  unitPrice,
  quantity,
  ...extra,
});
export const supplierItem = (supplier: string, unitPrice: number, quantity = 1) => ({
  productName: 'Produto ' + supplier,
  productType: 'OIL',
  supplierSubaccountId: supplier,
  unitPrice,
  quantity,
});

/** PRNG determinístico (mulberry32): reprodutível sem dependência externa. */
export function prng(seed: number) {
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
