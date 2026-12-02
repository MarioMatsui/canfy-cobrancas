import { Logger } from '@nestjs/common';
import { OrderStatus, PaymentStatus, Prisma } from '@prisma/client';
import {
  PAID_PAYMENT_STATUSES,
  StateSource,
  TransitionMode,
  decidePaymentTransition,
  deriveOrderStatus,
} from './payment-transitions';
import {
  ProviderSplitRow,
  aggregateProviderSplits,
  canApplySplitEvent,
} from './split-status';

type Tx = Prisma.TransactionClient;

const logger = new Logger('PaymentStateWriter');

/**
 * Serializa as mudanças de um pedido com a mesma chave usada pelo checkout
 * público e pelo cancelamento do painel (`charge:<id>`). Escopo transacional.
 */
export async function lockCharge(tx: Tx, chargeId: string): Promise<void> {
  await tx.$queryRaw(
    Prisma.sql`
      WITH acquired_lock AS MATERIALIZED (
        SELECT pg_advisory_xact_lock(hashtextextended(${'charge:' + chargeId}, 0))
      )
      SELECT 1 AS locked
      FROM acquired_lock
    `,
  );
}

export type StateContext = {
  source: StateSource;
  /** Evento/log/comando que originou a mudança (sem dados pessoais). */
  reference?: string | null;
};

export async function recordStateEvent(
  tx: Tx,
  event: {
    entity: 'PAYMENT' | 'INSTALLMENT' | 'CHARGE' | 'SPLIT_RESULT';
    entityId: string;
    paymentId?: string | null;
    chargeId?: string | null;
    fromStatus?: string | null;
    toStatus: string;
  } & StateContext,
): Promise<void> {
  await tx.paymentStateEvent.create({
    data: {
      entity: event.entity,
      entityId: event.entityId,
      paymentId: event.paymentId ?? null,
      chargeId: event.chargeId ?? null,
      fromStatus: event.fromStatus ?? null,
      toStatus: event.toStatus,
      source: event.source,
      reference: event.reference ? event.reference.slice(0, 200) : null,
    },
  });
}

export type ApplyPaymentStateInput = StateContext & {
  paymentId: string;
  target: PaymentStatus;
  mode: TransitionMode;
  netValue?: number | null;
  /** Usado em FAILED/CANCELLED; pagamentos pagos sempre limpam o motivo. */
  failureReason?: string | null;
};

export type ApplyPaymentStateResult = {
  applied: boolean;
  conflict: boolean;
  reason?: string;
  from: PaymentStatus;
  to: PaymentStatus;
  chargeId: string;
  orderFrom: OrderStatus;
  orderTo: OrderStatus;
};

/**
 * Aplica (ou recusa) a mudança de status de um Payment e recalcula o pedido.
 * Deve rodar dentro de uma transação; adquire o lock do pedido.
 */
export async function applyPaymentState(
  tx: Tx,
  input: ApplyPaymentStateInput,
): Promise<ApplyPaymentStateResult> {
  const ref = await tx.payment.findUnique({
    where: { id: input.paymentId },
    select: { chargeId: true },
  });
  if (!ref) throw new Error('PAYMENT_NOT_FOUND');
  await lockCharge(tx, ref.chargeId);

  const payment = await tx.payment.findUniqueOrThrow({
    where: { id: input.paymentId },
    select: { id: true, chargeId: true, status: true, paidAt: true, netValue: true },
  });
  const decision = decidePaymentTransition(payment.status, input.target, input.mode);
  const isPaidTarget = PAID_PAYMENT_STATUSES.has(input.target);

  if (decision.apply) {
    await tx.payment.update({
      where: { id: payment.id },
      data: {
        status: input.target,
        ...(isPaidTarget
          ? { paidAt: payment.paidAt ?? new Date(), failureReason: null }
          : {}),
        ...(input.target === PaymentStatus.FAILED
          ? { failureReason: input.failureReason ?? 'PROVIDER_PAYMENT_FAILED' }
          : {}),
        ...(input.target === PaymentStatus.CANCELLED && input.failureReason !== undefined
          ? { failureReason: input.failureReason }
          : {}),
        ...(input.target === PaymentStatus.PENDING && payment.status === PaymentStatus.CANCELLED
          ? { failureReason: null }
          : {}),
        ...(input.netValue != null ? { netValue: input.netValue } : {}),
      },
    });
    await recordStateEvent(tx, {
      entity: 'PAYMENT',
      entityId: payment.id,
      paymentId: payment.id,
      chargeId: payment.chargeId,
      fromStatus: payment.status,
      toStatus: input.target,
      source: input.source,
      reference: input.reference,
    });
  } else {
    if (isPaidTarget && input.netValue != null && PAID_PAYMENT_STATUSES.has(payment.status)) {
      // Mesmo status pago: ainda pode trazer o valor líquido que faltava.
      if (payment.netValue == null || Number(payment.netValue) !== input.netValue) {
        await tx.payment.update({ where: { id: payment.id }, data: { netValue: input.netValue } });
      }
    }
    if (decision.conflict) {
      await recordStateEvent(tx, {
        entity: 'PAYMENT',
        entityId: payment.id,
        paymentId: payment.id,
        chargeId: payment.chargeId,
        fromStatus: payment.status,
        toStatus: 'CONFLICT:' + input.target,
        source: input.source,
        reference: [input.reference, decision.reason].filter(Boolean).join(' '),
      });
      logger.warn(
        `Transição recusada (${decision.reason}) payment=${payment.id} ${payment.status}->${input.target} source=${input.source}`,
      );
    }
  }

  const order = await syncOrderStatus(tx, payment.chargeId, input, {
    netValue: isPaidTarget && input.netValue != null ? input.netValue : undefined,
    changedStatus: decision.apply ? input.target : undefined,
  });

  return {
    applied: decision.apply,
    conflict: !decision.apply && decision.conflict,
    reason: decision.apply ? undefined : decision.reason,
    from: payment.status,
    to: decision.apply ? input.target : payment.status,
    chargeId: payment.chargeId,
    orderFrom: order.from,
    orderTo: order.to,
  };
}

/**
 * Recalcula orderStatus e o status legado da Charge a partir de todos os
 * Payments. Chamar com o lock do pedido já adquirido.
 */
export async function syncOrderStatus(
  tx: Tx,
  chargeId: string,
  ctx: StateContext,
  hints: { netValue?: number; changedStatus?: PaymentStatus } = {},
): Promise<{ from: OrderStatus; to: OrderStatus }> {
  const charge = await tx.charge.findUniqueOrThrow({
    where: { id: chargeId },
    select: { orderStatus: true, status: true, netValue: true },
  });
  const payments = await tx.payment.findMany({
    where: { chargeId },
    select: { status: true, paidAt: true },
  });
  const next = deriveOrderStatus(
    charge.orderStatus,
    payments.map((payment) => payment.status),
  );

  let legacyStatus = charge.status;
  if (next === OrderStatus.PAID) {
    const paid = payments.filter((payment) => PAID_PAYMENT_STATUSES.has(payment.status));
    legacyStatus = paid.some((payment) => payment.status === PaymentStatus.RECEIVED)
      ? PaymentStatus.RECEIVED
      : PaymentStatus.CONFIRMED;
  } else if (next === OrderStatus.REFUNDED) {
    legacyStatus = 'REFUNDED';
  } else if (hints.changedStatus && next !== OrderStatus.CANCELLED && next !== OrderStatus.EXPIRED && next !== OrderStatus.DRAFT) {
    legacyStatus = hints.changedStatus;
  }

  const netValueChanged =
    next === OrderStatus.PAID &&
    hints.netValue !== undefined &&
    (charge.netValue == null || Number(charge.netValue) !== hints.netValue);

  if (next !== charge.orderStatus || legacyStatus !== charge.status || netValueChanged) {
    await tx.charge.update({
      where: { id: chargeId },
      data: {
        orderStatus: next,
        status: legacyStatus,
        ...(netValueChanged ? { netValue: hints.netValue } : {}),
      },
    });
  }
  if (next !== charge.orderStatus) {
    await recordStateEvent(tx, {
      entity: 'CHARGE',
      entityId: chargeId,
      chargeId,
      fromStatus: charge.orderStatus,
      toStatus: next,
      source: ctx.source,
      reference: ctx.reference,
    });
  }
  return { from: charge.orderStatus, to: next };
}

type ChargeSplitInput = {
  subaccountId: string;
  calculatedValue: Prisma.Decimal | null;
  fixedValue: Prisma.Decimal | null;
  percentage: Prisma.Decimal | null;
  subaccount: { walletId: string | null };
};

export type WriteSplitResultsInput = StateContext & {
  chargeId: string;
  /** null = repasses legados ligados apenas à Charge. */
  paymentId: string | null;
  chargeSplits: ChargeSplitInput[];
  /**
   * Splits observados no Asaas. undefined = não observados (sem evidência):
   * cria PENDING e não altera registros existentes.
   */
  providerSplits?: ProviderSplitRow[];
  /** Quantas linhas de split o Asaas deve ter por destinatário (parcelas). */
  expectedRowsPerRecipient?: number;
  mode: TransitionMode;
  /** Só atualiza repasses existentes (ex.: estorno de pagamento nunca liquidado). */
  onlyExisting?: boolean;
};

/**
 * Grava um SplitResult por destinatário (subconta) da venda. Status só vira
 * COMPLETED com evidência de liquidação (split DONE). Valores comerciais
 * calculados localmente nunca são alterados em registros existentes; o valor
 * efetivo só é atualizado com o total informado pelo Asaas.
 */
export async function writeSplitResults(
  tx: Tx,
  input: WriteSplitResultsInput,
): Promise<{ completedWalletIds: string[]; unableWalletIds: string[] }> {
  const recipients = new Map<
    string,
    { walletId: string | null; locked: Prisma.Decimal; percentage: Prisma.Decimal | null; rows: number }
  >();
  for (const split of input.chargeSplits) {
    const current = recipients.get(split.subaccountId);
    const value = new Prisma.Decimal(split.calculatedValue ?? split.fixedValue ?? 0);
    recipients.set(split.subaccountId, {
      walletId: split.subaccount.walletId,
      locked: (current?.locked ?? new Prisma.Decimal(0)).add(value),
      percentage: current ? null : split.percentage,
      rows: (current?.rows ?? 0) + 1,
    });
  }

  const completedWalletIds: string[] = [];
  const unableWalletIds: string[] = [];

  for (const [subaccountId, recipient] of recipients) {
    const providerRows =
      input.providerSplits && recipient.walletId
        ? input.providerSplits.filter((row) => row.walletId === recipient.walletId)
        : [];
    const expected = Math.max(1, input.expectedRowsPerRecipient ?? providerRows.length);
    const aggregate =
      input.providerSplits !== undefined ? aggregateProviderSplits(providerRows, expected) : undefined;
    const single = providerRows.length === 1 && expected === 1 ? providerRows[0] : undefined;

    const existing = input.paymentId
      ? await tx.splitResult.findUnique({
          where: {
            paymentId_receiverSubaccountId: { paymentId: input.paymentId, receiverSubaccountId: subaccountId },
          },
        })
      : await tx.splitResult.findFirst({
          where: { chargeId: input.chargeId, paymentId: null, receiverSubaccountId: subaccountId },
        });

    if (!existing && input.onlyExisting) continue;
    if (!existing) {
      const status = aggregate?.observed ? aggregate.status : 'PENDING';
      const created = await tx.splitResult.create({
        data: {
          chargeId: input.chargeId,
          paymentId: input.paymentId,
          receiverSubaccountId: subaccountId,
          value: new Prisma.Decimal(aggregate?.totalValue ?? recipient.locked).toDecimalPlaces(2),
          percentage:
            recipient.rows === 1
              ? typeof single?.percentualValue === 'number'
                ? single.percentualValue
                : recipient.percentage
              : null,
          fixedValue:
            typeof single?.fixedValue === 'number' && expected === 1
              ? single.fixedValue
              : recipient.locked.toDecimalPlaces(2),
          status,
          providerStatus: aggregate?.providerStatus ?? null,
          providerCancellationReason: aggregate?.cancellationReason ?? null,
          providerSplitId: aggregate?.providerSplitId ?? null,
          statusUpdatedAt: aggregate?.observed ? new Date() : null,
        },
      });
      await recordStateEvent(tx, {
        entity: 'SPLIT_RESULT',
        entityId: created.id,
        paymentId: input.paymentId,
        chargeId: input.chargeId,
        fromStatus: null,
        toStatus: status,
        source: input.source,
        reference: input.reference,
      });
    } else if (aggregate?.observed) {
      const allowed =
        input.mode === 'SNAPSHOT' ||
        !aggregate.providerStatus ||
        canApplySplitEvent(existing.providerStatus, aggregate.providerStatus);
      if (!allowed) {
        logger.warn(
          `Evento de repasse fora de ordem ignorado splitResult=${existing.id} ${existing.providerStatus}->${aggregate.providerStatus}`,
        );
      } else {
        const valueChanged =
          aggregate.totalValue !== null && Number(existing.value) !== aggregate.totalValue;
        const changed =
          existing.status !== aggregate.status ||
          existing.providerStatus !== aggregate.providerStatus ||
          (aggregate.cancellationReason ?? null) !== (existing.providerCancellationReason ?? null) ||
          (aggregate.providerSplitId !== null && existing.providerSplitId !== aggregate.providerSplitId) ||
          valueChanged;
        if (changed) {
          await tx.splitResult.update({
            where: { id: existing.id },
            data: {
              status: aggregate.status,
              providerStatus: aggregate.providerStatus,
              providerCancellationReason: aggregate.cancellationReason,
              ...(aggregate.providerSplitId ? { providerSplitId: aggregate.providerSplitId } : {}),
              ...(valueChanged ? { value: new Prisma.Decimal(aggregate.totalValue!).toDecimalPlaces(2) } : {}),
              statusUpdatedAt: new Date(),
            },
          });
          if (existing.status !== aggregate.status) {
            await recordStateEvent(tx, {
              entity: 'SPLIT_RESULT',
              entityId: existing.id,
              paymentId: input.paymentId,
              chargeId: input.chargeId,
              fromStatus: existing.status,
              toStatus: aggregate.status,
              source: input.source,
              reference: input.reference,
            });
          }
        }
      }
    }

    if (recipient.walletId && aggregate?.observed) {
      if (providerRows.some((row) => row.status === 'DONE')) {
        completedWalletIds.push(recipient.walletId);
      }
      if (
        providerRows.some(
          (row) => (row.cancellationReason || row.refusalReason) === 'WALLET_UNABLE_TO_RECEIVE',
        )
      ) {
        unableWalletIds.push(recipient.walletId);
      }
    }
  }

  return { completedWalletIds, unableWalletIds };
}
