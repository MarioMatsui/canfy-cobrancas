import { HttpStatus, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AsaasApiException, AsaasService } from './asaas.service';

function createService(env: Record<string, string> = {}): AsaasService {
  const config = {
    getOrThrow: jest.fn((key: string) => {
      if (key === 'ASAAS_API_URL') return 'https://sandbox.asaas.com/api/v3';
      if (key === 'ASAAS_API_KEY') return 'primary-secret-key';
      throw new Error('Unexpected config key: ' + key);
    }),
    get: jest.fn((key: string, fallback?: string) => env[key] ?? fallback),
  } as unknown as ConfigService;
  return new AsaasService(config);
}

function response(status: number, body: unknown, headers: Record<string, string> = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers(headers),
    text: jest.fn().mockResolvedValue(typeof body === 'string' ? body : JSON.stringify(body)),
  } as unknown as Response;
}

async function capture(promise: Promise<unknown>): Promise<AsaasApiException> {
  try {
    await promise;
  } catch (error) {
    return error as AsaasApiException;
  }
  throw new Error('expected rejection');
}

describe('AsaasService classificação e governança', () => {
  let fetchSpy: jest.SpiedFunction<typeof fetch>;
  let errorSpy: jest.SpiedFunction<Logger['error']>;

  beforeEach(() => {
    fetchSpy = jest.spyOn(global, 'fetch');
    jest.spyOn(Logger.prototype, 'debug').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    errorSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => jest.restoreAllMocks());

  it.each([
    [400, 'VALIDATION', HttpStatus.BAD_REQUEST],
    [401, 'AUTH', HttpStatus.BAD_REQUEST],
    [404, 'NOT_FOUND', HttpStatus.BAD_REQUEST],
    [500, 'PROVIDER_UNAVAILABLE', HttpStatus.BAD_GATEWAY],
  ])('HTTP %s vira kind %s mantendo o status público %s', async (status, kind, httpStatus) => {
    fetchSpy.mockResolvedValueOnce(response(status, { errors: [{ code: 'x', description: 'y' }] }));
    const error = await capture(createService().get('/payments/pay_1'));
    expect(error).toBeInstanceOf(AsaasApiException);
    expect(error.kind).toBe(kind);
    expect(error.providerStatus).toBe(status);
    expect(error.getStatus()).toBe(httpStatus);
    expect(error.getResponse()).toEqual({
      message: 'Erro na comunicação com o Asaas',
      providerStatus: status,
      providerErrorCodes: ['x'],
    });
  });

  it('403 com Retry-After vira TEMPORARY_BLOCK e bloqueia chamadas seguintes de background', async () => {
    const service = createService();
    fetchSpy.mockResolvedValueOnce(response(403, {}, { 'Retry-After': '120' }));
    const error = await capture(service.get('/payments'));
    expect(error.kind).toBe('TEMPORARY_BLOCK');

    const throttled = await capture(service.runInLane('background', () => service.get('/payments')));
    expect(throttled.kind).toBe('LOCAL_THROTTLED');
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('429 de cota pausa background sem nova chamada de rede e registra só em debug por requisição', async () => {
    const service = createService();
    fetchSpy.mockResolvedValueOnce(
      response(
        429,
        { errors: [{ code: null, description: 'Cota de requisições das últimas 12 horas excedida.' }] },
        { 'RateLimit-Limit': '25000', 'RateLimit-Remaining': '0', 'RateLimit-Reset': '300' },
      ),
    );
    const error = await capture(service.runInLane('background', () => service.get('/payments/pay_1')));
    expect(error.kind).toBe('RATE_LIMIT_QUOTA');
    expect(error.details.rateLimit).toEqual({ limit: 25000, remaining: 0, resetSeconds: 300 });
    expect(errorSpy).not.toHaveBeenCalled();

    for (let i = 0; i < 5; i++) {
      const next = await capture(service.runInLane('background', () => service.get('/payments/pay_2')));
      expect(next.kind).toBe('LOCAL_THROTTLED');
    }
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(service.cooldownUntil()).toBeGreaterThan(Date.now());
  });

  it('429 de concorrência é classificado e não bloqueia a conta', async () => {
    const service = createService();
    fetchSpy
      .mockResolvedValueOnce(
        response(429, { errors: [{ description: 'Limite de requisições concorrentes atingido: 50' }] }),
      )
      .mockResolvedValueOnce(response(200, { id: 'pay_1' }));
    expect((await capture(service.get('/payments/pay_1'))).kind).toBe('RATE_LIMIT_CONCURRENCY');
    await expect(service.get('/payments/pay_1')).resolves.toEqual({ id: 'pay_1' });
  });

  it('POST nunca é repetido automaticamente após 5xx e fica com resultado desconhecido', async () => {
    fetchSpy.mockResolvedValueOnce(response(502, '<html>bad gateway</html>'));
    const error = await capture(createService().post('/payments', { value: 10 }));
    expect(error.kind).toBe('PROVIDER_UNAVAILABLE');
    expect(error.outcomeUnknown).toBe(true);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('GET com 5xx não é marcado como resultado desconhecido', async () => {
    fetchSpy.mockResolvedValueOnce(response(503, {}));
    const error = await capture(createService().get('/payments/pay_1'));
    expect(error.outcomeUnknown).toBe(false);
  });

  it('distingue timeout de falha de rede', async () => {
    const service = createService({ ASAAS_REQUEST_TIMEOUT_MS: '20' });
    fetchSpy.mockImplementationOnce(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          (init as RequestInit).signal!.addEventListener('abort', () =>
            reject(Object.assign(new Error('aborted'), { name: 'AbortError' })),
          );
        }),
    );
    const timeout = await capture(service.post('/payments', {}));
    expect(timeout.kind).toBe('TIMEOUT');
    expect(timeout.outcomeUnknown).toBe(true);
    expect(timeout.getStatus()).toBe(HttpStatus.BAD_GATEWAY);

    fetchSpy.mockRejectedValueOnce(new TypeError('fetch failed'));
    const network = await capture(service.get('/payments/pay_1'));
    expect(network.kind).toBe('NETWORK');
    expect(network.outcomeUnknown).toBe(false);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it('corpo de sucesso inválido vira INVALID_RESPONSE (antes era SyntaxError não tratado)', async () => {
    fetchSpy.mockResolvedValueOnce(response(200, '{invalid'));
    const error = await capture(createService().post('/payments', {}));
    expect(error).toBeInstanceOf(AsaasApiException);
    expect(error.kind).toBe('INVALID_RESPONSE');
    expect(error.outcomeUnknown).toBe(true);
  });

  it('identifica wallet bloqueada sem registrar a descrição completa', async () => {
    fetchSpy.mockResolvedValueOnce(
      response(400, {
        errors: [
          {
            code: 'invalid_action',
            description:
              'A wallet 3f1c2d4e-1111-2222-3333-444455556666 está bloqueada para receber split. Contato: a@b.com',
          },
        ],
      }),
    );
    const error = await capture(createService().post('/payments', {}));
    expect(error.kind).toBe('FINANCIAL_RESTRICTION');
    expect(error.details.financialRestriction).toBe('SPLIT_WALLET_BLOCKED');
    expect(error.details.walletIds).toEqual(['3f1c2d4e-1111-2222-3333-444455556666']);
    expect(error.errorCodes).toEqual(['invalid_action']);
    const logged = errorSpy.mock.calls.flat().join(' ');
    expect(logged).toContain('restriction=SPLIT_WALLET_BLOCKED');
    expect(logged).not.toContain('a@b.com');
    expect(logged).not.toContain('3f1c2d4e-1111-2222-3333-444455556666');
  });

  it('credencial de subconta tem estado próprio e não aparece em logs', async () => {
    const service = createService();
    fetchSpy.mockResolvedValueOnce(
      response(429, { errors: [{ description: 'Cota de requisições das últimas 12 horas excedida.' }] }),
    );
    await capture(service.requestWithApiKey('GET', '/finance/balance', 'sub-secret-key'));
    fetchSpy.mockResolvedValueOnce(response(200, { balance: 1 }));
    await expect(
      service.runInLane('background', () => service.get('/finance/balance')),
    ).resolves.toEqual({ balance: 1 });
    const snapshot = JSON.stringify(service.opsSnapshot());
    expect(snapshot).not.toContain('sub-secret-key');
    expect(snapshot).not.toContain('primary-secret-key');
    expect(snapshot).toContain('subaccount:');
  });

  it('exceção criada sem detalhes deriva o kind do status (compatibilidade)', () => {
    expect(new AsaasApiException(404).kind).toBe('NOT_FOUND');
    expect(new AsaasApiException(undefined).kind).toBe('NETWORK');
    expect(new AsaasApiException(400, ['invalid_callback']).isTransient).toBe(false);
  });
});
