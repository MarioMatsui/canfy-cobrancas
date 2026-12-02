import { Injectable, HttpException, HttpStatus, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHash } from 'node:crypto';
import {
  AsaasErrorDetails,
  AsaasErrorKind,
  RATE_LIMIT_KINDS,
  TRANSIENT_KINDS,
  classifyHttpFailure,
  extractProviderMessages,
  extractWalletIds,
  normalizeRoute,
  parseRateLimitHeaders,
  parseRetryAfterMs,
  rawBodyMessage,
} from './asaas-errors';
import { AsaasMetrics } from './asaas-metrics';
import {
  AsaasRateGovernor,
  DEFAULT_GOVERNOR_CONFIG,
  GovernorConfig,
  LocalThrottleError,
} from './asaas-rate-governor';
import {
  AsaasLane,
  currentAsaasLane,
  runInAsaasLane,
} from './asaas-request-context';

function defaultKind(providerStatus: number | undefined): AsaasErrorKind {
  return providerStatus === undefined
    ? 'NETWORK'
    : classifyHttpFailure(providerStatus, [], undefined).kind;
}

export class AsaasApiException extends HttpException {
  /**
   * Diagnóstico interno (não faz parte do corpo HTTP). O corpo e o status da
   * resposta continuam exatamente os mesmos para preservar os contratos.
   */
  readonly details: AsaasErrorDetails;

  constructor(
    readonly providerStatus: number | undefined,
    readonly errorCodes: string[] = [],
    details?: AsaasErrorDetails,
  ) {
    super(
      {
        message: 'Erro na comunicação com o Asaas',
        ...(providerStatus !== undefined ? { providerStatus } : {}),
        ...(errorCodes.length > 0 ? { providerErrorCodes: errorCodes } : {}),
      },
      providerStatus !== undefined && providerStatus < 500
        ? HttpStatus.BAD_REQUEST
        : HttpStatus.BAD_GATEWAY,
    );
    this.details = details ?? { kind: defaultKind(providerStatus) };
  }

  get kind(): AsaasErrorKind {
    return this.details.kind;
  }

  /** Escrita cujo efeito no Asaas é desconhecido: consultar antes de repetir. */
  get outcomeUnknown(): boolean {
    return this.details.outcomeUnknown === true;
  }

  get isRateLimited(): boolean {
    return RATE_LIMIT_KINDS.has(this.details.kind);
  }

  get isTransient(): boolean {
    return TRANSIENT_KINDS.has(this.details.kind);
  }
}

function positiveInt(raw: string | undefined, fallback: number): number {
  const value = Number(raw);
  return Number.isFinite(value) && value >= 1 ? Math.floor(value) : fallback;
}

type Credential = { key: string; fingerprint: string; label: string };

@Injectable()
export class AsaasService {
  private readonly logger = new Logger(AsaasService.name);
  private readonly apiUrl: string;
  private readonly apiKey: string;
  private readonly requestTimeoutMs: number;
  private readonly mainCredential: Credential;
  readonly governor: AsaasRateGovernor;
  readonly metrics = new AsaasMetrics();

  constructor(private configService: ConfigService) {
    this.apiUrl = this.configService.getOrThrow<string>('ASAAS_API_URL');
    this.apiKey = this.configService.getOrThrow<string>('ASAAS_API_KEY');
    const configuredTimeout = Number(
      this.configService.get<string>('ASAAS_REQUEST_TIMEOUT_MS', '15000'),
    );
    this.requestTimeoutMs =
      Number.isFinite(configuredTimeout) && configuredTimeout > 0
        ? configuredTimeout
        : 15_000;

    const read = (key: string) => {
      const value = this.configService.get<string | number>(key);
      return value === undefined || value === null ? undefined : String(value);
    };
    const config: GovernorConfig = {
      ...DEFAULT_GOVERNOR_CONFIG,
      // A documentação permite 50 GET simultâneos; o padrão local fica bem abaixo.
      maxConcurrentGet: Math.min(
        50,
        positiveInt(read('ASAAS_MAX_CONCURRENT_GET'), DEFAULT_GOVERNOR_CONFIG.maxConcurrentGet),
      ),
      backgroundConcurrency: positiveInt(
        read('ASAAS_BACKGROUND_CONCURRENCY'),
        DEFAULT_GOVERNOR_CONFIG.backgroundConcurrency,
      ),
      backgroundRequestsPerMinute: positiveInt(
        read('ASAAS_BACKGROUND_RPM'),
        DEFAULT_GOVERNOR_CONFIG.backgroundRequestsPerMinute,
      ),
      quotaPer12h: positiveInt(read('ASAAS_QUOTA_PER_12H'), DEFAULT_GOVERNOR_CONFIG.quotaPer12h),
    };
    this.governor = new AsaasRateGovernor(config);
    this.mainCredential = this.credential(this.apiKey);
  }

  /** Executa `fn` com a prioridade indicada para todas as chamadas ao Asaas. */
  runInLane<T>(lane: AsaasLane, fn: () => Promise<T>, operation?: string): Promise<T> {
    return runInAsaasLane(lane, fn, operation);
  }

  /** Requisições que a faixa background ainda pode fazer agora na conta principal. */
  backgroundBudget(): number {
    return this.governor.backgroundBudget(
      this.mainCredential.fingerprint,
      this.mainCredential.label,
    );
  }

  /** Fim do cooldown da conta principal (0 quando livre). */
  cooldownUntil(path?: string): number {
    return this.governor.cooldownUntil(
      this.mainCredential.fingerprint,
      this.mainCredential.label,
      path ? normalizeRoute(path) : undefined,
    );
  }

  opsSnapshot() {
    return {
      governor: this.governor.snapshot(),
      metrics: this.metrics.snapshot(),
    };
  }

  private credential(key: string): Credential {
    const fingerprint = createHash('sha256').update(key).digest('hex').slice(0, 16);
    const isMain = this.mainCredential
      ? fingerprint === this.mainCredential.fingerprint
      : key === this.apiKey;
    return {
      key,
      fingerprint,
      label: isMain ? 'main' : 'subaccount:' + fingerprint.slice(0, 8),
    };
  }

  private extractErrorCodes(error: unknown): string[] {
    if (!error || typeof error !== 'object') return [];

    const errors = (error as { errors?: unknown }).errors;
    if (!Array.isArray(errors)) return [];

    const codes = errors
      .map((entry) => {
        if (!entry || typeof entry !== 'object') return null;
        const code = (entry as { code?: unknown }).code;
        if (typeof code !== 'string') return null;

        const sanitized = code
          .trim()
          .toLowerCase()
          .replace(/[^a-z0-9._-]+/g, '_')
          .slice(0, 80);

        return sanitized || null;
      })
      .filter((code): code is string => Boolean(code));

    return [...new Set(codes)].slice(0, 5);
  }

  private timeoutFor(method: string, path: string): number {
    return method === 'DELETE' && /^\/installments\/[^/]+\/payments$/.test(path)
      ? Math.max(this.requestTimeoutMs, 65_000)
      : this.requestTimeoutMs;
  }

  private async readText(response: Response): Promise<string> {
    try {
      return typeof response.text === 'function' ? (await response.text()) ?? '' : '';
    } catch {
      return '';
    }
  }

  private async execute<T>(
    method: string,
    path: string,
    credential: Credential,
    headers: Record<string, string>,
    body: unknown,
  ): Promise<T> {
    const upperMethod = method.toUpperCase();
    const route = normalizeRoute(path);
    const lane = currentAsaasLane();
    const isWrite = upperMethod !== 'GET';

    let release: () => void;
    try {
      release = await this.governor.acquire(
        credential.fingerprint,
        credential.label,
        lane,
        upperMethod,
        route,
      );
    } catch (error) {
      if (error instanceof LocalThrottleError) {
        this.metrics.localThrottled(lane);
        this.logger.debug(
          `Asaas request not sent (local throttle ${error.reason}) method=${upperMethod} route=${route} lane=${lane}`,
        );
        throw new AsaasApiException(undefined, [], {
          kind: 'LOCAL_THROTTLED',
          method: upperMethod,
          route,
          retryAfterMs: Math.max(0, error.retryAt - Date.now()),
        });
      }
      throw error;
    }

    const options: RequestInit = { method, headers };
    if (body !== undefined && (method === 'POST' || method === 'PUT')) {
      options.body = JSON.stringify(body);
    }

    const startedAt = Date.now();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutFor(method, path));
    try {
      let response: Response;
      try {
        response = await fetch(this.apiUrl + path, { ...options, signal: controller.signal });
      } catch {
        const kind: AsaasErrorKind = controller.signal.aborted ? 'TIMEOUT' : 'NETWORK';
        const durationMs = Date.now() - startedAt;
        this.governor.record(credential.fingerprint, credential.label, route, { ok: false, kind }, startedAt);
        this.metrics.observe(upperMethod, route, durationMs, { ok: false, kind });
        this.logger.error(
          'Falha de rede ou timeout na comunicação com o Asaas.' +
            ` kind=${kind} method=${upperMethod} route=${route} lane=${lane} durationMs=${durationMs}` +
            (isWrite ? ' outcome=UNKNOWN' : ''),
        );
        throw new AsaasApiException(undefined, [], {
          kind,
          method: upperMethod,
          route,
          outcomeUnknown: isWrite,
        });
      }

      const rateLimit = parseRateLimitHeaders(response.headers);

      if (!response.ok) {
        const text = await this.readText(response);
        let parsed: unknown;
        try {
          parsed = text ? JSON.parse(text) : {};
        } catch {
          parsed = undefined;
        }
        const messages =
          parsed !== undefined ? extractProviderMessages(parsed) : rawBodyMessage(text);
        const retryAfterMs = parseRetryAfterMs(response.headers);
        const { kind, financialRestriction } = classifyHttpFailure(
          response.status,
          messages,
          retryAfterMs,
        );
        const codes = this.extractErrorCodes(parsed);
        const walletIds = financialRestriction ? extractWalletIds(messages) : [];
        const durationMs = Date.now() - startedAt;

        // Recusas de negócio (400/404) provam que a conta não está limitada.
        const acceptedByLimiter =
          kind === 'VALIDATION' || kind === 'NOT_FOUND' || kind === 'FINANCIAL_RESTRICTION';
        this.governor.record(credential.fingerprint, credential.label, route, {
          ok: acceptedByLimiter,
          kind,
          rateLimit,
          retryAfterMs,
        }, startedAt);
        this.metrics.observe(upperMethod, route, durationMs, {
          ok: false,
          kind,
          status: response.status,
        });

        const outcomeUnknown = isWrite && kind === 'PROVIDER_UNAVAILABLE';
        const summary =
          'Asaas API error: HTTP ' +
          response.status +
          (codes.length > 0 ? ' codes=' + codes.join(',') : '') +
          ` kind=${kind} method=${upperMethod} route=${route} lane=${lane} durationMs=${durationMs}` +
          (financialRestriction ? ` restriction=${financialRestriction}` : '') +
          (walletIds.length > 0
            ? ' wallets=' + walletIds.map((id) => id.slice(0, 8) + '…').join(',')
            : '') +
          (outcomeUnknown ? ' outcome=UNKNOWN' : '');
        if (RATE_LIMIT_KINDS.has(kind)) {
          // Transições de bloqueio são registradas pelo governador uma única vez.
          this.logger.debug(summary);
        } else {
          this.logger.error(summary);
        }

        throw new AsaasApiException(response.status, codes, {
          kind,
          method: upperMethod,
          route,
          outcomeUnknown,
          rateLimit,
          retryAfterMs,
          providerMessages: messages,
          financialRestriction,
          walletIds,
        });
      }

      this.governor.record(credential.fingerprint, credential.label, route, {
        ok: true,
        rateLimit,
      }, startedAt);

      if (response.status === 204) {
        this.metrics.observe(upperMethod, route, Date.now() - startedAt, { ok: true });
        return undefined as T;
      }
      const text = await this.readText(response);
      if (!text) {
        this.metrics.observe(upperMethod, route, Date.now() - startedAt, { ok: true });
        return undefined as T;
      }
      try {
        const parsed = JSON.parse(text) as T;
        this.metrics.observe(upperMethod, route, Date.now() - startedAt, { ok: true });
        return parsed;
      } catch {
        const durationMs = Date.now() - startedAt;
        this.metrics.observe(upperMethod, route, durationMs, {
          ok: false,
          kind: 'INVALID_RESPONSE',
          status: response.status,
        });
        this.logger.error(
          `Asaas API error: invalid response body HTTP ${response.status} kind=INVALID_RESPONSE method=${upperMethod} route=${route} lane=${lane} durationMs=${durationMs}` +
            (isWrite ? ' outcome=UNKNOWN' : ''),
        );
        throw new AsaasApiException(undefined, [], {
          kind: 'INVALID_RESPONSE',
          method: upperMethod,
          route,
          outcomeUnknown: isWrite,
        });
      }
    } finally {
      clearTimeout(timer);
      release();
    }
  }

  async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    this.logger.debug(method + ' request to Asaas API');
    return this.execute<T>(
      method,
      path,
      this.mainCredential,
      {
        'Content-Type': 'application/json',
        'User-Agent': 'canfy-app/1.0',
        access_token: this.apiKey,
      },
      body,
    );
  }

  async get<T>(path: string): Promise<T> {
    return this.request<T>('GET', path);
  }

  async post<T>(path: string, body?: unknown): Promise<T> {
    return this.request<T>('POST', path, body);
  }

  async put<T>(path: string, body: unknown): Promise<T> {
    return this.request<T>('PUT', path, body);
  }

  async delete<T>(path: string): Promise<T> {
    return this.request<T>('DELETE', path);
  }

  async requestWithApiKey<T>(
    method: string,
    path: string,
    apiKey: string,
    body?: unknown,
  ): Promise<T> {
    this.logger.debug(method + ' request to Asaas API (custom credential)');
    return this.execute<T>(
      method,
      path,
      this.credential(apiKey),
      {
        'Content-Type': 'application/json',
        access_token: apiKey,
      },
      body,
    );
  }
}
