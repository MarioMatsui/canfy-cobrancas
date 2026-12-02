import { Logger } from '@nestjs/common';
import { PaymentStatus, Prisma } from '@prisma/client';
import { AsaasApiException, AsaasService } from '../../asaas/asaas.service';
import { PrismaService } from '../../common/prisma/prisma.service';
import {
  cancelUnpaidInstallmentGroup,
  getInstallmentMembers,
  memberPaid,
  reconcileInstallmentGroup,
} from '../public-checkout/installment-reconciliation';
import {
  PAID_PAYMENT_STATUSES,
  TransitionMode,
  classifyProviderPaymentStatus,
} from './payment-transitions';
import {
  StateContext,
  applyPaymentState,
  writeSplitResults,
} from './payment-state.writer';
import { ProviderSplitRow } from './split-status';
import { clearSplitRestriction, recordSplitRestriction } from './split-restrictions';

const logger = new Logger('ProviderSync');

export type AsaasPaymentDetail = {
  id?: string;
  status?: string;
  netValue?: number;
  paymentLink?: string | null;
  deleted?: boolean;
  split?: ProviderSplitRow[];
};

export const PAYMENT_WITH_SPLITS_INCLUDE = {
  charge: {
    include: {
      splits: {
        include: { subaccount: true },
        orderBy: { createdAt: 'asc' as const },
      },
    },
  },
} satisfies Prisma.PaymentInclude;

export type PaymentWithSplits = Prisma.PaymentGetPayload<{
  include: typeof PAYMENT_WITH_SPLITS_INCLUDE;
}>;

export type RefreshOutcome = {
  status: PaymentStatus;
  remoteStatus: string | null;
  /** Há repasse do pagamento ainda sem liquidação comprovada. */
  pendingSplits: boolean;
};

function isNotFound(error: unknown): boolean {
  return error instanceof AsaasApiException && error.providerStatus === 404;
}

/**
 * Lê o estado atual de um Payment no Asaas (ou usa o objeto já recebido no
 * webhook) e aplica as regras comuns de transição. Usado por webhooks, sync e
 * conciliação.
 */
export async function refreshPaymentFromProvider(
  prisma: PrismaService,
  asaas: AsaasService,
  paymentId: string,
  ctx: StateContext,
  options: {
    /** Objeto de cobrança já disponível (payload do webhook). */
    remote?: AsaasPaymentDetail;
    mode?: TransitionMode;
    /** Cancela no Asaas um método aberto de pedido já pago por outro. */
    cancelIfSuperseded?: boolean;
  } = {},
): Promise<RefreshOutcome> {
  const payment = await prisma.payment.findUniqueOrThrow({
    where: { id: paymentId },
    include: PAYMENT_WITH_SPLITS_INCLUDE,
  });

  if (payment.providerInstallmentId && payment.installments >= 2) {
    return refreshInstallmentGroup(prisma, asaas, payment, ctx, options.cancelIfSuperseded ?? false);
  }
  if (!payment.providerPaymentId) {
    return { status: payment.status, remoteStatus: null, pendingSplits: false };
  }

  let remote = options.remote;
  let mode: TransitionMode = options.mode ?? (remote ? 'EVENT' : 'SNAPSHOT');
  if (!remote) {
    try {
      remote = await asaas.get<AsaasPaymentDetail>(
        '/payments/' + encodeURIComponent(payment.providerPaymentId),
      );
      mode = 'SNAPSHOT';
    } catch (error) {
      if (!isNotFound(error)) throw error;
      await prisma.$transaction((tx) =>
        applyPaymentState(tx, {
          paymentId: payment.id,
          target: PaymentStatus.CANCELLED,
          mode: 'SNAPSHOT',
          failureReason: 'PROVIDER_PAYMENT_NOT_FOUND',
          ...ctx,
        }),
      );
      const current = await prisma.payment.findUniqueOrThrow({
        where: { id: payment.id },
        select: { status: true },
      });
      return { status: current.status, remoteStatus: 'NOT_FOUND', pendingSplits: false };
    }
  }

  const classification = classifyProviderPaymentStatus(remote.status);
  if (remote.deleted === true && classification.category !== 'PAID') {
    classification.target = PaymentStatus.CANCELLED;
  }
  if (classification.category === 'MANUAL_REVIEW' && !remote.deleted) {
    logger.warn(
      `Status ${remote.status ?? 'desconhecido'} exige revisão manual; estado local preservado payment=${payment.id}`,
    );
  }

  let pendingSplits = false;
  const result = await prisma.$transaction(async (tx) => {
    const applied = classification.target
      ? await applyPaymentState(tx, {
          paymentId: payment.id,
          target: classification.target,
          mode,
          netValue: typeof remote!.netValue === 'number' ? remote!.netValue : null,
          ...ctx,
        })
      : undefined;
    const status = applied?.to ?? payment.status;
    if (PAID_PAYMENT_STATUSES.has(status) || status === PaymentStatus.REFUNDED) {
      const outcome = await writeSplitResults(tx, {
        chargeId: payment.chargeId,
        paymentId: payment.id,
        chargeSplits: payment.charge.splits,
        providerSplits: Array.isArray(remote!.split) ? remote!.split : undefined,
        expectedRowsPerRecipient: 1,
        mode,
        onlyExisting: status === PaymentStatus.REFUNDED,
        ...ctx,
      });
      await clearSplitRestriction(tx, outcome.completedWalletIds);
      if (outcome.unableWalletIds.length > 0) {
        await recordSplitRestriction(tx, outcome.unableWalletIds, 'WALLET_UNABLE_TO_RECEIVE');
      }
      pendingSplits =
        PAID_PAYMENT_STATUSES.has(status) &&
        (await tx.splitResult.count({ where: { paymentId: payment.id, status: 'PENDING' } })) > 0;
    }
    const charge = await tx.charge.findUniqueOrThrow({
      where: { id: payment.chargeId },
      select: { orderStatus: true },
    });
    return { status, orderStatus: charge.orderStatus };
  });

  if (PAID_PAYMENT_STATUSES.has(result.status)) {
    const otherPaid = await prisma.payment.count({
      where: {
        chargeId: payment.chargeId,
        id: { not: payment.id },
        status: { in: [PaymentStatus.CONFIRMED, PaymentStatus.RECEIVED] },
      },
    });
    if (otherPaid > 0) {
      logger.error(
        `Mais de um método da Charge ${payment.chargeId} foi pago antes da conciliação.`,
      );
    } else {
      await settleAlternativePayments(prisma, asaas, payment.chargeId, payment.id, ctx);
    }
  } else if (
    options.cancelIfSuperseded &&
    result.orderStatus === 'PAID' &&
    (result.status === PaymentStatus.PENDING || result.status === PaymentStatus.OVERDUE)
  ) {
    await cancelProviderPaymentBestEffort(prisma, asaas, payment, ctx);
  }

  const final = await prisma.payment.findUniqueOrThrow({
    where: { id: payment.id },
    select: { status: true },
  });
  return { status: final.status, remoteStatus: remote.status ?? null, pendingSplits };
}

async function refreshInstallmentGroup(
  prisma: PrismaService,
  asaas: AsaasService,
  payment: PaymentWithSplits,
  ctx: StateContext,
  cancelIfSuperseded: boolean,
): Promise<RefreshOutcome> {
  if (cancelIfSuperseded && payment.charge.orderStatus === 'PAID' &&
      !PAID_PAYMENT_STATUSES.has(payment.status)) {
    const otherPaid = await prisma.payment.count({
      where: {
        chargeId: payment.chargeId,
        id: { not: payment.id },
        status: { in: [PaymentStatus.CONFIRMED, PaymentStatus.RECEIVED] },
      },
    });
    if (otherPaid > 0) {
      // Another method paid this order. Do not leave a second card
      // installment group open or overwrite the winning payment.
      await cancelUnpaidInstallmentGroup(asaas, payment.providerInstallmentId!, payment.installments);
      await prisma.$transaction((tx) =>
        applyPaymentState(tx, {
          paymentId: payment.id, target: PaymentStatus.CANCELLED, mode: 'SNAPSHOT', ...ctx,
        }),
      );
      return { status: PaymentStatus.CANCELLED, remoteStatus: null, pendingSplits: false };
    }
  }
  const result = await reconcileInstallmentGroup(prisma, asaas, payment.id, ctx);
  if (result === 'PAID') {
    await settleAlternativePayments(prisma, asaas, payment.chargeId, payment.id, ctx);
  }
  const final = await prisma.payment.findUniqueOrThrow({
    where: { id: payment.id },
    select: { status: true },
  });
  const pendingSplits =
    PAID_PAYMENT_STATUSES.has(final.status) &&
    (await prisma.splitResult.count({ where: { paymentId: payment.id, status: 'PENDING' } })) > 0;
  return { status: final.status, remoteStatus: result, pendingSplits };
}

/**
 * Depois que um método é pago, os demais métodos abertos do mesmo pedido são
 * conferidos no Asaas e cancelados quando ainda não foram pagos. Pagamentos
 * duplicados nunca são cancelados nem estornados automaticamente.
 */
export async function settleAlternativePayments(
  prisma: PrismaService,
  asaas: AsaasService,
  chargeId: string,
  winnerPaymentId: string,
  ctx: StateContext,
): Promise<void> {
  const alternatives = await prisma.payment.findMany({
    where: {
      chargeId,
      id: { not: winnerPaymentId },
      status: { in: [PaymentStatus.PENDING, PaymentStatus.OVERDUE] },
    },
    include: PAYMENT_WITH_SPLITS_INCLUDE,
  });

  for (const alternative of alternatives) {
    try {
      if (!alternative.providerPaymentId) {
        await prisma.$transaction((tx) =>
          applyPaymentState(tx, {
            paymentId: alternative.id, target: PaymentStatus.CANCELLED, mode: 'SNAPSHOT', ...ctx,
          }),
        );
        continue;
      }

      if (alternative.providerInstallmentId) {
        const members = await getInstallmentMembers(
          asaas, alternative.providerInstallmentId, alternative.installments,
        );
        if (members.some((member) => memberPaid(member.status))) {
          logger.error(
            'Parcelamento alternativo parcialmente/totalmente confirmado. Não cancelar nem marcar venda duplicada sem conciliação.',
          );
          continue;
        }
        await cancelProviderPaymentBestEffort(prisma, asaas, alternative, ctx);
        continue;
      }

      let remote: AsaasPaymentDetail;
      try {
        remote = await asaas.get<AsaasPaymentDetail>(
          '/payments/' + encodeURIComponent(alternative.providerPaymentId),
        );
      } catch (error) {
        if (isNotFound(error)) {
          await prisma.$transaction((tx) =>
            applyPaymentState(tx, {
              paymentId: alternative.id, target: PaymentStatus.CANCELLED, mode: 'SNAPSHOT', ...ctx,
            }),
          );
          continue;
        }
        throw error;
      }

      const classification = classifyProviderPaymentStatus(remote.status);
      if (classification.category === 'PAID' || classification.category === 'REFUNDED') {
        // Pagamento duplicado ou estornado: registra o fato, sem cancelar.
        await prisma.$transaction(async (tx) => {
          await applyPaymentState(tx, {
            paymentId: alternative.id,
            target: classification.target!,
            mode: 'SNAPSHOT',
            netValue: typeof remote.netValue === 'number' ? remote.netValue : null,
            ...ctx,
          });
          if (classification.category === 'PAID') {
            await writeSplitResults(tx, {
              chargeId,
              paymentId: alternative.id,
              chargeSplits: alternative.charge.splits,
              providerSplits: Array.isArray(remote.split) ? remote.split : undefined,
              expectedRowsPerRecipient: 1,
              mode: 'SNAPSHOT',
              ...ctx,
            });
          }
        });
        if (classification.category === 'PAID') {
          logger.error('Mais de um método da mesma cobrança foi pago antes da conciliação.');
        }
        continue;
      }
      if (classification.category === 'IN_PROGRESS' || classification.category === 'MANUAL_REVIEW') {
        logger.warn(`Método alternativo em ${remote.status}; não cancelado automaticamente.`);
        continue;
      }

      await cancelProviderPaymentBestEffort(prisma, asaas, alternative, ctx);
    } catch (error) {
      // Nunca interrompe o fluxo do método vencedor: a sincronização
      // periódica reavalia o método alternativo.
      logger.warn(
        `Não foi possível encerrar o método alternativo ${alternative.id}; será reavaliado pela sincronização.`,
      );
      if (error instanceof AsaasApiException && error.outcomeUnknown) {
        logger.warn('Cancelamento com resultado desconhecido no Asaas; será conferido antes de nova tentativa.');
      }
    }
  }
}

export async function cancelProviderPaymentBestEffort(
  prisma: PrismaService,
  asaas: AsaasService,
  payment: Pick<PaymentWithSplits, 'id' | 'providerPaymentId' | 'providerInstallmentId' | 'installments'>,
  ctx: StateContext,
): Promise<boolean> {
  const markCancelled = () =>
    prisma.$transaction((tx) =>
      applyPaymentState(tx, {
        paymentId: payment.id, target: PaymentStatus.CANCELLED, mode: 'SNAPSHOT', ...ctx,
      }),
    );
  if (!payment.providerPaymentId) {
    await markCancelled();
    return true;
  }
  try {
    if (payment.providerInstallmentId) {
      await cancelUnpaidInstallmentGroup(asaas, payment.providerInstallmentId, payment.installments);
    } else {
      await asaas.delete<void>('/payments/' + encodeURIComponent(payment.providerPaymentId));
    }
    await markCancelled();
    return true;
  } catch (error) {
    if (isNotFound(error)) {
      await markCancelled();
      return true;
    }
    logger.warn(
      `Não foi possível cancelar o método alternativo ${payment.id}; o próximo sync tentará novamente.`,
    );
    return false;
  }
}
