import { Logger } from '@nestjs/common';
import type { AsaasErrorKind, RateLimitSnapshot } from './asaas-errors';
import type { AsaasLane } from './asaas-request-context';

/**
 * Controle central de consumo da API do Asaas, por credencial (conta).
 *
 * Limites documentados (docs.asaas.com/reference/rate-e-quota-limit):
 * 50 GET concorrentes por conta, 25.000 requisições por conta a cada 12h e
 * rate limit próprio de alguns endpoints. Os valores locais são deliberadamente
 * mais conservadores e configuráveis. O governador é in-process: o backend roda
 * como um único processo PM2 (fork). Com mais processos, cada um aplicaria seus
 * próprios limites locais; as consultas periódicas continuam protegidas contra
 * sobreposição pelos claims no banco.
 *
 * Nunca distribui carga entre credenciais: cada conta tem seu próprio estado.
 */

export type GovernorConfig = {
  maxConcurrentGet: number;
  backgroundConcurrency: number;
  backgroundRequestsPerMinute: number;
  quotaPer12h: number;
  criticalProbeIntervalMs: number;
  maxWaitMs: Record<AsaasLane, number>;
};

export const DEFAULT_GOVERNOR_CONFIG: GovernorConfig = {
  maxConcurrentGet: 8,
  backgroundConcurrency: 2,
  backgroundRequestsPerMinute: 15,
  quotaPer12h: 25_000,
  criticalProbeIntervalMs: 15_000,
  maxWaitMs: { critical: 5_000, standard: 10_000, background: 30_000 },
};

export class LocalThrottleError extends Error {
  constructor(
    readonly reason:
      | 'ACCOUNT_COOLDOWN'
      | 'ENDPOINT_COOLDOWN'
      | 'BACKGROUND_BUDGET'
      | 'QUOTA_RESERVE'
      | 'QUEUE_TIMEOUT',
    readonly retryAt: number,
  ) {
    super('ASAAS_LOCAL_THROTTLED:' + reason);
  }
}

type Waiter = {
  lane: AsaasLane;
  isGet: boolean;
  route: string;
  resolve: () => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
};

/**
 * since: início do bloqueio (só requisições enviadas depois dele provam que o
 * limite foi liberado). notBefore: prazo informado pelo provedor
 * (Retry-After / RateLimit-Reset); antes dele nada é enviado nem liberado.
 * Sem prazo do provedor (backoff estimado), notBefore = 0.
 */
type Block = { since: number; until: number; notBefore: number; kind: AsaasErrorKind };

class CredentialState {
  inFlightGet = 0;
  inFlightBackground = 0;
  getLimit: number;
  getLimitStepAt = 0;
  waiters: Waiter[] = [];
  accountBlock?: Block;
  endpointBlocks = new Map<string, Block>();
  consecutiveRateLimits = 0;
  lastRateLimitAt = 0;
  lastConcurrencyReductionAt = 0;
  lastProbeAt = 0;
  rateLimit?: { limit?: number; remaining?: number; resetAt?: number; observedAt: number };
  tokens: number;
  tokensUpdatedAt: number;
  suppressed = 0;
  windowStartedAt = 0;
  windowCount = 0;
  rateLimited429 = 0;

  constructor(readonly label: string, config: GovernorConfig, now: number) {
    this.getLimit = config.maxConcurrentGet;
    this.tokens = config.backgroundRequestsPerMinute;
    this.tokensUpdatedAt = now;
  }
}

const LANE_ORDER: Record<AsaasLane, number> = { critical: 0, standard: 1, background: 2 };
const TWELVE_HOURS = 12 * 60 * 60 * 1000;
const RESET_TOLERANCE_MS = 2_000;
const RATE_LIMIT_OUTCOMES: ReadonlySet<AsaasErrorKind> = new Set<AsaasErrorKind>([
  'RATE_LIMIT_CONCURRENCY', 'RATE_LIMIT_QUOTA', 'RATE_LIMIT_ENDPOINT', 'RATE_LIMIT_UNKNOWN', 'TEMPORARY_BLOCK',
]);

export type GovernorOutcome = {
  ok: boolean;
  kind?: AsaasErrorKind;
  rateLimit?: RateLimitSnapshot;
  retryAfterMs?: number;
};

export class AsaasRateGovernor {
  private readonly logger = new Logger('AsaasRateGovernor');
  private readonly states = new Map<string, CredentialState>();

  constructor(
    private readonly config: GovernorConfig = DEFAULT_GOVERNOR_CONFIG,
    private readonly now: () => number = Date.now,
    private readonly random: () => number = Math.random,
  ) {}

  private state(credential: string, label: string): CredentialState {
    let state = this.states.get(credential);
    if (!state) {
      state = new CredentialState(label, this.config, this.now());
      this.states.set(credential, state);
    }
    return state;
  }

  /**
   * Reserva capacidade para uma requisição. Devolve a função de liberação ou
   * lança LocalThrottleError sem que nenhuma chamada de rede aconteça.
   */
  async acquire(
    credential: string,
    label: string,
    lane: AsaasLane,
    method: string,
    route: string,
  ): Promise<() => void> {
    const state = this.state(credential, label);
    const now = this.now();
    this.restoreConcurrency(state, now);
    this.expireBlocks(state, now);

    const isGet = method.toUpperCase() === 'GET';
    const block = this.activeBlock(state, route, now);
    if (block) {
      // Sonda: só leitura crítica, só quando o prazo é estimado (o provedor
      // não informou um prazo ou ele já passou) e no máximo uma por
      // intervalo. Escritas nunca são usadas para sondar um limite.
      const probeAllowed =
        lane === 'critical' &&
        isGet &&
        now >= block.notBefore &&
        now - state.lastProbeAt >= this.config.criticalProbeIntervalMs;
      if (!probeAllowed) {
        state.suppressed++;
        throw this.blockError(state, block);
      }
      state.lastProbeAt = now;
    }

    if (lane === 'background') {
      const reserve = this.quotaReserveError(state, now);
      if (reserve) {
        state.suppressed++;
        throw reserve;
      }
      this.refillTokens(state, now);
      if (state.tokens < 1) {
        state.suppressed++;
        const perToken = 60_000 / Math.max(1, this.config.backgroundRequestsPerMinute);
        throw new LocalThrottleError('BACKGROUND_BUDGET', now + perToken);
      }
      state.tokens -= 1;
    }

    // Atende primeiro quem já está na fila (ex.: limite restaurado agora);
    // quem continuar esperando não é admissível, logo não há fura-fila.
    this.drain(state);
    if (this.canAdmit(state, lane, isGet)) {
      this.occupy(state, lane, isGet);
    } else {
      // O slot é reservado por drain() antes de resolver (sem corrida).
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          state.waiters = state.waiters.filter((w) => w.timer !== timer);
          state.suppressed++;
          reject(new LocalThrottleError('QUEUE_TIMEOUT', this.now()));
        }, this.config.maxWaitMs[lane]);
        timer.unref?.();
        state.waiters.push({ lane, isGet, route, resolve, reject, timer });
        state.waiters.sort((a, b) => LANE_ORDER[a.lane] - LANE_ORDER[b.lane]);
      });
    }

    let released = false;
    return () => {
      if (released) return;
      released = true;
      if (isGet) state.inFlightGet--;
      if (lane === 'background') state.inFlightBackground--;
      this.drain(state);
    };
  }

  /**
   * Registra o resultado de uma requisição. startedAt é o instante em que ela
   * foi enviada: respostas de requisições enviadas antes de um bloqueio (fora
   * de ordem) não provam que o limite foi liberado.
   */
  record(
    credential: string,
    label: string,
    route: string,
    outcome: GovernorOutcome,
    startedAt?: number,
  ): void {
    const state = this.state(credential, label);
    const now = this.now();
    const sentAt = startedAt ?? now;
    const resetMs =
      outcome.rateLimit?.resetSeconds !== undefined
        ? outcome.rateLimit.resetSeconds * 1000
        : undefined;

    if (outcome.rateLimit) this.mergeRateLimit(state, outcome.rateLimit, resetMs, now);

    if (outcome.ok) {
      if (outcome.rateLimit?.remaining !== undefined && outcome.rateLimit.remaining <= 0 && resetMs) {
        // O provedor informou que não resta saldo até o reset: a próxima
        // requisição nesta rota seria um 429 certo.
        this.setEndpointBlock(state, route, {
          since: now,
          until: now + resetMs,
          notBefore: now + resetMs,
          kind: 'RATE_LIMIT_ENDPOINT',
        });
        return;
      }
      this.recoverWithEvidence(state, route, sentAt, now);
      return;
    }

    const kind = outcome.kind;
    if (kind && RATE_LIMIT_OUTCOMES.has(kind)) state.lastRateLimitAt = now;

    if (kind === 'RATE_LIMIT_CONCURRENCY') {
      state.rateLimited429++;
      // Respostas do mesmo lote (enviadas antes da última redução) não
      // reduzem o limite de novo.
      if (sentAt < state.lastConcurrencyReductionAt) return;
      const previous = state.getLimit;
      state.getLimit = Math.max(1, Math.floor(state.getLimit / 2));
      state.getLimitStepAt = now + 60_000;
      state.lastConcurrencyReductionAt = now;
      if (previous !== state.getLimit) {
        this.logger.warn(
          `Asaas concurrency limit reached credential=${state.label}; local GET concurrency ${previous} -> ${state.getLimit}`,
        );
      }
      return;
    }

    if (kind === 'RATE_LIMIT_QUOTA' || kind === 'TEMPORARY_BLOCK') {
      if (kind === 'RATE_LIMIT_QUOTA') state.rateLimited429++;
      state.consecutiveRateLimits++;
      const providerWaitMs = kind === 'TEMPORARY_BLOCK' ? outcome.retryAfterMs : resetMs;
      const waitMs =
        providerWaitMs ?? this.backoff(state.consecutiveRateLimits, 60_000, 30 * 60_000);
      this.setAccountBlock(state, {
        since: now,
        until: now + waitMs,
        notBefore: providerWaitMs !== undefined ? now + providerWaitMs : 0,
        kind,
      });
      this.drain(state);
      return;
    }

    if (kind === 'RATE_LIMIT_ENDPOINT' || kind === 'RATE_LIMIT_UNKNOWN') {
      state.rateLimited429++;
      state.consecutiveRateLimits++;
      const waitMs = resetMs ?? this.backoff(state.consecutiveRateLimits, 30_000, 10 * 60_000);
      this.setEndpointBlock(state, route, {
        since: now,
        until: now + waitMs,
        notBefore: resetMs !== undefined ? now + resetMs : 0,
        kind,
      });
      this.drain(state);
    }
  }

  /**
   * Encerra bloqueios só com evidência: sucesso de uma requisição enviada
   * depois do início do bloqueio (sonda), na mesma rota para bloqueio de
   * endpoint, e nunca antes do prazo informado pelo provedor.
   */
  private recoverWithEvidence(state: CredentialState, route: string, sentAt: number, now: number) {
    const proves = (block: Block) => sentAt >= block.since && now >= block.notBefore;
    let recovered = false;
    if (state.accountBlock && proves(state.accountBlock)) {
      state.accountBlock = undefined;
      recovered = true;
    }
    const endpoint = state.endpointBlocks.get(route);
    if (endpoint && proves(endpoint)) {
      state.endpointBlocks.delete(route);
      recovered = true;
    }
    if (sentAt >= state.lastRateLimitAt) state.consecutiveRateLimits = 0;
    if (recovered) {
      const suppressed = state.suppressed;
      state.suppressed = 0;
      this.logger.log(
        `Asaas rate limit recovered credential=${state.label} route=${route} suppressedRequests=${suppressed}`,
      );
    }
  }

  /**
   * Respostas concorrentes podem chegar fora de ordem: dentro do mesmo ciclo
   * de reset prevalece o menor saldo informado; um ciclo mais antigo não
   * substitui o atual.
   */
  private mergeRateLimit(
    state: CredentialState,
    rateLimit: RateLimitSnapshot,
    resetMs: number | undefined,
    now: number,
  ) {
    const resetAt = resetMs !== undefined ? now + resetMs : undefined;
    const previous = state.rateLimit;
    const previousActive = previous?.resetAt !== undefined && previous.resetAt > now;
    if (previousActive && resetAt !== undefined) {
      if (resetAt < previous!.resetAt! - RESET_TOLERANCE_MS) return;
      if (Math.abs(resetAt - previous!.resetAt!) <= RESET_TOLERANCE_MS) {
        const remaining =
          rateLimit.remaining !== undefined && previous!.remaining !== undefined
            ? Math.min(rateLimit.remaining, previous!.remaining)
            : rateLimit.remaining ?? previous!.remaining;
        state.rateLimit = {
          limit: rateLimit.limit ?? previous!.limit,
          remaining,
          resetAt: Math.max(resetAt, previous!.resetAt!),
          observedAt: now,
        };
        return;
      }
    }
    state.rateLimit = { limit: rateLimit.limit, remaining: rateLimit.remaining, resetAt, observedAt: now };
  }

  /** Requisições ainda permitidas à faixa background neste instante. */
  backgroundBudget(credential: string, label: string): number {
    const state = this.state(credential, label);
    const now = this.now();
    this.expireBlocks(state, now);
    if (state.accountBlock) return 0;
    this.refillTokens(state, now);
    return Math.floor(state.tokens);
  }

  /** Momento até o qual a conta está em cooldown (0 = livre). */
  cooldownUntil(credential: string, label: string, route?: string): number {
    const state = this.state(credential, label);
    const now = this.now();
    this.expireBlocks(state, now);
    return Math.max(
      state.accountBlock?.until ?? 0,
      route ? state.endpointBlocks.get(route)?.until ?? 0 : 0,
    );
  }

  snapshot() {
    const now = this.now();
    return [...this.states.values()].map((state) => {
      this.expireBlocks(state, now);
      return {
        credential: state.label,
        inFlightGet: state.inFlightGet,
        getConcurrencyLimit: state.getLimit,
        waiting: state.waiters.length,
        accountCooldownUntil: state.accountBlock
          ? new Date(state.accountBlock.until).toISOString()
          : null,
        accountCooldownKind: state.accountBlock?.kind ?? null,
        accountCooldownSource: state.accountBlock
          ? state.accountBlock.notBefore
            ? 'provider'
            : 'backoff'
          : null,
        endpointCooldowns: [...state.endpointBlocks.entries()].map(([route, block]) => ({
          route,
          until: new Date(block.until).toISOString(),
          kind: block.kind,
        })),
        lastRateLimitHeaders: state.rateLimit
          ? {
              limit: state.rateLimit.limit ?? null,
              remaining: state.rateLimit.remaining ?? null,
              resetAt: state.rateLimit.resetAt ? new Date(state.rateLimit.resetAt).toISOString() : null,
              observedAt: new Date(state.rateLimit.observedAt).toISOString(),
            }
          : null,
        rateLimited429: state.rateLimited429,
        suppressedSinceLastRecovery: state.suppressed,
        localWindow: {
          startedAt: state.windowStartedAt ? new Date(state.windowStartedAt).toISOString() : null,
          requests: state.windowCount,
          estimatedQuotaUsage: Number(this.localQuotaUsage(state, now).toFixed(4)),
        },
        backgroundTokens: Math.floor(state.tokens),
      };
    });
  }

  private occupy(state: CredentialState, lane: AsaasLane, isGet: boolean) {
    const now = this.now();
    if (isGet) state.inFlightGet++;
    if (lane === 'background') state.inFlightBackground++;
    if (!state.windowStartedAt || now - state.windowStartedAt >= TWELVE_HOURS) {
      state.windowStartedAt = now;
      state.windowCount = 0;
    }
    state.windowCount++;
  }

  private canAdmit(state: CredentialState, lane: AsaasLane, isGet: boolean): boolean {
    if (lane === 'background' && state.inFlightBackground >= this.config.backgroundConcurrency) {
      return false;
    }
    if (!isGet) return true;
    // Background nunca ocupa o último slot de GET: sobra capacidade para o
    // checkout e para o processamento de eventos.
    const limit = lane === 'background' && state.getLimit > 1 ? state.getLimit - 1 : state.getLimit;
    return state.inFlightGet < limit;
  }

  private drain(state: CredentialState) {
    const now = this.now();
    this.restoreConcurrency(state, now);
    this.expireBlocks(state, now);
    for (const waiter of [...state.waiters]) {
      // Quem esperava na fila é revalidado: um bloqueio surgido enquanto
      // aguardava recusa a requisição sem chamada de rede (fila não sonda).
      const block = this.activeBlock(state, waiter.route, now);
      const refusal = block
        ? this.blockError(state, block)
        : waiter.lane === 'background'
          ? this.quotaReserveError(state, now)
          : undefined;
      if (refusal) {
        state.waiters = state.waiters.filter((w) => w !== waiter);
        clearTimeout(waiter.timer);
        state.suppressed++;
        waiter.reject(refusal);
        continue;
      }
      if (!this.canAdmit(state, waiter.lane, waiter.isGet)) continue;
      state.waiters = state.waiters.filter((w) => w !== waiter);
      clearTimeout(waiter.timer);
      // Reserva o slot antes de resolver para evitar corrida com novos pedidos.
      this.occupy(state, waiter.lane, waiter.isGet);
      waiter.resolve();
    }
  }

  private restoreConcurrency(state: CredentialState, now: number) {
    if (state.getLimit < this.config.maxConcurrentGet && now >= state.getLimitStepAt) {
      state.getLimit++;
      state.getLimitStepAt = now + 15_000;
    }
  }

  private refillTokens(state: CredentialState, now: number) {
    const rpm = Math.max(1, this.config.backgroundRequestsPerMinute);
    const elapsed = Math.max(0, now - state.tokensUpdatedAt);
    state.tokens = Math.min(rpm, state.tokens + (elapsed * rpm) / 60_000);
    state.tokensUpdatedAt = now;
  }

  private localQuotaUsage(state: CredentialState, now: number): number {
    if (!state.windowStartedAt || now - state.windowStartedAt >= TWELVE_HOURS) return 0;
    return state.windowCount / Math.max(1, this.config.quotaPer12h);
  }

  private activeBlock(state: CredentialState, route: string, now: number): Block | undefined {
    if (state.accountBlock && state.accountBlock.until > now) return state.accountBlock;
    const endpoint = state.endpointBlocks.get(route);
    return endpoint && endpoint.until > now ? endpoint : undefined;
  }

  private expireBlocks(state: CredentialState, now: number) {
    if (state.accountBlock && state.accountBlock.until <= now) {
      this.logger.log(
        `Asaas account cooldown elapsed credential=${state.label} kind=${state.accountBlock.kind} suppressedRequests=${state.suppressed}`,
      );
      state.accountBlock = undefined;
      state.suppressed = 0;
    }
    for (const [route, block] of state.endpointBlocks) {
      if (block.until <= now) state.endpointBlocks.delete(route);
    }
  }

  /** Bloqueios sobrepostos nunca encurtam prazo nem perdem o prazo do provedor. */
  private mergeBlock(existing: Block | undefined, block: Block): Block {
    if (!existing) return block;
    return {
      since: Math.min(existing.since, block.since),
      until: Math.max(existing.until, block.until),
      notBefore: Math.max(existing.notBefore, block.notBefore),
      kind: block.until >= existing.until ? block.kind : existing.kind,
    };
  }

  private setAccountBlock(state: CredentialState, block: Block) {
    const isNew = !state.accountBlock;
    state.accountBlock = this.mergeBlock(state.accountBlock, block);
    if (isNew) {
      this.logger.warn(
        `Asaas account cooldown kind=${block.kind} credential=${state.label} pausedUntil=${new Date(block.until).toISOString()} source=${block.notBefore ? 'provider' : 'backoff'}`,
      );
    }
  }

  private setEndpointBlock(state: CredentialState, route: string, block: Block) {
    const existing = state.endpointBlocks.get(route);
    state.endpointBlocks.set(route, this.mergeBlock(existing, block));
    if (!existing) {
      this.logger.warn(
        `Asaas rate limit kind=${block.kind} credential=${state.label} route=${route} pausedUntil=${new Date(block.until).toISOString()} source=${block.notBefore ? 'provider' : 'backoff'}`,
      );
    }
  }

  private blockError(state: CredentialState, block: Block): LocalThrottleError {
    return new LocalThrottleError(
      block === state.accountBlock ? 'ACCOUNT_COOLDOWN' : 'ENDPOINT_COOLDOWN',
      block.until,
    );
  }

  /** Reserva de cota para fluxos críticos (só a faixa background respeita). */
  private quotaReserveError(state: CredentialState, now: number): LocalThrottleError | undefined {
    const rl = state.rateLimit;
    if (
      rl?.remaining !== undefined &&
      rl.resetAt !== undefined &&
      rl.resetAt > now &&
      rl.remaining <= Math.max(1, Math.floor((rl.limit ?? 0) * 0.1))
    ) {
      return new LocalThrottleError('QUOTA_RESERVE', rl.resetAt);
    }
    if (this.localQuotaUsage(state, now) >= 0.6) {
      // Reserva 40% da cota local estimada para fluxos críticos.
      return new LocalThrottleError('QUOTA_RESERVE', state.windowStartedAt + TWELVE_HOURS);
    }
    return undefined;
  }

  /** Backoff exponencial com jitter de ±20%. */
  private backoff(attempt: number, baseMs: number, capMs: number): number {
    const raw = Math.min(capMs, baseMs * 2 ** Math.max(0, attempt - 1));
    return Math.round(raw * (0.8 + this.random() * 0.4));
  }
}
