import { Logger } from '@nestjs/common';
import {
  AsaasRateGovernor,
  DEFAULT_GOVERNOR_CONFIG,
  GovernorConfig,
  LocalThrottleError,
} from './asaas-rate-governor';

describe('AsaasRateGovernor', () => {
  let clock: number;
  const now = () => clock;
  const make = (overrides: Partial<GovernorConfig> = {}) =>
    new AsaasRateGovernor({ ...DEFAULT_GOVERNOR_CONFIG, ...overrides }, now, () => 0.5);

  beforeEach(() => {
    clock = Date.parse('2026-12-01T12:00:00Z');
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => jest.restoreAllMocks());

  async function rejection(promise: Promise<unknown>): Promise<LocalThrottleError> {
    try {
      await promise;
    } catch (error) {
      return error as LocalThrottleError;
    }
    throw new Error('expected rejection');
  }

  it('cota esgotada com RateLimit-Reset pausa a conta até o reset', async () => {
    const governor = make();
    governor.record('k', 'main', '/payments', {
      ok: false,
      kind: 'RATE_LIMIT_QUOTA',
      rateLimit: { limit: 25000, remaining: 0, resetSeconds: 600 },
    });

    const error = await rejection(governor.acquire('k', 'main', 'background', 'GET', '/payments/:id'));
    expect(error).toBeInstanceOf(LocalThrottleError);
    expect(error.reason).toBe('ACCOUNT_COOLDOWN');
    expect(error.retryAt).toBe(clock + 600_000);
    expect((await rejection(governor.acquire('k', 'main', 'standard', 'GET', '/x'))).reason).toBe(
      'ACCOUNT_COOLDOWN',
    );

    clock += 600_000;
    const release = await governor.acquire('k', 'main', 'background', 'GET', '/payments/:id');
    release();
  });

  it('crítico faz no máximo uma sonda por intervalo durante o cooldown', async () => {
    const governor = make();
    governor.record('k', 'main', '/payments', { ok: false, kind: 'RATE_LIMIT_QUOTA' });

    const release = await governor.acquire('k', 'main', 'critical', 'POST', '/payments');
    release();
    expect((await rejection(governor.acquire('k', 'main', 'critical', 'POST', '/payments'))).reason).toBe(
      'ACCOUNT_COOLDOWN',
    );
    clock += DEFAULT_GOVERNOR_CONFIG.criticalProbeIntervalMs;
    (await governor.acquire('k', 'main', 'critical', 'POST', '/payments'))();
  });

  it('sucesso da sonda encerra o cooldown', async () => {
    const governor = make();
    governor.record('k', 'main', '/payments', { ok: false, kind: 'RATE_LIMIT_QUOTA' });
    (await governor.acquire('k', 'main', 'critical', 'GET', '/payments'))();
    governor.record('k', 'main', '/payments', { ok: true });
    (await governor.acquire('k', 'main', 'background', 'GET', '/payments'))();
  });

  it('backoff sem headers cresce exponencialmente e tem teto', () => {
    const governor = make();
    governor.record('k', 'main', '/r', { ok: false, kind: 'RATE_LIMIT_QUOTA' });
    expect(governor.cooldownUntil('k', 'main')).toBe(clock + 60_000);
    governor.record('k', 'main', '/r', { ok: false, kind: 'RATE_LIMIT_QUOTA' });
    expect(governor.cooldownUntil('k', 'main')).toBe(clock + 120_000);
    for (let i = 0; i < 10; i++) {
      governor.record('k', 'main', '/r', { ok: false, kind: 'RATE_LIMIT_QUOTA' });
    }
    expect(governor.cooldownUntil('k', 'main')).toBe(clock + 30 * 60_000);
  });

  it('403 com Retry-After bloqueia a credencial pelo tempo informado', async () => {
    const governor = make();
    governor.record('k', 'main', '/r', { ok: false, kind: 'TEMPORARY_BLOCK', retryAfterMs: 90_000 });
    expect(governor.cooldownUntil('k', 'main')).toBe(clock + 90_000);
  });

  it('limite de endpoint afeta só a rota', async () => {
    const governor = make();
    governor.record('k', 'main', '/payments/:id/pixQrCode', {
      ok: false,
      kind: 'RATE_LIMIT_ENDPOINT',
      rateLimit: { resetSeconds: 30 },
    });
    expect(
      (await rejection(governor.acquire('k', 'main', 'standard', 'GET', '/payments/:id/pixQrCode'))).reason,
    ).toBe('ENDPOINT_COOLDOWN');
    (await governor.acquire('k', 'main', 'standard', 'GET', '/payments/:id'))();
  });

  it('credenciais diferentes têm estados independentes', async () => {
    const governor = make();
    governor.record('a', 'main', '/r', { ok: false, kind: 'RATE_LIMIT_QUOTA' });
    (await governor.acquire('b', 'subaccount:x', 'background', 'GET', '/r'))();
  });

  it('concorrência reduz o semáforo de GET e prioriza crítico na fila', async () => {
    const governor = make({ maxConcurrentGet: 2, backgroundConcurrency: 2 });
    governor.record('k', 'main', '/r', { ok: false, kind: 'RATE_LIMIT_CONCURRENCY' });
    expect(governor.snapshot()[0].getConcurrencyLimit).toBe(1);

    const first = await governor.acquire('k', 'main', 'standard', 'GET', '/r');
    const order: string[] = [];
    const standard = governor.acquire('k', 'main', 'standard', 'GET', '/r').then((r) => {
      order.push('standard');
      return r;
    });
    const critical = governor.acquire('k', 'main', 'critical', 'GET', '/r').then((r) => {
      order.push('critical');
      return r;
    });
    first();
    (await critical)();
    (await standard)();
    expect(order).toEqual(['critical', 'standard']);
  });

  it('escritas não ocupam o semáforo de GET', async () => {
    const governor = make({ maxConcurrentGet: 1 });
    const get = await governor.acquire('k', 'main', 'critical', 'GET', '/r');
    (await governor.acquire('k', 'main', 'critical', 'POST', '/payments'))();
    get();
  });

  it('background respeita orçamento por minuto', async () => {
    const governor = make({ backgroundRequestsPerMinute: 2 });
    (await governor.acquire('k', 'main', 'background', 'GET', '/r'))();
    (await governor.acquire('k', 'main', 'background', 'GET', '/r'))();
    expect((await rejection(governor.acquire('k', 'main', 'background', 'GET', '/r'))).reason).toBe(
      'BACKGROUND_BUDGET',
    );
    expect(governor.backgroundBudget('k', 'main')).toBe(0);
    // crítico não é afetado pelo orçamento de background
    (await governor.acquire('k', 'main', 'critical', 'GET', '/r'))();
    clock += 30_000;
    expect(governor.backgroundBudget('k', 'main')).toBe(1);
  });

  it('background nunca usa o último slot de GET', async () => {
    jest.useFakeTimers({ now: clock });
    try {
      const governor = make({ maxConcurrentGet: 2, backgroundConcurrency: 2 });
      const first = await governor.acquire('k', 'main', 'background', 'GET', '/r');
      const pending = governor.acquire('k', 'main', 'background', 'GET', '/r');
      const critical = await governor.acquire('k', 'main', 'critical', 'GET', '/r');
      jest.advanceTimersByTime(DEFAULT_GOVERNOR_CONFIG.maxWaitMs.background);
      await expect(pending).rejects.toMatchObject({ reason: 'QUEUE_TIMEOUT' });
      first();
      critical();
    } finally {
      jest.useRealTimers();
    }
  });

  it('RateLimit-Remaining baixo pausa background até o reset, mas não o crítico', async () => {
    const governor = make();
    governor.record('k', 'main', '/r', {
      ok: true,
      rateLimit: { limit: 25000, remaining: 100, resetSeconds: 3600 },
    });
    expect((await rejection(governor.acquire('k', 'main', 'background', 'GET', '/r'))).reason).toBe(
      'QUOTA_RESERVE',
    );
    (await governor.acquire('k', 'main', 'critical', 'GET', '/r'))();
  });

  it('reserva cota local para fluxos críticos', async () => {
    const governor = make({ quotaPer12h: 10, backgroundRequestsPerMinute: 100 });
    for (let i = 0; i < 6; i++) (await governor.acquire('k', 'main', 'critical', 'GET', '/r'))();
    expect((await rejection(governor.acquire('k', 'main', 'background', 'GET', '/r'))).reason).toBe(
      'QUOTA_RESERVE',
    );
    clock += 12 * 60 * 60 * 1000;
    (await governor.acquire('k', 'main', 'background', 'GET', '/r'))();
  });

  it('release é idempotente', async () => {
    const governor = make({ maxConcurrentGet: 1 });
    const release = await governor.acquire('k', 'main', 'critical', 'GET', '/r');
    release();
    release();
    expect(governor.snapshot()[0].inFlightGet).toBe(0);
  });
});

describe('AsaasRateGovernor fila', () => {
  it('slot liberado é reservado para quem esperava, não para um novo pedido', async () => {
    const governor = new AsaasRateGovernor({ ...DEFAULT_GOVERNOR_CONFIG, maxConcurrentGet: 1 });
    const first = await governor.acquire('k', 'main', 'standard', 'GET', '/r');
    const waiting = governor.acquire('k', 'main', 'standard', 'GET', '/r');
    first();
    const late = governor.acquire('k', 'main', 'standard', 'GET', '/r');
    const releaseWaiting = await waiting;
    expect(governor.snapshot()[0].inFlightGet).toBe(1);
    releaseWaiting();
    (await late)();
    expect(governor.snapshot()[0].inFlightGet).toBe(0);
  });
});
