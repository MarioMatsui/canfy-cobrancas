import { EventEmitter } from 'node:events';
import { requestTelemetry, resolveRequestId, slowRequestThresholdMs } from './request-telemetry';

function fakeResponse() {
  const headers: Record<string, string> = {};
  const res = new EventEmitter() as EventEmitter & Record<string, any>;
  res.headersSent = false;
  res.statusCode = 200;
  res.setHeader = (name: string, value: string) => { headers[name.toLowerCase()] = String(value); };
  res.writeHead = jest.fn(function writeHead(this: unknown) { res.headersSent = true; return res; });
  return { res, headers };
}

const run = (url: string, reqExtra: Record<string, unknown> = {}, options: Parameters<typeof requestTelemetry>[0] = {}) => {
  const { res, headers } = fakeResponse();
  const req = { method: 'GET', originalUrl: url, url, headers: {}, ...reqExtra } as any;
  const next = jest.fn();
  requestTelemetry(options)(req, res as any, next);
  expect(next).toHaveBeenCalledTimes(1);
  return { req, res, headers };
};

describe('resolveRequestId', () => {
  it('reaproveita um identificador opaco válido', () => {
    expect(resolveRequestId('abcDEF12_-34')).toBe('abcDEF12_-34');
    expect(resolveRequestId('3f0c1d5e-6a7b-4c8d-9e0f-112233445566')).toBe('3f0c1d5e-6a7b-4c8d-9e0f-112233445566');
  });

  it.each([undefined, '', 'curto', 'a'.repeat(65), 'com espaço 123', 'linha\nnova-12345', ['a1234567', 'b1234567'], '<script>12345'])(
    'gera um novo quando o cabeçalho é ausente ou inválido (%p)',
    value => {
      const id = resolveRequestId(value as any);
      expect(id).toMatch(/^[0-9a-f-]{36}$/);
      expect(id).not.toBe(value);
    },
  );
});

describe('slowRequestThresholdMs', () => {
  it('padrão 1500 ms; 0 desliga; inválido volta ao padrão', () => {
    expect(slowRequestThresholdMs({})).toBe(1500);
    expect(slowRequestThresholdMs({ SLOW_REQUEST_LOG_MS: '0' })).toBe(0);
    expect(slowRequestThresholdMs({ SLOW_REQUEST_LOG_MS: '800' })).toBe(800);
    expect(slowRequestThresholdMs({ SLOW_REQUEST_LOG_MS: 'abc' })).toBe(1500);
    expect(slowRequestThresholdMs({ SLOW_REQUEST_LOG_MS: '-1' })).toBe(1500);
  });
});

describe('requestTelemetry', () => {
  it('devolve X-Request-Id em toda resposta e o expõe na requisição', () => {
    const { req, headers } = run('/api/charges', { headers: { 'x-request-id': 'msgdesk-req-0001' } });
    expect(headers['x-request-id']).toBe('msgdesk-req-0001');
    expect(req.requestId).toBe('msgdesk-req-0001');
  });

  it('Server-Timing somente na API de integração, medido até o envio dos cabeçalhos', () => {
    let clock = 1000;
    const integration = run('/api/integrations/v1/catalog/products?page=1', {}, { now: () => clock });
    clock = 1234.56;
    integration.res.writeHead(200);
    expect(integration.headers['server-timing']).toBe('app;dur=234.6');

    const publicRoute = run('/api/public/charges/tok_secreto', {}, { now: () => clock });
    publicRoute.res.writeHead(200);
    expect(publicRoute.headers['server-timing']).toBeUndefined();
  });

  it('registra requisição lenta só com método, padrão da rota, status, duração e request id', () => {
    let clock = 0;
    const logger = { warn: jest.fn() };
    const { res } = run(
      '/api/public/charges/tok_SEGREDO123?cpf=12345678900',
      { method: 'POST', headers: { 'x-request-id': 'req-12345678', authorization: 'Bearer SEGREDO' }, route: { path: '/api/public/charges/:token' }, body: { cpf: '12345678900' } },
      { slowMs: 1000, logger, now: () => clock },
    );
    clock = 2500;
    res.statusCode = 201;
    res.emit('finish');
    expect(logger.warn).toHaveBeenCalledTimes(1);
    const line = logger.warn.mock.calls[0][0] as string;
    expect(line).toBe('requisição lenta method=POST route=/api/public/charges/:token status=201 duration_ms=2500 request_id=req-12345678');
    expect(line).not.toMatch(/SEGREDO|12345678900|cpf/);
  });

  it('não registra requisição rápida nem quando o registro está desligado', () => {
    let clock = 0;
    const logger = { warn: jest.fn() };
    const fast = run('/api/charges', {}, { slowMs: 1000, logger, now: () => clock });
    clock = 999;
    fast.res.emit('finish');
    const off = run('/api/charges', {}, { slowMs: 0, logger, now: () => clock });
    clock = 99_999;
    off.res.emit('finish');
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('rota não mapeada (404) nunca registra a URL', () => {
    let clock = 0;
    const logger = { warn: jest.fn() };
    const { res } = run('/api/qualquer/coisa/secreta', {}, { slowMs: 1, logger, now: () => clock });
    clock = 10;
    res.statusCode = 404;
    res.emit('finish');
    expect(logger.warn.mock.calls[0][0]).toContain('route=rota-não-mapeada');
    expect(logger.warn.mock.calls[0][0]).not.toContain('secreta');
  });
});
