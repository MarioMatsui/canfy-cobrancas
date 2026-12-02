import { OrderStatus, PaymentStatus } from '@prisma/client';
import {
  classifyProviderPaymentStatus,
  decidePaymentTransition,
  deriveOrderStatus,
} from './payment-transitions';
import { nextProviderCheckAt } from './check-schedule';
import {
  aggregateProviderSplits,
  canApplySplitEvent,
  normalizeSplitStatus,
} from './split-status';

const P = PaymentStatus;

describe('decidePaymentTransition', () => {
  it.each([
    [P.PENDING, P.CONFIRMED, 'EVENT', true],
    [P.OVERDUE, P.RECEIVED, 'EVENT', true],
    [P.CANCELLED, P.RECEIVED, 'SNAPSHOT', true],
    [P.FAILED, P.CONFIRMED, 'SNAPSHOT', true],
    [P.CONFIRMED, P.RECEIVED, 'EVENT', true],
    [P.RECEIVED, P.CONFIRMED, 'EVENT', false],
    [P.REFUNDED, P.CONFIRMED, 'SNAPSHOT', false],
    [P.CONFIRMED, P.REFUNDED, 'EVENT', true],
    [P.PENDING, P.OVERDUE, 'EVENT', true],
    [P.CONFIRMED, P.OVERDUE, 'EVENT', false],
    [P.CANCELLED, P.OVERDUE, 'SNAPSHOT', false],
    [P.OVERDUE, P.PENDING, 'SNAPSHOT', true],
    [P.OVERDUE, P.PENDING, 'EVENT', false],
    [P.CANCELLED, P.PENDING, 'EVENT', true],
    [P.RECEIVED, P.PENDING, 'EVENT', false],
    [P.PENDING, P.CANCELLED, 'EVENT', true],
    [P.FAILED, P.CANCELLED, 'EVENT', true],
    [P.RECEIVED, P.CANCELLED, 'EVENT', false],
    [P.PENDING, P.FAILED, 'EVENT', true],
    [P.CONFIRMED, P.FAILED, 'EVENT', false],
    [P.REFUNDED, P.CANCELLED, 'EVENT', false],
  ] as const)('%s -> %s (%s) aplica=%s', (from, to, mode, apply) => {
    expect(decidePaymentTransition(from, to, mode).apply).toBe(apply);
  });

  it('marca como conflito contradições com estado pago ou estornado', () => {
    expect(decidePaymentTransition(P.RECEIVED, P.CANCELLED, 'EVENT')).toMatchObject({ conflict: true });
    expect(decidePaymentTransition(P.REFUNDED, P.RECEIVED, 'SNAPSHOT')).toMatchObject({ conflict: true });
    expect(decidePaymentTransition(P.RECEIVED, P.CONFIRMED, 'EVENT')).toMatchObject({ conflict: false });
  });
});

describe('classifyProviderPaymentStatus (status documentados)', () => {
  it.each([
    ['PENDING', 'OPEN', P.PENDING],
    ['AWAITING_RISK_ANALYSIS', 'OPEN', P.PENDING],
    ['OVERDUE', 'OVERDUE', P.OVERDUE],
    ['DUNNING_REQUESTED', 'OVERDUE', P.OVERDUE],
    ['CONFIRMED', 'PAID', P.CONFIRMED],
    ['RECEIVED', 'PAID', P.RECEIVED],
    ['REFUNDED', 'REFUNDED', P.REFUNDED],
    ['REFUND_REQUESTED', 'IN_PROGRESS', undefined],
    ['REFUND_IN_PROGRESS', 'IN_PROGRESS', undefined],
    ['CHARGEBACK_REQUESTED', 'IN_PROGRESS', undefined],
    ['CHARGEBACK_DISPUTE', 'IN_PROGRESS', undefined],
    ['AWAITING_CHARGEBACK_REVERSAL', 'IN_PROGRESS', undefined],
    ['RECEIVED_IN_CASH', 'MANUAL_REVIEW', undefined],
    ['DUNNING_RECEIVED', 'MANUAL_REVIEW', undefined],
    ['SOMETHING_NEW', 'MANUAL_REVIEW', undefined],
  ])('%s -> %s', (status, category, target) => {
    expect(classifyProviderPaymentStatus(status)).toEqual(
      target ? { category, target } : { category },
    );
  });
});

describe('deriveOrderStatus', () => {
  const O = OrderStatus;
  it.each([
    [O.PENDING_PAYMENT, [P.PENDING, P.CONFIRMED], O.PAID],
    [O.PENDING_PAYMENT, [P.PENDING, P.CANCELLED], O.PENDING_PAYMENT],
    [O.PENDING_PAYMENT, [P.CANCELLED, P.FAILED], O.READY],
    [O.PAID, [P.REFUNDED, P.CANCELLED], O.REFUNDED],
    [O.PAID, [P.REFUNDED, P.RECEIVED], O.PAID],
    [O.PAID, [P.REFUNDED, P.PENDING], O.REFUNDED],
    [O.PAID, [P.CANCELLED], O.PAID],
    [O.CANCELLED, [P.PENDING], O.CANCELLED],
    [O.CANCELLED, [P.RECEIVED], O.PAID],
    [O.READY, [], O.READY],
  ])('%s com %j -> %s', (current, statuses, expected) => {
    expect(deriveOrderStatus(current, statuses)).toBe(expected);
  });
});

describe('split-status', () => {
  it('normaliza status documentados', () => {
    expect(normalizeSplitStatus('DONE')).toBe('COMPLETED');
    expect(normalizeSplitStatus('PENDING')).toBe('PENDING');
    expect(normalizeSplitStatus('PROCESSING')).toBe('PENDING');
    expect(normalizeSplitStatus('AWAITING_CREDIT')).toBe('PENDING');
    expect(normalizeSplitStatus('CANCELLED')).toBe('CANCELLED');
    expect(normalizeSplitStatus('REFUNDED')).toBe('REFUNDED');
    expect(normalizeSplitStatus('PROCESSING_REFUND')).toBe('PROCESSING_REFUND');
    expect(normalizeSplitStatus('BLOCKED_BY_VALUE_DIVERGENCE')).toBe('BLOCKED_BY_VALUE_DIVERGENCE');
    expect(normalizeSplitStatus(undefined)).toBe('PENDING');
  });

  it('eventos não regridem o ciclo de vida', () => {
    expect(canApplySplitEvent('DONE', 'PENDING')).toBe(false);
    expect(canApplySplitEvent('DONE', 'REFUNDED')).toBe(true);
    expect(canApplySplitEvent('DONE', 'CANCELLED')).toBe(false);
    expect(canApplySplitEvent('CANCELLED', 'DONE')).toBe(false);
    expect(canApplySplitEvent('BLOCKED_BY_VALUE_DIVERGENCE', 'PENDING')).toBe(true);
    expect(canApplySplitEvent(null, 'DONE')).toBe(true);
  });

  it('agrega parcelas: COMPLETED só com todas liquidadas', () => {
    const rows = (statuses: string[]) => statuses.map((status) => ({ status, totalValue: 10 }));
    expect(aggregateProviderSplits(rows(['DONE', 'DONE']), 2)).toMatchObject({
      status: 'COMPLETED', providerStatus: 'DONE:2', totalValue: 20,
    });
    expect(aggregateProviderSplits(rows(['DONE', 'PENDING']), 2).status).toBe('PENDING');
    expect(aggregateProviderSplits(rows(['DONE']), 2)).toMatchObject({
      status: 'PENDING', providerStatus: 'DONE:1,UNOBSERVED:1', totalValue: null,
    });
    expect(aggregateProviderSplits(rows(['DONE', 'CANCELLED']), 2).status).toBe('CANCELLED');
    expect(aggregateProviderSplits([], 1)).toMatchObject({ status: 'PENDING', observed: false });
  });
});

describe('nextProviderCheckAt', () => {
  const now = new Date('2026-12-01T12:00:00Z');
  const ago = (ms: number) => new Date(now.getTime() - ms);
  const MIN = 60_000;
  const H = 60 * MIN;
  it.each([
    [10 * MIN, 5 * MIN],
    [5 * H, 30 * MIN],
    [3 * 24 * H, 3 * H],
    [10 * 24 * H, 12 * H],
    [60 * 24 * H, 24 * H],
  ])('pagamento aberto com idade %d ms -> +%d ms', (age, interval) => {
    expect(nextProviderCheckAt({ status: P.PENDING, createdAt: ago(age) }, now)!.getTime() - now.getTime()).toBe(interval);
  });

  it('pago com repasse pendente é acompanhado até o limite proporcional às parcelas', () => {
    expect(nextProviderCheckAt({ status: P.RECEIVED, createdAt: ago(H), paidAt: ago(H), pendingSplits: true }, now))
      .not.toBeNull();
    expect(nextProviderCheckAt({ status: P.RECEIVED, createdAt: ago(90 * 24 * H), paidAt: ago(90 * 24 * H), installments: 1, pendingSplits: true }, now))
      .toBeNull();
    expect(nextProviderCheckAt({ status: P.RECEIVED, createdAt: ago(90 * 24 * H), paidAt: ago(90 * 24 * H), installments: 6, pendingSplits: true }, now))
      .not.toBeNull();
  });

  it('encerrados saem da agenda', () => {
    for (const status of [P.RECEIVED, P.CANCELLED, P.REFUNDED, P.FAILED]) {
      expect(nextProviderCheckAt({ status, createdAt: now }, now)).toBeNull();
    }
  });
});
