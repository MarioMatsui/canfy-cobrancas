import { Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { baseChargeDto, createChargeHarness, financialSummary } from './charge-test-harness';
import { canfyItem, env, prng, randomCanfyPayload, supplierItem } from './canfy-fixtures';

// O módulo do painel fica fora do rootDir do backend: carregado via require
// (o ts-jest transpila o arquivo; o tsc do backend não o inclui no programa).
type PreviewFulfillment = 'NATIONAL' | 'INTERNATIONAL' | 'CANFY';
type PreviewModule = {
  computeChargePreview: (input: any) => any;
  parseShippingField: (raw: string) => unknown;
};
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { computeChargePreview, parseShippingField } = require('../../../../../frontend/src/lib/charge-preview') as PreviewModule;

/**
 * Paridade entre a pré-visualização do painel (frontend/src/lib/charge-preview.ts)
 * e o motor financeiro do backend (ChargesService.create), ao centavo.
 * O payload enviado ao backend é montado exatamente como a tela monta:
 * todos os destinatários exibidos seguem em `splits` com o valor da tela.
 */
const supplierModality: Record<string, PreviewFulfillment> = {
  'nat-1': 'NATIONAL',
  'nat-2': 'NATIONAL',
  'int-1': 'INTERNATIONAL',
  'int-2': 'INTERNATIONAL',
};

function previewFor(payload: any) {
  const drafts: Record<string, { mode: string; value: unknown }> = {};
  for (const split of payload.splits ?? []) {
    drafts[split.subaccountId] = { mode: split.calculationType, value: split.value };
  }
  return computeChargePreview({
    orderKind: payload.orderKind ?? 'PRODUCT',
    items: payload.items.map((item: any) => ({
      quantity: item.quantity,
      unitPrice: item.unitPrice,
      fulfillment: item.fulfillmentType === 'CANFY' ? 'CANFY' : (supplierModality[item.supplierSubaccountId] ?? null),
      supplierId: item.fulfillmentType === 'CANFY' ? null : (item.supplierSubaccountId ?? null),
    })),
    doctorId: payload.doctorSubaccountId ?? null,
    splitDrafts: drafts,
    percentages: { productSupplier: '70', productDoctor: '5', consultationDoctor: '85' },
    shipping: {
      national: payload.nationalShippingAmount,
      international: payload.internationalShippingAmount,
      canfy: payload.canfyShippingAmount,
      internationalDefault: '150.00',
    },
    discount: { type: payload.discountType ?? 'NONE', value: payload.discountValue ?? 0 },
  });
}

async function assertParity(payload: any) {
  const preview = previewFor(payload);
  // A tela envia todos os destinatários com o valor exibido.
  const panelPayload = {
    ...payload,
    splits: preview.splits.map((split: any) => ({
      subaccountId: split.id,
      calculationType: split.mode,
      value: split.rawValue,
    })),
  };
  const harness = createChargeHarness(env());
  const result = await harness.service.create({ ...baseChargeDto, ...panelPayload } as any, 'user-1');
  const summary = financialSummary(result, harness.persisted);
  const fixed = (value: number) => new Prisma.Decimal(value).toFixed(2);

  expect({
    subtotal: fixed(preview.subtotal),
    discount: fixed(preview.discountAmount),
    shipping: fixed(preview.shipping.total),
    total: fixed(preview.total),
    main: fixed(preview.mainValue),
    margin: fixed(preview.platformMarginBeforeDiscount),
    splits: preview.splits.map((split: any) => ({ subaccountId: split.id, basis: fixed(split.basis), value: fixed(split.calculatedValue) })),
  }).toEqual({
    subtotal: summary.subtotal,
    discount: summary.discount,
    shipping: summary.shipping,
    total: summary.total,
    main: summary.main,
    margin: summary.margin,
    splits: summary.splits.map((split: any) => ({ subaccountId: split.subaccountId, basis: split.basis, value: split.value })),
  });
  const canfyRow = summary.shipments.find((row: any) => row.type === 'CANFY');
  expect(fixed(preview.shipping.mainAccount)).toBe(canfyRow?.amount ?? '0.00');
  return preview;
}

beforeAll(() => {
  jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
});

describe('Paridade painel × backend — modalidade Canfy', () => {
  const D = { doctorSubaccountId: 'doctor-1' };
  const E = {
    items: [supplierItem('nat-1', 100), supplierItem('int-1', 100), canfyItem(100)],
    nationalShippingAmount: 20,
    internationalShippingAmount: 150,
    canfyShippingAmount: 30,
    ...D,
  };
  it.each([
    ['A', { items: [canfyItem(100)] }, { total: 100, mainValue: 100 }],
    ['B', { items: [canfyItem(100)], canfyShippingAmount: 30 }, { total: 130, mainValue: 130 }],
    ['C', { items: [canfyItem(100)], canfyShippingAmount: 30, ...D }, { total: 130, mainValue: 125 }],
    [
      'D',
      { items: [supplierItem('nat-1', 100), canfyItem(100)], nationalShippingAmount: 20, canfyShippingAmount: 30 },
      { total: 250, mainValue: 160 },
    ],
    ['E', E, { total: 500, mainValue: 175 }],
    ['F', { ...E, discountType: 'FIXED', discountValue: 20 }, { total: 480, mainValue: 155 }],
  ])('cenário %s', async (_name, payload, expected) => {
    const preview = await assertParity(payload);
    expect(preview).toMatchObject(expected);
  });

  it('frete internacional explicitamente zero não volta para o padrão no painel', async () => {
    const preview = await assertParity({ items: [supplierItem('int-1', 100)], internationalShippingAmount: 0 });
    expect(preview.shipping.international).toBe(0);
    expect(previewFor({ items: [supplierItem('int-1', 100)] }).shipping.international).toBe(150);
  });

  it('cobranças legadas Nacional/Internacional seguem idênticas', async () => {
    await assertParity({
      items: [supplierItem('nat-1', 33.33), supplierItem('nat-2', 66.67), supplierItem('int-1', 10), supplierItem('int-2', 20)],
      nationalShippingAmount: 0.1,
      internationalShippingAmount: 100,
      ...D,
      discountType: 'PERCENTAGE',
      discountValue: 3.5,
    });
  });

  it('consulta médica segue idêntica', async () => {
    await assertParity({
      orderKind: 'CONSULTATION',
      items: [{ productName: 'Consulta', unitPrice: 300, quantity: 1 }],
      ...D,
    });
  });

  it('amostra aleatória (seed fixa, 500 cobranças) fecha ao centavo', async () => {
    const rand = prng(42);
    let checked = 0;
    for (let run = 0; run < 500; run += 1) {
      const payload = randomCanfyPayload(rand);
      const preview = previewFor(payload);
      if (preview.commercialDistributed > preview.subtotal) continue;
      if (rand() < 0.3 && preview.platformMarginBeforeDiscount > 0) {
        payload.discountType = 'FIXED';
        payload.discountValue = Math.max(0.01, Math.floor(preview.platformMarginBeforeDiscount * rand() * 100) / 100);
      }
      if (previewFor(payload).total <= 0) continue;
      await assertParity(payload);
      checked += 1;
    }
    expect(checked).toBeGreaterThan(400);
  });
});

describe('Interpretação dos campos de frete do painel', () => {
  it.each([
    ['', { kind: 'absent' }],
    ['   ', { kind: 'absent' }],
    ['0', { kind: 'value', value: '0' }],
    ['0,00', { kind: 'value', value: '0.00' }],
    ['12.5', { kind: 'value', value: '12.5' }],
    ['-1', { kind: 'invalid' }],
    ['1.005', { kind: 'invalid' }],
    ['abc', { kind: 'invalid' }],
    ['1e3', { kind: 'invalid' }],
  ])('%p', (raw, expected) => {
    expect(parseShippingField(raw)).toEqual(expected);
  });
});
