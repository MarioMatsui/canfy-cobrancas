import { Logger } from '@nestjs/common';
import { AsaasService } from '../../asaas/asaas.service';
import { PrismaService } from '../../common/prisma/prisma.service';
import { SyncService } from './sync.service';

// Os cenários de conciliação (Pix recebido, alternativo cancelado, 404, 429,
// claims concorrentes) rodam contra PostgreSQL real em
// test-integration/payment-flows.int-spec.ts.

function asaasStub(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    runInLane: jest.fn((_lane: string, fn: () => Promise<unknown>) => fn()),
    backgroundBudget: jest.fn(() => 15),
    cooldownUntil: jest.fn(() => 0),
    ...overrides,
  } as unknown as AsaasService;
}

describe('SyncService reentrancy guard', () => {
  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  it('skips a cron run while the previous charge sync is still running, then allows the next one', async () => {
    let release!: () => void;
    const blocker = new Promise<void>((resolve) => { release = resolve; });
    const queryRaw = jest.fn()
      .mockImplementationOnce(async () => { await blocker; return []; })
      .mockResolvedValue([]);
    const prisma = { $queryRaw: queryRaw } as unknown as PrismaService;
    const service = new SyncService(prisma, asaasStub());

    const first = service.syncChargeStatuses();
    await new Promise((r) => setImmediate(r));
    await service.syncChargeStatuses(); // concorrente: deve ser ignorada
    expect(queryRaw).toHaveBeenCalledTimes(1);

    release();
    await first;
    const callsAfterFirst = queryRaw.mock.calls.length;
    await service.syncChargeStatuses();
    expect(queryRaw.mock.calls.length).toBeGreaterThan(callsAfterFirst);
  });

  it('releases the lock even when a run fails', async () => {
    const queryRaw = jest.fn().mockRejectedValueOnce(new Error('db down')).mockResolvedValue([]);
    const prisma = { $queryRaw: queryRaw } as unknown as PrismaService;
    const service = new SyncService(prisma, asaasStub());
    await expect(service.syncChargeStatuses()).rejects.toThrow('db down');
    await service.syncChargeStatuses();
    expect(queryRaw.mock.calls.length).toBeGreaterThan(1);
  });

  it('não consulta o banco nem o Asaas durante cooldown da conta', async () => {
    const queryRaw = jest.fn().mockResolvedValue([]);
    const service = new SyncService(
      { $queryRaw: queryRaw } as unknown as PrismaService,
      asaasStub({ cooldownUntil: jest.fn(() => Date.now() + 60_000) }),
    );
    await service.syncChargeStatuses();
    expect(queryRaw).not.toHaveBeenCalled();
  });

  it('não roda quando o orçamento de background está esgotado', async () => {
    const queryRaw = jest.fn().mockResolvedValue([]);
    const service = new SyncService(
      { $queryRaw: queryRaw } as unknown as PrismaService,
      asaasStub({ backgroundBudget: jest.fn(() => 0) }),
    );
    await service.syncChargeStatuses();
    expect(queryRaw).not.toHaveBeenCalled();
  });

  it('usa a faixa background para as chamadas ao Asaas', async () => {
    const asaas = asaasStub();
    const service = new SyncService({ $queryRaw: jest.fn().mockResolvedValue([]) } as unknown as PrismaService, asaas);
    await service.syncChargeStatuses();
    expect(asaas.runInLane).toHaveBeenCalledWith('background', expect.any(Function), 'charge-sync');
  });
});
