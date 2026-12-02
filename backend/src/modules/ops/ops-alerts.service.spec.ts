import { Logger } from '@nestjs/common';
import { OpsAlertsService } from './ops-alerts.service';

describe('OpsAlertsService', () => {
  function make(overrides: { redisReady?: boolean; restricted?: number; registration?: unknown } = {}) {
    const state = { redisReady: overrides.redisReady ?? true, restricted: overrides.restricted ?? 0 };
    const prisma = {
      subaccount: { count: jest.fn(async () => state.restricted) },
      payment: { count: jest.fn(async () => 0) },
    };
    const asaas = {
      opsSnapshot: () => ({ governor: [], metrics: { lastError: null } }),
    };
    const inbox = {
      stats: jest.fn(async () => ({
        redisReady: state.redisReady,
        pending: 0,
        oldestPendingAgeSeconds: null,
        failedFinal24h: 0,
      })),
    };
    const registration = { status: () => overrides.registration ?? null };
    const sync = { status: () => ({ lastChargeSync: { at: new Date().toISOString() } }) };
    const service = new OpsAlertsService(
      prisma as never,
      asaas as never,
      inbox as never,
      registration as never,
      sync as never,
    );
    return { service, state };
  }

  let error: jest.SpyInstance;
  let log: jest.SpyInstance;
  beforeEach(() => {
    error = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    log = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  it('dispara uma vez, reavisa após 60 min e registra a resolução', async () => {
    const { service, state } = make({ redisReady: false });
    const t0 = Date.now();

    await service.evaluate(t0);
    await service.evaluate(t0 + 60_000);
    const firing = () => error.mock.calls.filter(([msg]) => String(msg).includes('FIRING REDIS_UNAVAILABLE'));
    expect(firing()).toHaveLength(1);

    await service.evaluate(t0 + 61 * 60_000);
    expect(firing()).toHaveLength(2);

    state.redisReady = true;
    const alerts = await service.evaluate(t0 + 62 * 60_000);
    expect(alerts.map((alert) => alert.key)).not.toContain('REDIS_UNAVAILABLE');
    expect(log).toHaveBeenCalledWith('[ALERT] RESOLVED REDIS_UNAVAILABLE');
  });

  it('lista restrições de split e problemas do webhook sem duplicar o log do registro', async () => {
    const { service } = make({
      restricted: 2,
      registration: { issues: ['INTERRUPTED'], checkedAt: '2026-12-02T00:00:00.000Z' },
    });

    const alerts = await service.evaluate();

    expect(alerts.map((alert) => alert.key).sort()).toEqual([
      'SPLIT_WALLET_RESTRICTED',
      'WEBHOOK_QUEUE_INTERRUPTED',
    ]);
    expect(error.mock.calls.some(([msg]) => String(msg).includes('WEBHOOK_QUEUE_INTERRUPTED'))).toBe(false);
  });
});
