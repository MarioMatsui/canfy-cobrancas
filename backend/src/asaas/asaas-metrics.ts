import type { AsaasErrorKind } from './asaas-errors';
import type { AsaasLane } from './asaas-request-context';

type RouteStats = {
  count: number;
  errors: number;
  totalMs: number;
  maxMs: number;
  byKind: Partial<Record<AsaasErrorKind | 'OK', number>>;
};

/**
 * Métricas em memória das chamadas ao Asaas desde o início do processo.
 * Cardinalidade baixa: método + rota normalizada (sem ids/query string).
 */
export class AsaasMetrics {
  private readonly startedAt = new Date();
  private readonly routes = new Map<string, RouteStats>();
  private readonly rateLimitedByKind: Partial<Record<AsaasErrorKind, number>> = {};
  private readonly localThrottledByLane: Partial<Record<AsaasLane, number>> = {};
  private lastError?: { at: string; kind: AsaasErrorKind; route: string; status?: number };

  observe(
    method: string,
    route: string,
    durationMs: number,
    outcome: { ok: true } | { ok: false; kind: AsaasErrorKind; status?: number },
  ): void {
    const key = method.toUpperCase() + ' ' + route;
    let stats = this.routes.get(key);
    if (!stats) {
      stats = { count: 0, errors: 0, totalMs: 0, maxMs: 0, byKind: {} };
      this.routes.set(key, stats);
    }
    stats.count++;
    stats.totalMs += durationMs;
    stats.maxMs = Math.max(stats.maxMs, durationMs);
    const kindKey = outcome.ok ? 'OK' : outcome.kind;
    stats.byKind[kindKey] = (stats.byKind[kindKey] ?? 0) + 1;
    if (!outcome.ok) {
      stats.errors++;
      if (outcome.kind.startsWith('RATE_LIMIT') || outcome.kind === 'TEMPORARY_BLOCK') {
        this.rateLimitedByKind[outcome.kind] = (this.rateLimitedByKind[outcome.kind] ?? 0) + 1;
      }
      this.lastError = {
        at: new Date().toISOString(),
        kind: outcome.kind,
        route: key,
        ...(outcome.status !== undefined ? { status: outcome.status } : {}),
      };
    }
  }

  localThrottled(lane: AsaasLane): void {
    this.localThrottledByLane[lane] = (this.localThrottledByLane[lane] ?? 0) + 1;
  }

  snapshot() {
    let requests = 0;
    let errors = 0;
    const totals: Partial<Record<AsaasErrorKind | 'OK', number>> = {};
    const routes = [...this.routes.entries()]
      .map(([route, stats]) => {
        requests += stats.count;
        errors += stats.errors;
        for (const [kind, value] of Object.entries(stats.byKind)) {
          totals[kind as AsaasErrorKind] = (totals[kind as AsaasErrorKind] ?? 0) + (value ?? 0);
        }
        return {
          route,
          count: stats.count,
          errors: stats.errors,
          avgMs: Math.round(stats.totalMs / Math.max(1, stats.count)),
          maxMs: Math.round(stats.maxMs),
          byKind: stats.byKind,
        };
      })
      .sort((a, b) => b.count - a.count);
    return {
      since: this.startedAt.toISOString(),
      requests,
      errors,
      byKind: totals,
      rateLimitedByKind: this.rateLimitedByKind,
      localThrottledByLane: this.localThrottledByLane,
      lastError: this.lastError ?? null,
      routes: routes.slice(0, 50),
    };
  }
}
