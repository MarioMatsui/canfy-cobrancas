import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AddressInfo } from 'node:net';
import { IncomingMessage, Server, ServerResponse, createServer } from 'node:http';
import { AsaasApiException, AsaasService } from '../asaas/asaas.service';

/**
 * AsaasService real (fetch, governador, classificação) contra um servidor
 * HTTP local que simula as respostas documentadas do Asaas. Nenhuma chamada
 * sai da máquina.
 */
type Handler = (req: IncomingMessage, res: ServerResponse) => void;

let server: Server;
let handler: Handler;
let requests: Array<{ method: string; url: string }> = [];
let baseUrl: string;

beforeAll(async () => {
  server = createServer((req, res) => {
    requests.push({ method: req.method ?? '', url: req.url ?? '' });
    handler(req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v3`;
});
afterAll(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});
beforeEach(() => {
  requests = [];
  for (const level of ['log', 'warn', 'error', 'debug'] as const) {
    jest.spyOn(Logger.prototype, level).mockImplementation(() => undefined);
  }
});
afterEach(() => jest.restoreAllMocks());

function service(env: Record<string, string> = {}) {
  const values: Record<string, string> = {
    ASAAS_API_URL: baseUrl,
    ASAAS_API_KEY: '$aact_test_not_a_real_key',
    ...env,
  };
  return new AsaasService({
    get: (key: string, fallback?: unknown) => values[key] ?? fallback,
    getOrThrow: (key: string) => values[key],
  } as unknown as ConfigService);
}

function json(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) {
  res.writeHead(status, { 'content-type': 'application/json', ...headers });
  res.end(JSON.stringify(body));
}

async function failure(promise: Promise<unknown>): Promise<AsaasApiException> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof AsaasApiException) return error;
    throw error;
  }
  throw new Error('esperava falha');
}

describe('AsaasService contra servidor HTTP local', () => {
  it('429 de cota com RateLimit-Reset: pausa o sync sem novas requisições e mantém a sonda crítica', async () => {
    handler = (_req, res) =>
      json(
        res,
        429,
        { errors: [{ code: 'too_many_requests', description: 'Cota de requisições das últimas 12 horas excedida' }] },
        { 'RateLimit-Limit': '25000', 'RateLimit-Remaining': '0', 'RateLimit-Reset': '600' },
      );
    const asaas = service();

    const first = await failure(asaas.runInLane('background', () => asaas.get('/payments/pay_1')));
    expect(first.kind).toBe('RATE_LIMIT_QUOTA');
    expect(first.getStatus()).toBe(400); // contrato HTTP preservado
    expect(asaas.cooldownUntil()).toBeGreaterThan(Date.now() + 500_000);

    const background = await failure(asaas.runInLane('background', () => asaas.get('/payments/pay_2')));
    const standard = await failure(asaas.runInLane('standard', () => asaas.get('/payments/pay_3')));
    expect(background.kind).toBe('LOCAL_THROTTLED');
    expect(standard.kind).toBe('LOCAL_THROTTLED');
    expect(requests).toHaveLength(1);

    // O provedor informou o prazo (RateLimit-Reset): nem o checkout (crítico)
    // envia requisições antes dele, nem leitura nem escrita.
    expect((await failure(asaas.get('/payments/pay_4'))).kind).toBe('LOCAL_THROTTLED');
    expect((await failure(asaas.post('/payments', { value: 1 }))).kind).toBe('LOCAL_THROTTLED');
    expect(requests).toHaveLength(1);
  });

  it('429 de cota sem prazo informado: no máximo uma sonda crítica (GET) por intervalo, nunca escrita', async () => {
    handler = (_req, res) =>
      json(res, 429, {
        errors: [{ code: 'too_many_requests', description: 'Cota de requisições das últimas 12 horas excedida' }],
      });
    const asaas = service();

    await failure(asaas.runInLane('background', () => asaas.get('/payments/pay_1')));
    expect((await failure(asaas.post('/payments', { value: 1 }))).kind).toBe('LOCAL_THROTTLED');
    expect((await failure(asaas.get('/payments/pay_2'))).kind).toBe('RATE_LIMIT_QUOTA'); // sonda
    expect((await failure(asaas.get('/payments/pay_3'))).kind).toBe('LOCAL_THROTTLED');
    expect(requests.map((r) => r.method)).toEqual(['GET', 'GET']);
  });

  it('resposta 200 de requisição enviada antes do 429 (fora de ordem) não libera o cooldown', async () => {
    handler = (req, res) => {
      if (req.url?.includes('/payments/slow')) {
        setTimeout(() => json(res, 200, { id: 'slow', status: 'PENDING' }), 300);
        return;
      }
      json(res, 429, {
        errors: [{ code: 'too_many_requests', description: 'Cota de requisições das últimas 12 horas excedida' }],
      });
    };
    const asaas = service();

    const slow = asaas.get('/payments/slow');
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect((await failure(asaas.get('/payments/pay_1'))).kind).toBe('RATE_LIMIT_QUOTA');
    await expect(slow).resolves.toMatchObject({ id: 'slow' });

    const after = await failure(asaas.runInLane('background', () => asaas.get('/payments/pay_2')));
    expect(after.kind).toBe('LOCAL_THROTTLED');
    expect(asaas.cooldownUntil()).toBeGreaterThan(Date.now());
    expect(requests).toHaveLength(2);
  });

  it('429 de concorrência reduz o semáforo de GET sem bloquear a conta', async () => {
    handler = (_req, res) =>
      json(res, 429, { errors: [{ code: null, description: 'Limite de requisições concorrentes atingido' }] });
    const asaas = service();

    const error = await failure(asaas.get('/payments/pay_1'));

    expect(error.kind).toBe('RATE_LIMIT_CONCURRENCY');
    const [state] = asaas.opsSnapshot().governor;
    expect(state.getConcurrencyLimit).toBeLessThan(8);
    expect(state.accountCooldownUntil).toBeNull();
  });

  it('403 de bloqueio temporário respeita Retry-After', async () => {
    handler = (_req, res) =>
      json(
        res,
        403,
        { errors: [{ code: null, description: 'Seu acesso foi temporariamente bloqueado' }] },
        { 'Retry-After': '120' },
      );
    const asaas = service();

    const error = await failure(asaas.get('/payments/pay_1'));

    expect(error.kind).toBe('TEMPORARY_BLOCK');
    const until = asaas.cooldownUntil();
    expect(until).toBeGreaterThan(Date.now() + 100_000);
    expect(until).toBeLessThanOrEqual(Date.now() + 121_000);
  });

  it('POST com timeout: resultado incerto e nenhuma repetição automática', async () => {
    handler = () => undefined; // nunca responde
    const asaas = service({ ASAAS_REQUEST_TIMEOUT_MS: '300' });

    const error = await failure(asaas.post('/payments', { value: 10 }));

    expect(error.kind).toBe('TIMEOUT');
    expect(error.outcomeUnknown).toBe(true);
    expect(requests.filter((request) => request.method === 'POST')).toHaveLength(1);
  });

  it('POST com 502 e corpo HTML: resultado incerto, status público inalterado (502)', async () => {
    handler = (_req, res) => {
      res.writeHead(502, { 'content-type': 'text/html' });
      res.end('<html>Bad Gateway</html>');
    };
    const asaas = service();

    const error = await failure(asaas.post('/payments', { value: 10 }));

    expect(error.kind).toBe('PROVIDER_UNAVAILABLE');
    expect(error.outcomeUnknown).toBe(true);
    expect(error.getStatus()).toBe(502);
    expect(requests).toHaveLength(1);
  });

  it('200 com JSON inválido vira INVALID_RESPONSE', async () => {
    handler = (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"id": ');
    };
    const asaas = service();

    const error = await failure(asaas.post('/payments', { value: 10 }));

    expect(error.kind).toBe('INVALID_RESPONSE');
    expect(error.outcomeUnknown).toBe(true);
  });

  it('wallet bloqueada: classificação financeira com a wallet citada, sem expor a chave', async () => {
    const wallet = '11111111-2222-4333-8444-555555555555';
    handler = (_req, res) =>
      json(res, 400, {
        errors: [{ code: 'invalid_action', description: `A wallet ${wallet} informada no split está bloqueada.` }],
      });
    const errorLog = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    const asaas = service();

    const error = await failure(asaas.post('/payments', { split: [{ walletId: wallet }] }));

    expect(error.kind).toBe('FINANCIAL_RESTRICTION');
    expect(error.details.financialRestriction).toBe('SPLIT_WALLET_BLOCKED');
    expect(error.details.walletIds).toEqual([wallet]);
    expect(error.outcomeUnknown).toBe(false);
    const logged = errorLog.mock.calls.map(([message]) => String(message)).join('\n');
    expect(logged).not.toContain('$aact_test_not_a_real_key');
    expect(logged).not.toContain(wallet); // só o prefixo da wallet aparece no log
  });

  it('GET concorrentes respeitam o limite local configurado', async () => {
    let inFlight = 0;
    let peak = 0;
    handler = (_req, res) => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      setTimeout(() => {
        inFlight--;
        json(res, 200, { id: 'ok' });
      }, 30);
    };
    const asaas = service({ ASAAS_MAX_CONCURRENT_GET: '3' });

    await Promise.all(Array.from({ length: 12 }, (_, i) => asaas.get('/payments/pay_' + i)));

    expect(peak).toBeLessThanOrEqual(3);
    expect(requests).toHaveLength(12);
  });
});
