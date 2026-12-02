import { OrderStatus, PaymentStatus } from '@prisma/client';

/**
 * Regras únicas de transição de estado financeiro, usadas por webhooks,
 * sincronização periódica, conciliação e checkout. Nenhum fluxo grava status
 * de pagamento/pedido sem passar por estas decisões.
 *
 * Princípios:
 * - Evidência de pagamento (CONFIRMED/RECEIVED) prevalece sobre estados
 *   abertos ou encerrados sem pagamento.
 * - Nunca rebaixa RECEIVED para CONFIRMED nem reabre um pagamento pago.
 * - Estorno (REFUNDED) é definitivo.
 * - Eventos fora de ordem que contradizem um estado mais avançado são
 *   ignorados e registrados como conflito para revisão.
 */

export type StateSource = 'WEBHOOK' | 'SYNC' | 'RECONCILIATION' | 'CHECKOUT';

/**
 * EVENT: notificação pontual (pode chegar fora de ordem).
 * SNAPSHOT: estado atual lido do Asaas via GET.
 */
export type TransitionMode = 'EVENT' | 'SNAPSHOT';

export const PAID_PAYMENT_STATUSES: ReadonlySet<PaymentStatus> = new Set([
  PaymentStatus.CONFIRMED,
  PaymentStatus.RECEIVED,
]);

export const OPEN_PAYMENT_STATUSES: ReadonlySet<PaymentStatus> = new Set([
  PaymentStatus.PENDING,
  PaymentStatus.OVERDUE,
]);

export type ProviderPaymentCategory =
  | 'OPEN'
  | 'OVERDUE'
  | 'PAID'
  | 'REFUNDED'
  /** Estorno/chargeback em andamento: mantém o estado atual. */
  | 'IN_PROGRESS'
  /** Situação que exige decisão humana (ex.: recebido em dinheiro). */
  | 'MANUAL_REVIEW';

/**
 * Status documentados de cobrança no Asaas (docs.asaas.com, enum de
 * `status` em "Recuperar uma única cobrança").
 */
export function classifyProviderPaymentStatus(status: string | null | undefined): {
  category: ProviderPaymentCategory;
  target?: PaymentStatus;
} {
  switch (status) {
    case 'PENDING':
    case 'AWAITING_RISK_ANALYSIS':
      return { category: 'OPEN', target: PaymentStatus.PENDING };
    case 'OVERDUE':
    case 'DUNNING_REQUESTED':
      return { category: 'OVERDUE', target: PaymentStatus.OVERDUE };
    case 'CONFIRMED':
      return { category: 'PAID', target: PaymentStatus.CONFIRMED };
    case 'RECEIVED':
      return { category: 'PAID', target: PaymentStatus.RECEIVED };
    case 'REFUNDED':
      return { category: 'REFUNDED', target: PaymentStatus.REFUNDED };
    case 'REFUND_REQUESTED':
    case 'REFUND_IN_PROGRESS':
    case 'CHARGEBACK_REQUESTED':
    case 'CHARGEBACK_DISPUTE':
    case 'AWAITING_CHARGEBACK_REVERSAL':
      return { category: 'IN_PROGRESS' };
    // Recebimento fora do fluxo da cobrança (dinheiro/negativação): o split
    // não é executado pelo Asaas; a liberação do pedido é decisão comercial.
    case 'RECEIVED_IN_CASH':
    case 'DUNNING_RECEIVED':
    default:
      return { category: 'MANUAL_REVIEW' };
  }
}

export function isProviderPaid(status: string | null | undefined): boolean {
  return classifyProviderPaymentStatus(status).category === 'PAID';
}

export type TransitionDecision =
  | { apply: true }
  | { apply: false; conflict: boolean; reason: string };

const noop = (reason: string): TransitionDecision => ({ apply: false, conflict: false, reason });
const conflict = (reason: string): TransitionDecision => ({ apply: false, conflict: true, reason });

export function decidePaymentTransition(
  current: PaymentStatus,
  target: PaymentStatus,
  mode: TransitionMode,
): TransitionDecision {
  if (current === target) return noop('UNCHANGED');

  if (PAID_PAYMENT_STATUSES.has(target)) {
    if (current === PaymentStatus.RECEIVED && target === PaymentStatus.CONFIRMED) {
      return noop('NO_DOWNGRADE_RECEIVED');
    }
    if (current === PaymentStatus.REFUNDED) return conflict('PAID_AFTER_REFUND');
    return { apply: true };
  }

  if (target === PaymentStatus.REFUNDED) return { apply: true };

  if (current === PaymentStatus.REFUNDED) return conflict('REFUND_IS_FINAL');
  if (PAID_PAYMENT_STATUSES.has(current)) return conflict('PAID_IS_FINAL');

  switch (target) {
    case PaymentStatus.OVERDUE:
      return current === PaymentStatus.PENDING ? { apply: true } : noop('OVERDUE_ONLY_FROM_PENDING');
    case PaymentStatus.PENDING:
      if (mode === 'SNAPSHOT') {
        // Vencimento prorrogado: o Asaas voltou a cobrança para PENDING.
        return current === PaymentStatus.OVERDUE ? { apply: true } : noop('PENDING_SNAPSHOT_ONLY_FROM_OVERDUE');
      }
      // PAYMENT_RESTORED: só reabre o que foi removido.
      return current === PaymentStatus.CANCELLED ? { apply: true } : noop('RESTORE_ONLY_FROM_CANCELLED');
    case PaymentStatus.CANCELLED:
      return OPEN_PAYMENT_STATUSES.has(current) || current === PaymentStatus.FAILED
        ? { apply: true }
        : noop('CANCEL_ONLY_FROM_OPEN');
    case PaymentStatus.FAILED:
      return OPEN_PAYMENT_STATUSES.has(current) ? { apply: true } : noop('FAIL_ONLY_FROM_OPEN');
    default:
      return noop('UNSUPPORTED_TARGET');
  }
}

/** Pedidos encerrados manualmente só voltam a mudar com evidência de pagamento. */
const ORDER_CLOSED: ReadonlySet<OrderStatus> = new Set([
  OrderStatus.DRAFT,
  OrderStatus.CANCELLED,
  OrderStatus.EXPIRED,
]);

/**
 * Estado do pedido a partir de todos os seus pagamentos (Payment). Retorna o
 * status atual quando nenhuma mudança é justificada.
 */
export function deriveOrderStatus(
  current: OrderStatus,
  paymentStatuses: PaymentStatus[],
): OrderStatus {
  if (paymentStatuses.some((status) => PAID_PAYMENT_STATUSES.has(status))) {
    return OrderStatus.PAID;
  }
  if (ORDER_CLOSED.has(current)) return current;

  const hasRefund = paymentStatuses.includes(PaymentStatus.REFUNDED);
  if (current === OrderStatus.PAID || current === OrderStatus.REFUNDED) {
    // O pedido estava pago e não há mais pagamento válido: só o estorno
    // justifica sair de PAID. Sem estorno, mantém e sinaliza conflito.
    return hasRefund ? OrderStatus.REFUNDED : current;
  }
  if (paymentStatuses.some((status) => OPEN_PAYMENT_STATUSES.has(status))) {
    return OrderStatus.PENDING_PAYMENT;
  }
  if (hasRefund) return OrderStatus.REFUNDED;
  return paymentStatuses.length > 0 ? OrderStatus.READY : current;
}
