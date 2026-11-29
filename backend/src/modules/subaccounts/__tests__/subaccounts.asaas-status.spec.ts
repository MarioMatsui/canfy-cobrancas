import { AsaasService } from '../../../asaas/asaas.service';
import { PrismaService } from '../../../common/prisma/prisma.service';
import { SubaccountsService } from '../subaccounts.service';

describe('SubaccountsService.findAll — status Asaas na listagem', () => {
  const row = (i: number, overrides: Record<string, unknown> = {}) => ({
    id: 'sub-' + i,
    asaasId: 'acc_' + String(i).padStart(12, '0'),
    apiKey: '$aact_key_' + i,
    name: 'Subconta ' + i,
    type: 'SUPPLIER',
    active: true,
    deletedAt: null,
    asaasGeneralStatus: 'PENDING',
    asaasStatusCheckedAt: null,
    activationResentAt: null,
    _count: { chargeSplits: 0, splitResults: 0 },
    ...overrides,
  });

  function setup(rows: ReturnType<typeof row>[], request: jest.Mock) {
    const prisma = {
      subaccount: {
        findMany: jest.fn().mockResolvedValue(rows),
        count: jest.fn().mockResolvedValue(rows.length),
        update: jest.fn().mockResolvedValue({}),
      },
      splitResult: { groupBy: jest.fn().mockResolvedValue([]) },
    };
    const asaas = { requestWithApiKey: request };
    const service = new SubaccountsService(prisma as unknown as PrismaService, asaas as unknown as AsaasService);
    return { service, prisma };
  }

  it('limita a 20 consultas simultâneas ao Asaas e preserva a ordem da listagem', async () => {
    let active = 0;
    let peak = 0;
    const request = jest.fn(async () => {
      active++;
      peak = Math.max(peak, active);
      await new Promise((r) => setTimeout(r, 5));
      active--;
      return { general: 'APPROVED' };
    });
    const rows = Array.from({ length: 45 }, (_, i) => row(i));
    const { service } = setup(rows, request);

    const result = await service.findAll({ limit: 100 });

    expect(request).toHaveBeenCalledTimes(45);
    expect(peak).toBe(20);
    expect(result.data.map((s) => s.id)).toEqual(rows.map((r) => r.id));
    expect(result.data.every((s) => s.asaasGeneralStatus === 'APPROVED')).toBe(true);
    expect(result.data[0]).not.toHaveProperty('apiKey');
  });

  it('não consulta o Asaas quando includeAsaasStatus=false (mantém o último status conhecido)', async () => {
    const request = jest.fn();
    const { service, prisma } = setup([row(1)], request);
    const result = await service.findAll({ includeAsaasStatus: false });
    expect(request).not.toHaveBeenCalled();
    expect(prisma.subaccount.update).not.toHaveBeenCalled();
    expect(result.data[0].asaasGeneralStatus).toBe('PENDING');
  });

  it('respeita o TTL de 10 minutos do status já consultado', async () => {
    const request = jest.fn();
    const { service } = setup([row(1, { asaasStatusCheckedAt: new Date() })], request);
    await service.findAll({});
    expect(request).not.toHaveBeenCalled();
  });

  it('após uma falha, aguarda o backoff antes de consultar a mesma subconta de novo', async () => {
    const request = jest.fn().mockRejectedValue(new Error('Asaas indisponível'));
    const { service } = setup([row(1)], request);
    const now = jest.spyOn(Date, 'now').mockReturnValue(1_000_000);
    try {
      const first = await service.findAll({});
      expect(first.data[0].asaasGeneralStatus).toBe('PENDING'); // último status conhecido
      await service.findAll({});
      expect(request).toHaveBeenCalledTimes(1);
      now.mockReturnValue(1_000_000 + 60_001);
      await service.findAll({});
      expect(request).toHaveBeenCalledTimes(2);
    } finally {
      now.mockRestore();
    }
  });

  it('listagens simultâneas compartilham a mesma consulta por subconta', async () => {
    let resolve!: (v: unknown) => void;
    const request = jest.fn(() => new Promise((r) => { resolve = r; }));
    const { service } = setup([row(1)], request);
    const a = service.findAll({});
    const b = service.findAll({});
    await new Promise((r) => setImmediate(r));
    resolve({ general: 'APPROVED' });
    const [ra, rb] = await Promise.all([a, b]);
    expect(request).toHaveBeenCalledTimes(1);
    expect(ra.data[0].asaasGeneralStatus).toBe('APPROVED');
    expect(rb.data[0].asaasGeneralStatus).toBe('APPROVED');
  });
});
