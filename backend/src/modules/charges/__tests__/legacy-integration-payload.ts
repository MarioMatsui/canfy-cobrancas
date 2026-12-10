/**
 * Payload típico enviado hoje pelo MsgDesk (CreateChargeDrawer): item de
 * catálogo, item avulso com fornecedor, frete nacional explícito, médico e
 * override de repasse. Usado para provar que o hash idempotente não muda.
 */
export const legacyIntegrationPayload = {
  orderKind: 'PRODUCT',
  customerName: 'Paciente Integração',
  customerCpfCnpj: '12345678909',
  customerPhone: '11999999999',
  customerEmail: 'paciente@example.test',
  items: [
    { productId: '6f1c2c58-0d55-4c11-9d0f-0a1b2c3d4e5f', quantity: 2 },
    {
      productName: 'Óleo avulso',
      productType: 'OIL',
      supplierSubaccountId: '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d',
      quantity: 1,
      unitPrice: 250.5,
    },
  ],
  doctorSubaccountId: '1b2c3d4e-5f60-4718-9a0b-c1d2e3f4a5b6',
  nationalShippingAmount: 0,
  discountType: 'FIXED',
  discountValue: 10,
  splits: [
    {
      subaccountId: '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d',
      calculationType: 'PERCENTAGE',
      value: 70,
    },
  ],
  notes: 'Pedido via MsgDesk',
};
