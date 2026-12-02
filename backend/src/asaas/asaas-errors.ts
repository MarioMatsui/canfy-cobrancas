/**
 * Classificação interna dos erros do Asaas.
 *
 * Fonte das regras (docs.asaas.com, lidas em 2026-12):
 * - reference/rate-e-quota-limit: 429 para concorrência (50 GET simultâneos),
 *   cota (25.000 req/12h) e rate limit por endpoint. O tipo só é identificável
 *   pela mensagem do corpo; os headers RateLimit-* não dizem qual limite foi
 *   atingido. Retry-After NÃO é enviado em 429, apenas em 403 de bloqueio
 *   temporário.
 * - docs/split-de-pagamentos e docs/faq-periodo-de-avaliacao: `invalid_action`
 *   também cobre Split não habilitado e subconta não apta a receber valores.
 *
 * A classificação é usada apenas internamente (logs, métricas, agendamento,
 * diagnóstico). O corpo HTTP exposto aos consumidores da API não muda.
 */

export type AsaasErrorKind =
  | 'VALIDATION'
  | 'FINANCIAL_RESTRICTION'
  | 'AUTH'
  | 'TEMPORARY_BLOCK'
  | 'NOT_FOUND'
  | 'RATE_LIMIT_CONCURRENCY'
  | 'RATE_LIMIT_QUOTA'
  | 'RATE_LIMIT_ENDPOINT'
  | 'RATE_LIMIT_UNKNOWN'
  | 'PROVIDER_UNAVAILABLE'
  | 'TIMEOUT'
  | 'NETWORK'
  | 'INVALID_RESPONSE'
  /** Recusado localmente pelo governador: a requisição nunca foi enviada. */
  | 'LOCAL_THROTTLED';

export type FinancialRestrictionType =
  | 'SPLIT_WALLET_BLOCKED'
  | 'SPLIT_WALLET_UNABLE_TO_RECEIVE'
  | 'SPLIT_NOT_ENABLED';

export type ProviderMessage = { code: string | null; description: string };

export type RateLimitSnapshot = {
  limit?: number;
  remaining?: number;
  /** Segundos até a liberação (RateLimit-Reset). */
  resetSeconds?: number;
};

export type AsaasErrorDetails = {
  kind: AsaasErrorKind;
  method?: string;
  route?: string;
  /**
   * Escrita (POST/PUT/DELETE) cujo resultado no Asaas é desconhecido:
   * timeout, falha de rede, 5xx ou resposta ilegível. Nunca repetir
   * automaticamente; consultar antes de qualquer nova tentativa.
   */
  outcomeUnknown?: boolean;
  rateLimit?: RateLimitSnapshot;
  retryAfterMs?: number;
  providerMessages?: ProviderMessage[];
  financialRestriction?: FinancialRestrictionType;
  /** walletIds citados nas mensagens do provedor (UUIDs). */
  walletIds?: string[];
};

export const RATE_LIMIT_KINDS: ReadonlySet<AsaasErrorKind> = new Set([
  'RATE_LIMIT_CONCURRENCY',
  'RATE_LIMIT_QUOTA',
  'RATE_LIMIT_ENDPOINT',
  'RATE_LIMIT_UNKNOWN',
  'TEMPORARY_BLOCK',
  'LOCAL_THROTTLED',
]);

/** Falhas que podem desaparecer sozinhas; vale reagendar a operação. */
export const TRANSIENT_KINDS: ReadonlySet<AsaasErrorKind> = new Set([
  ...RATE_LIMIT_KINDS,
  'PROVIDER_UNAVAILABLE',
  'TIMEOUT',
  'NETWORK',
  'INVALID_RESPONSE',
]);

const UUID_RE =
  /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

/**
 * Remove dados potencialmente pessoais das mensagens do provedor antes de
 * mantê-las em memória/logs: e-mails e sequências numéricas longas (CPF,
 * telefone, cartão). UUIDs (walletIds) são preservados para diagnóstico.
 */
export function sanitizeProviderDescription(value: string): string {
  const uuids: string[] = [];
  const protectedText = value.replace(UUID_RE, (match) => {
    uuids.push(match);
    return `\u0000${uuids.length - 1}\u0000`;
  });
  const masked = protectedText
    .replace(/[^\s@]+@[^\s@]+\.[^\s@]+/g, '[email]')
    .replace(/\d[\d.\-/ ]{4,}\d/g, '[num]')
    .replace(/\u0000(\d+)\u0000/g, (_m, index: string) => uuids[Number(index)]);
  return masked.replace(/\s+/g, ' ').trim().slice(0, 300);
}

export function extractProviderMessages(body: unknown): ProviderMessage[] {
  if (!body || typeof body !== 'object') return [];
  const errors = (body as { errors?: unknown }).errors;
  if (!Array.isArray(errors)) {
    const message = (body as { message?: unknown }).message;
    return typeof message === 'string' && message.trim()
      ? [{ code: null, description: sanitizeProviderDescription(message) }]
      : [];
  }
  return errors
    .filter((entry): entry is Record<string, unknown> => !!entry && typeof entry === 'object')
    .map((entry) => ({
      code: typeof entry.code === 'string' ? entry.code.trim().toLowerCase().slice(0, 80) : null,
      description:
        typeof entry.description === 'string'
          ? sanitizeProviderDescription(entry.description)
          : '',
    }))
    .slice(0, 5);
}

/** Texto bruto (não JSON) do corpo de erro, quando existir. */
export function rawBodyMessage(text: string): ProviderMessage[] {
  const trimmed = text.trim();
  return trimmed ? [{ code: null, description: sanitizeProviderDescription(trimmed) }] : [];
}

function normalized(text: string): string {
  return text
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase();
}

export function classifyRateLimit(messages: ProviderMessage[]): AsaasErrorKind {
  const text = normalized(messages.map((m) => m.description).join(' '));
  if (text.includes('requisicoes concorrentes') || text.includes('concurrent')) {
    return 'RATE_LIMIT_CONCURRENCY';
  }
  if (text.includes('cota de requisicoes') || text.includes('quota')) {
    return 'RATE_LIMIT_QUOTA';
  }
  if (text.includes('temporariamente bloqueado') || text.includes('temporarily blocked')) {
    return 'RATE_LIMIT_ENDPOINT';
  }
  return 'RATE_LIMIT_UNKNOWN';
}

/**
 * Identifica restrições financeiras somente quando a mensagem do provedor é
 * inequívoca. `invalid_action` sozinho NÃO significa carteira bloqueada.
 */
export function classifyFinancialRestriction(
  messages: ProviderMessage[],
): FinancialRestrictionType | undefined {
  for (const message of messages) {
    if (message.code !== null && message.code !== 'invalid_action') continue;
    const text = normalized(message.description);
    if (/split/.test(text) && /wallet|carteira/.test(text) && /bloquead/.test(text)) {
      return 'SPLIT_WALLET_BLOCKED';
    }
    if (/nao esta apta a receber|unable to receive/.test(text)) {
      return 'SPLIT_WALLET_UNABLE_TO_RECEIVE';
    }
    if (/split/.test(text) && /habilit/.test(text)) {
      return 'SPLIT_NOT_ENABLED';
    }
  }
  return undefined;
}

export function extractWalletIds(messages: ProviderMessage[]): string[] {
  const ids = new Set<string>();
  for (const message of messages) {
    for (const match of message.description.match(UUID_RE) ?? []) {
      ids.add(match.toLowerCase());
    }
  }
  return [...ids];
}

export function parseRateLimitHeaders(headers: Headers | undefined): RateLimitSnapshot | undefined {
  if (!headers || typeof headers.get !== 'function') return undefined;
  const read = (name: string) => {
    const raw = headers.get(name);
    if (raw === null || raw === undefined || raw.trim() === '') return undefined;
    const value = Number(raw);
    return Number.isFinite(value) && value >= 0 ? value : undefined;
  };
  const snapshot: RateLimitSnapshot = {
    limit: read('RateLimit-Limit'),
    remaining: read('RateLimit-Remaining'),
    resetSeconds: read('RateLimit-Reset'),
  };
  return snapshot.limit === undefined &&
    snapshot.remaining === undefined &&
    snapshot.resetSeconds === undefined
    ? undefined
    : snapshot;
}

/** Retry-After em segundos ou data HTTP (RFC 9110). */
export function parseRetryAfterMs(headers: Headers | undefined, now = Date.now()): number | undefined {
  if (!headers || typeof headers.get !== 'function') return undefined;
  const raw = headers.get('Retry-After');
  if (!raw) return undefined;
  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
  const date = Date.parse(raw);
  return Number.isFinite(date) ? Math.max(0, date - now) : undefined;
}

export function classifyHttpFailure(
  status: number,
  messages: ProviderMessage[],
  retryAfterMs: number | undefined,
): { kind: AsaasErrorKind; financialRestriction?: FinancialRestrictionType } {
  if (status === 429) return { kind: classifyRateLimit(messages) };
  if (status === 403 && retryAfterMs !== undefined) return { kind: 'TEMPORARY_BLOCK' };
  if (status === 401 || status === 403) return { kind: 'AUTH' };
  if (status === 404) return { kind: 'NOT_FOUND' };
  if (status >= 500) return { kind: 'PROVIDER_UNAVAILABLE' };
  const financialRestriction = classifyFinancialRestriction(messages);
  if (financialRestriction) return { kind: 'FINANCIAL_RESTRICTION', financialRestriction };
  return { kind: 'VALIDATION' };
}

const STATIC_SEGMENTS = new Set([
  'v3', 'payments', 'installments', 'pixqrcode', 'customers', 'accounts',
  'webhooks', 'myaccount', 'status', 'finance', 'balance', 'splits', 'paid',
  'received', 'resendactivationlink', 'commercialinfo', 'paymentlinks',
  'removebackoff', 'refund', 'identificationfield', 'billinginfo', 'wallets',
]);

/**
 * Rota sem query string e sem identificadores, para logs e métricas de
 * cardinalidade baixa (ex.: GET /payments/:id/pixQrCode).
 */
export function normalizeRoute(path: string): string {
  const [pathname] = path.split('?');
  return (
    '/' +
    pathname
      .split('/')
      .filter(Boolean)
      .map((segment) => (STATIC_SEGMENTS.has(segment.toLowerCase()) ? segment : ':id'))
      .join('/')
  );
}
