import { Prisma } from '@prisma/client';
import { PrismaService } from '../../common/prisma/prisma.service';
import { DashboardService } from '../dashboard/dashboard.service';
import { SplitsService } from './splits.service';
import { sumSplitResultsByReceiver } from './split-revenue';

/**
 * Referência: a implementação anterior carregava todas as linhas e somava
 * em JavaScript. Os testes garantem que a agregação no banco produz o mesmo
 * resultado para os mesmos dados.
 */
const rows = [
  { receiverSubaccountId: 'a', status: 'COMPLETED', value: '210.37' },
  { receiverSubaccountId: 'a', status: 'COMPLETED', value: '15.11' },
  { receiverSubaccountId: 'a', status: 'PENDING', value: '10.00' },
  { receiverSubaccountId: 'a', status: 'FAILED', value: '99.99' },
  { receiverSubaccountId: 'b', status: 'PENDING', value: '0.10' },
  { receiverSubaccountId: 'b', status: 'PENDING', value: '0.20' },
];

function legacyTotals(id: string) {
  const own = rows.filter((r) => r.receiverSubaccountId === id);
  return {
    totalReceived: own.filter((r) => r.status === 'COMPLETED').reduce((s, r) => s + Number(r.value), 0),
    totalPending: own.filter((r) => r.status === 'PENDING').reduce((s, r) => s + Number(r.value), 0),
  };
}

// Simula o groupBy do Postgres (soma exata em NUMERIC) a partir das linhas acima.
const groupBy = jest.fn(async (args: { where: { receiverSubaccountId: { in: string[] }; status: { in: string[] } } }) => {
  const map = new Map<string, Prisma.Decimal>();
  for (const r of rows) {
    if (!args.where.receiverSubaccountId.in.includes(r.receiverSubaccountId)) continue;
    if (!args.where.status.in.includes(r.status)) continue;
    const key = r.receiverSubaccountId + '|' + r.status;
    map.set(key, (map.get(key) ?? new Prisma.Decimal(0)).plus(r.value));
  }
  return [...map.entries()].map(([key, sum]) => {
    const [receiverSubaccountId, status] = key.split('|');
    return { receiverSubaccountId, status, _sum: { value: sum } };
  });
});

const subaccounts = [
  { id: 'a', name: 'A', type: 'SUPPLIER', balance: new Prisma.Decimal(0), createdAt: new Date(0), _count: { chargeSplits: 3 } },
  { id: 'b', name: 'B', type: 'DOCTOR', balance: new Prisma.Decimal(0), createdAt: new Date(0), _count: { chargeSplits: 1 } },
  { id: 'c', name: 'C', type: 'DOCTOR', balance: new Prisma.Decimal(0), createdAt: new Date(0), _count: { chargeSplits: 0 } },
];
const prisma = {
  splitResult: { groupBy },
  subaccount: { findMany: jest.fn().mockResolvedValue(subaccounts) },
} as unknown as PrismaService;

describe('agregação de receita por subconta', () => {
  beforeEach(() => groupBy.mockClear());

  it('sumSplitResultsByReceiver filtra no banco por recebedor e status', async () => {
    const totals = await sumSplitResultsByReceiver(prisma, ['a', 'b', 'c']);
    expect(groupBy).toHaveBeenCalledWith({
      by: ['receiverSubaccountId', 'status'],
      where: { receiverSubaccountId: { in: ['a', 'b', 'c'] }, status: { in: ['COMPLETED', 'PENDING'] } },
      _sum: { value: true },
    });
    expect(totals.get('a')).toEqual({ completed: 225.48, pending: 10 });
    expect(totals.has('c')).toBe(false);
  });

  it('não consulta quando não há subcontas', async () => {
    await expect(sumSplitResultsByReceiver(prisma, [])).resolves.toEqual(new Map());
    expect(groupBy).not.toHaveBeenCalled();
  });

  it('dashboard: mesmo formato e mesmos valores (ao centavo) da implementação anterior', async () => {
    const result = await new DashboardService(prisma).getRevenueBySubaccount();
    expect(result.map((r) => r.id)).toEqual(['a', 'b', 'c']);
    for (const r of result) {
      const legacy = legacyTotals(r.id);
      expect(Object.keys(r)).toEqual(['id', 'name', 'type', 'balance', 'createdAt', 'totalCharges', 'totalReceived', 'totalPending']);
      expect(r.totalReceived).toBeCloseTo(legacy.totalReceived, 10);
      expect(r.totalPending).toBeCloseTo(legacy.totalPending, 10);
    }
    // soma exata: 0.10 + 0.20 = 0.3 (em ponto flutuante seria 0.30000000000000004)
    expect(result[1].totalPending).toBe(0.3);
    expect(result[1].totalCharges).toBe(1);
  });

  it('splits: mesmo formato e mesmos valores da implementação anterior', async () => {
    const result = await new SplitsService(prisma).getRevenueBySubaccount();
    expect(result.map((r) => Object.keys(r))).toEqual(result.map(() => ['id', 'name', 'type', 'totalReceived', 'totalPending']));
    expect(result.find((r) => r.id === 'c')).toMatchObject({ totalReceived: 0, totalPending: 0 });
    expect(result.find((r) => r.id === 'a')?.totalReceived).toBeCloseTo(legacyTotals('a').totalReceived, 10);
  });
});
