import { PaymentStatus, Prisma } from '@prisma/client';
import {
  cancelUnpaidInstallmentGroup,
  reconcileInstallmentGroup,
} from '../installment-reconciliation';

const money = (value: string) => new Prisma.Decimal(value);
const four = [
  { id: 'pay-1', installmentNumber: 1, value: 329.41, status: 'CONFIRMED' },
  { id: 'pay-2', installmentNumber: 2, value: 329.41, status: 'PENDING' },
  { id: 'pay-3', installmentNumber: 3, value: 329.41, status: 'PENDING' },
  { id: 'pay-4', installmentNumber: 4, value: 329.42, status: 'PENDING' },
];

function setup() {
  const tx = {
    charge: { update: jest.fn().mockResolvedValue({}) },
  };
  const prisma: any = {
    payment: {
      findUnique: jest.fn().mockResolvedValue({
        id: 'payment-1', chargeId: 'charge-1',
        providerPaymentId: 'pay-1', providerInstallmentId: 'inst-4', installments: 4,
        amount: money('1317.65'), status: PaymentStatus.PENDING, paidAt: null,
        charge: {
          orderStatus: 'PENDING_PAYMENT',
          splits: [
            {
              subaccountId: 'supplier-1',
              recipientType: 'SUPPLIER',
              calculatedValue: money('1187.37'),
              fixedValue: null, percentage: null,
              subaccount: { walletId: 'wallet_supplier' },
            },
          ],
        },
      }),
    },
    $transaction: jest.fn(async (fn: (transaction: typeof tx) => Promise<void>) => fn(tx)),
  };
  const asaas: any = {
    get: jest.fn().mockResolvedValue({ data: four }),
    delete: jest.fn().mockResolvedValue(undefined),
  };
  return { tx, prisma, asaas };
}

describe('Conciliação de parcelas da Asaas', () => {
  // Cenários que gravam no banco (confirmação parcial/total, split agregado)
  // rodam contra PostgreSQL real em test-integration/payment-flows.int-spec.ts.

  it('falha sem alterar o pedido quando o grupo retornado está incompleto', async () => {
    const { tx, prisma, asaas } = setup();
    asaas.get.mockResolvedValue({ data: four.slice(0, 3) });
    await expect(reconcileInstallmentGroup(prisma, asaas, 'payment-1'))
      .rejects.toThrow('ASAAS_INSTALLMENT_MEMBERS_INCOMPLETE');
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(tx.charge.update).not.toHaveBeenCalled();
  });

  it('não permite apagar apenas uma parcela de grupo com qualquer parcela paga', async () => {
    const { asaas } = setup();
    await expect(cancelUnpaidInstallmentGroup(asaas, 'inst-4', 4))
      .rejects.toThrow('INSTALLMENT_ALREADY_PAID');
    expect(asaas.delete).not.toHaveBeenCalled();
  });

  it('cancela o grupo inteiro quando todas as parcelas estão pendentes', async () => {
    const { asaas } = setup();
    asaas.get.mockResolvedValue({
      data: four.map((member) => ({ ...member, status: 'PENDING' })),
    });
    await cancelUnpaidInstallmentGroup(asaas, 'inst-4', 4);
    expect(asaas.delete).toHaveBeenCalledWith('/installments/inst-4/payments');
    expect(asaas.delete).toHaveBeenCalledTimes(1);
  });
});
