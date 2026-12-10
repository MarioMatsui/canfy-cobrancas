// Teste do validador do contrato público para a modalidade CANFY.
// Executar: node --test --experimental-strip-types scripts/public-api.canfy.test.mjs
import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { loadPublicCharge } from '../src/lib/public-api.ts';

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});

function charge(overrides = {}) {
  return {
    publicToken: 'tok',
    orderStatus: 'READY',
    orderKind: 'PRODUCT',
    customerName: 'Cliente Teste',
    items: [
      { name: 'Nacional', quantity: 1, unitPrice: 100, lineTotal: 100, fulfillmentType: 'NATIONAL' },
      { name: 'Canfy', quantity: 1, unitPrice: 100, lineTotal: 100, fulfillmentType: 'CANFY' },
    ],
    subtotal: 200,
    discountAmount: 0,
    shippingAmount: 50,
    totalAmount: 250,
    maxInstallments: 6,
    shipments: [
      { type: 'NATIONAL', shippingAmount: 20, estimatedDaysMin: 3, estimatedDaysMax: 5 },
      { type: 'CANFY', shippingAmount: 30 },
    ],
    ...overrides,
  };
}

function respondWith(body) {
  globalThis.fetch = async () => new Response(JSON.stringify(body), { status: 200 });
}

test('aceita item e envio CANFY', async () => {
  respondWith(charge());
  const result = await loadPublicCharge('tok');
  assert.equal(result.kind, 'success');
  assert.deepEqual(result.data.items.map((item) => item.fulfillmentType), ['NATIONAL', 'CANFY']);
  assert.deepEqual(result.data.shipments.map((shipment) => shipment.type), ['NATIONAL', 'CANFY']);
});

test('continua aceitando cobranças legadas Nacional/Internacional', async () => {
  respondWith(
    charge({
      items: [{ name: 'Internacional', quantity: 1, unitPrice: 100, lineTotal: 100, fulfillmentType: 'INTERNATIONAL' }],
      shipments: [{ type: 'INTERNATIONAL', shippingAmount: 150 }],
    }),
  );
  assert.equal((await loadPublicCharge('tok')).kind, 'success');
});

test('continua rejeitando modalidades desconhecidas', async () => {
  respondWith(charge({ items: [{ name: 'X', quantity: 1, unitPrice: 1, lineTotal: 1, fulfillmentType: 'OWN' }] }));
  assert.equal((await loadPublicCharge('tok')).kind, 'unexpected_response');
  respondWith(charge({ shipments: [{ type: 'canfy', shippingAmount: 1 }] }));
  assert.equal((await loadPublicCharge('tok')).kind, 'unexpected_response');
});
