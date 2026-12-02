import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AsaasApiException, AsaasService } from '../../asaas/asaas.service';
import { PAYMENT_EVENTS, WebhookRegistrationService } from './webhook-registration.service';

describe('WebhookRegistrationService', () => {
  const URL = 'https://cobranca.canfy.com.br/api/webhooks/asaas';
  const baseConfig = {
    ASAAS_WEBHOOK_AUTO_CONFIGURE: 'true',
    ASAAS_API_URL: 'https://api.asaas.com/v3',
    ASAAS_WEBHOOK_URL: URL,
    ASAAS_WEBHOOK_EMAIL: 'operacao@canfy.com.br',
    WEBHOOK_SECRET: 'canfy-webhook-secret-0123456789abcdef',
    ASAAS_API_KEY: '$aact_prod_different_key',
  };

  function healthyHook(overrides: Record<string, unknown> = {}) {
    return {
      id: 'wh_existing',
      name: 'CanFy - pagamentos',
      url: URL,
      enabled: true,
      interrupted: false,
      hasAuthToken: true,
      sendType: 'SEQUENTIALLY',
      penalizedRequestsCount: 0,
      events: [...PAYMENT_EVENTS],
      ...overrides,
    };
  }

  function makeService(values: Record<string, string>) {
    const config = {
      get: jest.fn((key: string, fallback = '') => values[key] ?? fallback),
    } as unknown as ConfigService;

    const asaas = {
      get: jest.fn(),
      post: jest.fn(),
      put: jest.fn(),
      runInLane: jest.fn((_lane: string, fn: () => Promise<unknown>) => fn()),
    };

    return {
      service: new WebhookRegistrationService(config, asaas as unknown as AsaasService),
      asaas,
    };
  }

  let errorSpy: jest.SpyInstance;
  let warnSpy: jest.SpyInstance;
  beforeEach(() => {
    errorSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  it('defaults to read-only verification when the variable is absent', () => {
    const { service } = makeService({});
    expect(service.mode()).toBe('verify');
    expect(makeService({ ASAAS_WEBHOOK_AUTO_CONFIGURE: 'false' }).service.mode()).toBe('off');
    expect(makeService({ ASAAS_WEBHOOK_AUTO_CONFIGURE: 'true' }).service.mode()).toBe('configure');
  });

  it('does nothing at all when disabled', async () => {
    const { service, asaas } = makeService({ ...baseConfig, ASAAS_WEBHOOK_AUTO_CONFIGURE: 'false' });
    await expect(service.ensureConfigured()).resolves.toBe('skipped');
    await service.reconcileConfiguration();
    expect(asaas.get).not.toHaveBeenCalled();
  });

  it('creates the webhook when the account does not have one', async () => {
    const { service, asaas } = makeService(baseConfig);
    asaas.get.mockResolvedValueOnce({ data: [] });
    asaas.post.mockResolvedValueOnce({ id: 'wh_123' });

    await expect(service.ensureConfigured()).resolves.toBe('created');

    const body = asaas.post.mock.calls[0][1];
    expect(asaas.post).toHaveBeenCalledWith('/webhooks', expect.objectContaining({
      name: 'CanFy - pagamentos',
      url: URL,
      email: 'operacao@canfy.com.br',
      enabled: true,
      apiVersion: 3,
      authToken: baseConfig.WEBHOOK_SECRET,
      sendType: 'SEQUENTIALLY',
    }));
    expect(body).not.toHaveProperty('interrupted');
    expect(body.events).toEqual(expect.arrayContaining([
      'PAYMENT_CONFIRMED', 'PAYMENT_RECEIVED', 'PAYMENT_SPLIT_DONE', 'PAYMENT_SPLIT_CANCELLED',
      'PAYMENT_SPLIT_DIVERGENCE_BLOCK', 'PAYMENT_SPLIT_DIVERGENCE_BLOCK_FINISHED',
    ]));
  });

  it('does not write when the existing webhook already matches (idempotent)', async () => {
    const { service, asaas } = makeService(baseConfig);
    asaas.get.mockResolvedValue({ data: [healthyHook()] });

    await expect(service.ensureConfigured()).resolves.toBe('verified');
    await expect(service.ensureConfigured()).resolves.toBe('verified');

    expect(asaas.put).not.toHaveBeenCalled();
    expect(asaas.post).not.toHaveBeenCalled();
    expect(service.status()).toEqual(expect.objectContaining({ issues: [], lastAction: 'none' }));
  });

  it('never reactivates an interrupted queue and raises an alert instead', async () => {
    const { service, asaas } = makeService(baseConfig);
    asaas.get.mockResolvedValueOnce({ data: [healthyHook({ interrupted: true, penalizedRequestsCount: 3 })] });

    await expect(service.ensureConfigured()).resolves.toBe('verified');

    expect(asaas.put).not.toHaveBeenCalled();
    expect(service.status()?.issues).toEqual(expect.arrayContaining(['INTERRUPTED', 'PENALIZED']));
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('[ALERT] FIRING WEBHOOK_CONFIG: INTERRUPTED'));
  });

  it('merges missing events without removing manual ones and without interrupted/enabled', async () => {
    const { service, asaas } = makeService(baseConfig);
    asaas.get.mockResolvedValueOnce({
      data: [healthyHook({ events: ['PAYMENT_CONFIRMED', 'PAYMENT_RECEIVED', 'PAYMENT_CREATED'] })],
    });
    asaas.put.mockResolvedValueOnce({ id: 'wh_existing' });

    await expect(service.ensureConfigured()).resolves.toBe('updated');

    const [path, body] = asaas.put.mock.calls[0];
    expect(path).toBe('/webhooks/wh_existing');
    expect(body).not.toHaveProperty('interrupted');
    expect(body).not.toHaveProperty('enabled');
    expect(body).not.toHaveProperty('url');
    expect(body.events).toEqual(expect.arrayContaining(['PAYMENT_CREATED', ...PAYMENT_EVENTS]));
    expect(body.authToken).toBe(baseConfig.WEBHOOK_SECRET);
  });

  it('fixes an http URL of the same destination to https', async () => {
    const { service, asaas } = makeService(baseConfig);
    asaas.get.mockResolvedValueOnce({
      data: [healthyHook({ url: 'http://cobranca.canfy.com.br/api/webhooks/asaas' })],
    });
    asaas.put.mockResolvedValueOnce({});

    await expect(service.ensureConfigured()).resolves.toBe('updated');

    expect(asaas.put.mock.calls[0][1]).toEqual(expect.objectContaining({ url: URL }));
    expect(asaas.put.mock.calls[0][1]).not.toHaveProperty('interrupted');
  });

  it('refuses to write an http URL against the production API', async () => {
    const { service, asaas } = makeService({
      ...baseConfig,
      ASAAS_WEBHOOK_URL: 'http://cobranca.canfy.com.br/api/webhooks/asaas',
    });
    asaas.get.mockResolvedValueOnce({ data: [] });

    await expect(service.ensureConfigured()).resolves.toBe('skipped');

    expect(asaas.post).not.toHaveBeenCalled();
    expect(service.status()).toEqual(expect.objectContaining({ lastAction: 'refused' }));
    expect(service.status()?.issues).toContain('NOT_HTTPS');
  });

  it('accepts http only against the sandbox API', async () => {
    const { service, asaas } = makeService({
      ...baseConfig,
      ASAAS_API_URL: 'https://api-sandbox.asaas.com/v3',
      ASAAS_WEBHOOK_URL: 'http://example.ngrok.dev/api/webhooks/asaas',
    });
    asaas.get.mockResolvedValueOnce({ data: [] });
    asaas.post.mockResolvedValueOnce({});

    await expect(service.ensureConfigured()).resolves.toBe('created');
  });

  it('leaves ambiguous configurations untouched', async () => {
    const { service, asaas } = makeService(baseConfig);
    asaas.get.mockResolvedValueOnce({
      data: [healthyHook({ id: 'a', url: 'https://old.example.com/hook' }), healthyHook({ id: 'b', url: 'https://other.example.com/hook' })],
    });

    await expect(service.ensureConfigured()).resolves.toBe('verified');

    expect(asaas.put).not.toHaveBeenCalled();
    expect(asaas.post).not.toHaveBeenCalled();
    expect(service.status()?.issues).toEqual(['AMBIGUOUS']);
  });

  it('only reads in verify mode and reports every divergence', async () => {
    const { service, asaas } = makeService({ ...baseConfig, ASAAS_WEBHOOK_AUTO_CONFIGURE: 'verify' });
    asaas.get.mockResolvedValueOnce({
      data: [healthyHook({
        url: 'http://cobranca.canfy.com.br/api/webhooks/asaas',
        hasAuthToken: false,
        enabled: false,
        sendType: 'NON_SEQUENTIALLY',
        events: ['PAYMENT_RECEIVED'],
      })],
    });

    await expect(service.ensureConfigured()).resolves.toBe('verified');

    expect(asaas.put).not.toHaveBeenCalled();
    expect(asaas.post).not.toHaveBeenCalled();
    expect(service.status()?.issues).toEqual(expect.arrayContaining([
      'DISABLED', 'URL_MISMATCH', 'NOT_HTTPS', 'NO_AUTH_TOKEN', 'NOT_SEQUENTIAL', 'MISSING_EVENTS',
    ]));
    expect(service.status()?.missingEvents).toContain('PAYMENT_CONFIRMED');
  });

  it('reports a missing webhook in verify mode without creating it', async () => {
    const { service, asaas } = makeService({ ...baseConfig, ASAAS_WEBHOOK_AUTO_CONFIGURE: 'verify' });
    asaas.get.mockResolvedValueOnce({ data: [] });

    await expect(service.ensureConfigured()).resolves.toBe('verified');

    expect(asaas.post).not.toHaveBeenCalled();
    expect(service.status()?.issues).toEqual(['NOT_FOUND']);
  });

  it('alerts only when the set of issues changes', async () => {
    const { service, asaas } = makeService({ ...baseConfig, ASAAS_WEBHOOK_AUTO_CONFIGURE: 'verify' });
    asaas.get.mockResolvedValue({ data: [healthyHook({ interrupted: true })] });

    await service.ensureConfigured();
    await service.ensureConfigured();
    const firing = errorSpy.mock.calls.filter(([msg]) => String(msg).includes('[ALERT] FIRING'));
    expect(firing).toHaveLength(1);
  });

  it('does not repeat a write the provider refused', async () => {
    const { service, asaas } = makeService(baseConfig);
    asaas.get.mockResolvedValue({ data: [healthyHook({ events: ['PAYMENT_RECEIVED'] })] });
    asaas.put.mockRejectedValue(new AsaasApiException(400, ['invalid_events']));

    await expect(service.ensureConfigured()).resolves.toBe('verified');
    await expect(service.ensureConfigured()).resolves.toBe('verified');

    expect(asaas.put).toHaveBeenCalledTimes(1);
    expect(service.status()).toEqual(expect.objectContaining({ lastAction: 'refused' }));
  });

  it('survives a transient Asaas failure and runs in the background lane', async () => {
    const { service, asaas } = makeService(baseConfig);
    asaas.get.mockRejectedValueOnce(new AsaasApiException(503));

    await expect(service.reconcileConfiguration()).resolves.toBeUndefined();

    expect(asaas.runInLane).toHaveBeenCalledWith('background', expect.any(Function), 'webhook-config');
    expect(asaas.get).toHaveBeenCalledWith('/webhooks?offset=0&limit=100');
    expect(service.status()?.issues).toEqual(['CHECK_FAILED']);
    expect(warnSpy).toHaveBeenCalled();
  });

  it('stays silent when the local governor throttles the check', async () => {
    const { service, asaas } = makeService(baseConfig);
    asaas.get.mockRejectedValueOnce(new AsaasApiException(undefined, [], { kind: 'LOCAL_THROTTLED' }));

    await service.reconcileConfiguration();

    expect(service.status()).toBeNull();
  });

  it('does not call Asaas when WEBHOOK_SECRET is invalid', async () => {
    const { service, asaas } = makeService({ ...baseConfig, WEBHOOK_SECRET: 'short' });

    await expect(service.ensureConfigured()).resolves.toBe('skipped');

    expect(asaas.get).not.toHaveBeenCalled();
    expect(asaas.post).not.toHaveBeenCalled();
    expect(asaas.put).not.toHaveBeenCalled();
    expect(service.status()?.issues).toEqual(['CONFIG_INVALID']);
  });
});
