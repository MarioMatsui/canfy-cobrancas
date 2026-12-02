import { Logger } from '@nestjs/common';
import { PaymentStatus } from '@prisma/client';
import { AsaasService } from '../../asaas/asaas.service';
import { PrismaService } from '../../common/prisma/prisma.service';
import {
  StateContext,
  applyPaymentState,
  lockCharge,
  recordStateEvent,
  writeSplitResults,
} from '../payments-domain/payment-state.writer';
import {
  clearSplitRestriction,
  recordSplitRestriction,
} from '../payments-domain/split-restrictions';

const logger = new Logger('InstallmentReconciliation');

export type AsaasInstallmentMember = {
  id: string;
  installment?: string | null;
  installmentNumber?: number | null;
  status?: string;
  value?: number;
  netValue?: number;
  split?: Array<{
    id?: string;
    walletId?: string;
    totalValue?: number;
    status?: string;
    cancellationReason?: string | null;
    refusalReason?: string | null;
  }>;
};

type MemberList = { data?: AsaasInstallmentMember[]; hasMore?: boolean };

const paidStatuses = new Set(['CONFIRMED', 'RECEIVED']);

export function memberPaid(status?: string): boolean {
  return paidStatuses.has(status ?? '');
}

/**
 * A cobrança parcelada gera N IDs de payment no Asaas. Nunca concluir
 * a venda após receber confirmação de somente uma dessas parcelas.
 * Também não é seguro marcar splits como liquidados antes do provedor.
 */
export async function getInstallmentMembers(
  asaas: AsaasService,
  installmentId: string,
  expectedCount: number,
): Promise<AsaasInstallmentMember[]> {
  let response = await asaas.get<MemberList>(
    '/installments/' + encodeURIComponent(installmentId) + '/payments',
  );
  // Some Asaas list endpoints paginate. The general payments endpoint
  // explicitly supports limit=100 + the installment filter. Never infer
  // group completeness from only the first page.
  if (response.hasMore || (response.data ?? []).length !== expectedCount) {
    response = await asaas.get<MemberList>(
      '/payments?installment=' + encodeURIComponent(installmentId) + '&limit=100&offset=0',
    );
  }
  const members = response.data ?? [];
  if (
    response.hasMore ||
    members.length !== expectedCount ||
    members.some((item) => !item.id || !item.status || !Number.isFinite(item.value)) ||
    new Set(members.map((item) => item.id)).size !== expectedCount ||
    members.some((member) => member.installment != null &&
      member.installment !== installmentId) ||
    members.some((member) =>
      member.installmentNumber != null &&
      (!Number.isInteger(member.installmentNumber) ||
        member.installmentNumber < 1 || member.installmentNumber > expectedCount)
    )
  ) {
    throw new Error('ASAAS_INSTALLMENT_MEMBERS_INCOMPLETE');
  }
  return members;
}

function localStatus(status?: string): PaymentStatus {
  if (status === 'CONFIRMED') return PaymentStatus.CONFIRMED;
  if (status === 'RECEIVED') return PaymentStatus.RECEIVED;
  if (status === 'OVERDUE') return PaymentStatus.OVERDUE;
  if (status === 'REFUNDED') return PaymentStatus.REFUNDED;
  if (status === 'DELETED' || status === 'CANCELLED') return PaymentStatus.CANCELLED;
  return PaymentStatus.PENDING;
}

/**
 * Shared by webhook, periodic sync and reconciliation. Idempotent for
 * repeated notifications. All state changes go through the shared
 * transition rules (payments-domain) under the order lock.
 */
export async function reconcileInstallmentGroup(
  prisma: PrismaService,
  asaas: AsaasService,
  localPaymentId: string,
  ctx: StateContext = { source: 'SYNC' },
): Promise<'PAID' | 'PENDING' | 'REFUNDED'> {
  const payment = await prisma.payment.findUnique({
    where: { id: localPaymentId },
    include: { charge: { include: { splits: { include: { subaccount: true } } } } },
  });
  if (!payment?.providerInstallmentId || payment.installments < 2) {
    throw new Error('INSTALLMENT_GROUP_NOT_FOUND');
  }
  const members = await getInstallmentMembers(
    asaas, payment.providerInstallmentId, payment.installments,
  );
  if (!payment.providerPaymentId ||
      !members.some((member) => member.id === payment.providerPaymentId)) {
    throw new Error('ASAAS_INSTALLMENT_FIRST_PAYMENT_MISMATCH');
  }
  // Fail closed if the provider sent an incomplete or economically different group.
  const cents = (value: number) => Math.round(value * 100);
  if (members.reduce((sum, item) => sum + cents(item.value!), 0) !== cents(Number(payment.amount))) {
    throw new Error('ASAAS_INSTALLMENT_TOTAL_MISMATCH');
  }

  const allPaid = members.every((member) => memberPaid(member.status));
  const allRefunded = members.every((member) => member.status === 'REFUNDED');
  const anyOverdue = members.some((member) => member.status === 'OVERDUE');

  await prisma.$transaction(async (tx) => {
    await lockCharge(tx, payment.chargeId);

    // PaymentInstallment holds each remote ID, allowing auditing any parcel individually.
    for (const [index, member] of members.entries()) {
      const installmentNumber = member.installmentNumber ?? index + 1;
      const status = localStatus(member.status);
      const existing = await tx.paymentInstallment.findUnique({
        where: { providerPaymentId: member.id },
        select: { id: true, status: true },
      });
      const row = await tx.paymentInstallment.upsert({
        where: { providerPaymentId: member.id },
        create: {
          paymentId: payment.id,
          providerPaymentId: member.id,
          installmentNumber,
          amount: member.value!,
          status,
        },
        update: { status, amount: member.value! },
      });
      if (existing?.status !== status) {
        await recordStateEvent(tx, {
          entity: 'INSTALLMENT',
          entityId: row.id,
          paymentId: payment.id,
          chargeId: payment.chargeId,
          fromStatus: existing?.status ?? null,
          toStatus: status,
          ...ctx,
        });
      }
    }

    const current = await tx.payment.findUniqueOrThrow({
      where: { id: payment.id },
      select: { status: true },
    });

    if (allPaid) {
      const netValues = members.map((member) => member.netValue);
      const netValue = netValues.every((value) => typeof value === 'number')
        ? Math.round(netValues.reduce<number>((sum, value) => sum + (value ?? 0), 0) * 100) / 100
        : undefined;
      await applyPaymentState(tx, {
        paymentId: payment.id,
        target: members.every((member) => member.status === 'RECEIVED')
          ? PaymentStatus.RECEIVED : PaymentStatus.CONFIRMED,
        mode: 'SNAPSHOT',
        netValue,
        ...ctx,
      });
      // Uma subconta pode receber mais de um ChargeSplit (vários produtos):
      // o writer consolida por destinatário. COMPLETED só quando o split de
      // todas as parcelas estiver liquidado (DONE).
      const splitOutcome = await writeSplitResults(tx, {
        chargeId: payment.chargeId,
        paymentId: payment.id,
        chargeSplits: payment.charge.splits,
        providerSplits: members.flatMap((member) => member.split ?? []),
        expectedRowsPerRecipient: members.length,
        mode: 'SNAPSHOT',
        ...ctx,
      });
      await clearSplitRestriction(tx, splitOutcome.completedWalletIds);
      if (splitOutcome.unableWalletIds.length > 0) {
        await recordSplitRestriction(tx, splitOutcome.unableWalletIds, 'WALLET_UNABLE_TO_RECEIVE');
      }
    } else if (allRefunded) {
      await applyPaymentState(tx, {
        paymentId: payment.id, target: PaymentStatus.REFUNDED, mode: 'SNAPSHOT', ...ctx,
      });
    } else if (current.status === PaymentStatus.CONFIRMED || current.status === PaymentStatus.RECEIVED) {
      // Grupo já liquidado localmente e agora parcialmente estornado/contestado
      // no Asaas: não reabre a venda automaticamente.
      logger.warn('Parcelamento pago com parcela fora do estado pago no Asaas; revisão manual.');
    } else {
      // Partial confirmation is not sufficient to release the sale.
      await applyPaymentState(tx, {
        paymentId: payment.id,
        target: anyOverdue ? PaymentStatus.OVERDUE : PaymentStatus.PENDING,
        mode: 'SNAPSHOT',
        ...ctx,
      });
    }
  });
  return allPaid ? 'PAID' : allRefunded ? 'REFUNDED' : 'PENDING';
}

/**
 * Never delete only the first installment; that leaves other invoices payable.
 * Use the installment-level deletion API after checking all members.
 */
export async function cancelUnpaidInstallmentGroup(
  asaas: AsaasService,
  groupId: string,
  expectedCount: number,
): Promise<void> {
  const members = await getInstallmentMembers(asaas, groupId, expectedCount);
  if (members.some((member) => memberPaid(member.status))) {
    throw new Error('INSTALLMENT_ALREADY_PAID');
  }
  await asaas.delete<void>(
    '/installments/' + encodeURIComponent(groupId) + '/payments',
  );
}
