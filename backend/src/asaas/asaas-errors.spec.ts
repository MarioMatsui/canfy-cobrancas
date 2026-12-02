import {
  classifyFinancialRestriction,
  classifyHttpFailure,
  extractProviderMessages,
  extractWalletIds,
  normalizeRoute,
  parseRateLimitHeaders,
  parseRetryAfterMs,
  sanitizeProviderDescription,
} from './asaas-errors';

const headers = (values: Record<string, string>) => new Headers(values);

describe('asaas-errors', () => {
  describe('classifyHttpFailure', () => {
    it.each([
      [400, 'VALIDATION'],
      [401, 'AUTH'],
      [403, 'AUTH'],
      [404, 'NOT_FOUND'],
      [500, 'PROVIDER_UNAVAILABLE'],
      [502, 'PROVIDER_UNAVAILABLE'],
      [503, 'PROVIDER_UNAVAILABLE'],
    ])('HTTP %s -> %s', (status, kind) => {
      expect(classifyHttpFailure(status, [], undefined).kind).toBe(kind);
    });

    it('403 com Retry-After é bloqueio temporário', () => {
      expect(classifyHttpFailure(403, [], 60_000).kind).toBe('TEMPORARY_BLOCK');
    });

    it.each([
      ['Limite de requisições concorrentes atingido: 50', 'RATE_LIMIT_CONCURRENCY'],
      ['Cota de requisições das últimas 12 horas excedida.', 'RATE_LIMIT_QUOTA'],
      ['Seu acesso foi temporariamente bloqueado por excesso de requisições', 'RATE_LIMIT_ENDPOINT'],
      ['Too many requests', 'RATE_LIMIT_UNKNOWN'],
    ])('429 "%s" -> %s', (description, kind) => {
      const messages = extractProviderMessages({ errors: [{ code: null, description }] });
      expect(classifyHttpFailure(429, messages, undefined).kind).toBe(kind);
    });

    it('429 sem corpo é RATE_LIMIT_UNKNOWN', () => {
      expect(classifyHttpFailure(429, [], undefined).kind).toBe('RATE_LIMIT_UNKNOWN');
    });
  });

  describe('classifyFinancialRestriction', () => {
    it('identifica wallet bloqueada para split', () => {
      const messages = extractProviderMessages({
        errors: [
          {
            code: 'invalid_action',
            description:
              'A wallet [3f1c2d4e-1111-2222-3333-444455556666] está bloqueada para receber split.',
          },
        ],
      });
      expect(classifyHttpFailure(400, messages, undefined)).toEqual({
        kind: 'FINANCIAL_RESTRICTION',
        financialRestriction: 'SPLIT_WALLET_BLOCKED',
      });
      expect(extractWalletIds(messages)).toEqual(['3f1c2d4e-1111-2222-3333-444455556666']);
    });

    it('identifica subconta não apta a receber valores', () => {
      expect(
        classifyFinancialRestriction([
          { code: 'invalid_action', description: 'A subconta não está apta a receber valores.' },
        ]),
      ).toBe('SPLIT_WALLET_UNABLE_TO_RECEIVE');
    });

    it('identifica split não habilitado', () => {
      expect(
        classifyFinancialRestriction([
          { code: 'invalid_action', description: 'O Split de pagamentos não está habilitado na sua conta.' },
        ]),
      ).toBe('SPLIT_NOT_ENABLED');
    });

    it('invalid_action genérico não é restrição financeira', () => {
      expect(
        classifyHttpFailure(400, [{ code: 'invalid_action', description: 'Ação inválida.' }], undefined)
          .kind,
      ).toBe('VALIDATION');
    });

    it('ignora códigos que não sejam invalid_action', () => {
      expect(
        classifyFinancialRestriction([
          { code: 'invalid_value', description: 'wallet bloqueada para split' },
        ]),
      ).toBeUndefined();
    });
  });

  it('sanitiza e-mails e números longos e preserva UUID', () => {
    const value = sanitizeProviderDescription(
      'Cliente joao@example.com CPF 123.456.789-01 wallet 3f1c2d4e-1111-2222-3333-444455556666',
    );
    expect(value).not.toContain('joao@example.com');
    expect(value).not.toContain('123.456.789-01');
    expect(value).toContain('3f1c2d4e-1111-2222-3333-444455556666');
  });

  it('lê headers RateLimit-* e tolera ausência', () => {
    expect(parseRateLimitHeaders(undefined)).toBeUndefined();
    expect(parseRateLimitHeaders(headers({}))).toBeUndefined();
    expect(
      parseRateLimitHeaders(
        headers({ 'RateLimit-Limit': '25000', 'RateLimit-Remaining': '10', 'RateLimit-Reset': '120' }),
      ),
    ).toEqual({ limit: 25000, remaining: 10, resetSeconds: 120 });
    expect(parseRateLimitHeaders(headers({ 'RateLimit-Remaining': 'abc' }))).toBeUndefined();
  });

  it('lê Retry-After em segundos e data HTTP', () => {
    expect(parseRetryAfterMs(headers({ 'Retry-After': '30' }))).toBe(30_000);
    const now = Date.parse('2026-12-01T10:00:00Z');
    expect(
      parseRetryAfterMs(headers({ 'Retry-After': 'Tue, 01 Dec 2026 10:01:00 GMT' }), now),
    ).toBe(60_000);
    expect(parseRetryAfterMs(headers({}))).toBeUndefined();
  });

  it('normaliza rotas sem ids e sem query string', () => {
    expect(normalizeRoute('/payments/pay_123/pixQrCode')).toBe('/payments/:id/pixQrCode');
    expect(normalizeRoute('/payments?status=PENDING&customer=cus_1')).toBe('/payments');
    expect(normalizeRoute('/installments/abc/payments')).toBe('/installments/:id/payments');
    expect(normalizeRoute('/payments/splits/paid?paymentId=x')).toBe('/payments/splits/paid');
  });
});
