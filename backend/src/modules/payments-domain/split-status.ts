/**
 * Status de repasse (SplitResult).
 *
 * Status documentados do Split no Asaas: PENDING, PROCESSING,
 * PROCESSING_REFUND, AWAITING_CREDIT, CANCELLED, DONE, REFUNDED,
 * BLOCKED_BY_VALUE_DIVERGENCE. Liquidação só é comprovada por DONE
 * (ou pelo evento PAYMENT_SPLIT_DONE).
 *
 * O painel considera COMPLETED como "Pago" e PENDING como "a receber";
 * os demais status (cancelado/estornado/bloqueado) são mantidos como vieram.
 */

export const SPLIT_PROVIDER_STATUSES = [
  'PENDING',
  'PROCESSING',
  'PROCESSING_REFUND',
  'AWAITING_CREDIT',
  'CANCELLED',
  'DONE',
  'REFUNDED',
  'BLOCKED_BY_VALUE_DIVERGENCE',
] as const;

export type ProviderSplitRow = {
  id?: string | null;
  walletId?: string | null;
  totalValue?: number | null;
  fixedValue?: number | null;
  percentualValue?: number | null;
  status?: string | null;
  cancellationReason?: string | null;
  refusalReason?: string | null;
};

export function normalizeSplitStatus(providerStatus: string | null | undefined): string {
  switch (providerStatus) {
    case 'DONE':
    case 'COMPLETED':
      return 'COMPLETED';
    case 'CANCELLED':
    case 'REFUNDED':
    case 'PROCESSING_REFUND':
    case 'BLOCKED_BY_VALUE_DIVERGENCE':
      return providerStatus;
    // PENDING, PROCESSING, AWAITING_CREDIT, ausente ou desconhecido:
    // sem evidência de liquidação.
    default:
      return 'PENDING';
  }
}

const RANK: Record<string, number> = {
  PENDING: 1,
  PROCESSING: 1,
  AWAITING_CREDIT: 1,
  BLOCKED_BY_VALUE_DIVERGENCE: 2,
  DONE: 3,
  CANCELLED: 3,
  PROCESSING_REFUND: 4,
  REFUNDED: 5,
};

/**
 * Proteção contra notificações fora de ordem. Leituras diretas (GET) são o
 * estado atual e sempre se aplicam; notificações só avançam o ciclo de vida.
 */
export function canApplySplitEvent(
  currentProviderStatus: string | null | undefined,
  nextProviderStatus: string,
): boolean {
  if (!currentProviderStatus || currentProviderStatus === nextProviderStatus) return true;
  // Agregados de parcelamento ("DONE:2,PENDING:1") são recalculados por GET.
  if (currentProviderStatus.includes(':')) return true;
  const current = RANK[currentProviderStatus] ?? 0;
  const next = RANK[nextProviderStatus] ?? 0;
  if (currentProviderStatus === 'BLOCKED_BY_VALUE_DIVERGENCE') return true;
  // DONE e CANCELLED são finais e excludentes.
  if (current === 3 && next === 3) return false;
  return next >= current;
}

export type AggregatedSplit = {
  status: string;
  providerStatus: string | null;
  cancellationReason: string | null;
  providerSplitId: string | null;
  observed: boolean;
  totalValue: number | null;
};

const PROBLEM_PRIORITY = [
  'BLOCKED_BY_VALUE_DIVERGENCE',
  'CANCELLED',
  'PROCESSING_REFUND',
  'REFUNDED',
];

/**
 * Consolida os splits do Asaas de um destinatário. Em parcelamentos há um
 * split por parcela; COMPLETED só quando todos foram liquidados.
 */
export function aggregateProviderSplits(
  rows: ProviderSplitRow[],
  expectedRows: number,
): AggregatedSplit {
  const complete = rows.length >= expectedRows && rows.length > 0 && rows.every((row) => !!row.status);
  const counts = new Map<string, number>();
  for (const row of rows) {
    const key = row.status || 'UNKNOWN';
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  if (rows.length < expectedRows) counts.set('UNOBSERVED', expectedRows - rows.length);

  const providerStatus =
    rows.length === 0
      ? null
      : expectedRows <= 1 && rows.length === 1
        ? rows[0].status ?? null
        : [...counts.entries()].map(([key, count]) => key + ':' + count).join(',');

  const normalized = rows.map((row) => normalizeSplitStatus(row.status));
  let status: string;
  if (complete && normalized.every((value) => value === 'COMPLETED')) {
    status = 'COMPLETED';
  } else {
    status = PROBLEM_PRIORITY.find((value) => normalized.includes(value)) ?? 'PENDING';
  }

  const values = rows.map((row) => row.totalValue);
  const totalValue =
    complete && values.every((value) => typeof value === 'number')
      ? Math.round(values.reduce<number>((sum, value) => sum + (value as number), 0) * 100) / 100
      : null;

  return {
    status,
    providerStatus,
    cancellationReason:
      rows.map((row) => row.cancellationReason || row.refusalReason).find((value) => !!value) ?? null,
    providerSplitId: rows.length === 1 && rows[0].id ? rows[0].id : null,
    observed: rows.length > 0,
    totalValue,
  };
}
