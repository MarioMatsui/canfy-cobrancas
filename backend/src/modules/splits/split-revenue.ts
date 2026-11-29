import { PrismaService } from '../../common/prisma/prisma.service';

export type ReceiverSplitTotals = { completed: number; pending: number };

/**
 * Soma, no banco, os split_results COMPLETED e PENDING de cada recebedor.
 *
 * Substitui o padrão anterior de carregar todas as linhas de split_results de
 * todas as subcontas e somar em JavaScript. O resultado tem o mesmo significado
 * (soma de `value` por status) e é devolvido como `number`, como antes.
 * A soma em NUMERIC no Postgres é exata; a conversão para number acontece uma
 * única vez por total (antes, cada parcela era convertida e acumulada em ponto
 * flutuante).
 */
export async function sumSplitResultsByReceiver(
  prisma: Pick<PrismaService, 'splitResult'>,
  receiverIds: string[],
): Promise<Map<string, ReceiverSplitTotals>> {
  const totals = new Map<string, ReceiverSplitTotals>();
  if (receiverIds.length === 0) return totals;

  const rows = await prisma.splitResult.groupBy({
    by: ['receiverSubaccountId', 'status'],
    where: {
      receiverSubaccountId: { in: receiverIds },
      status: { in: ['COMPLETED', 'PENDING'] },
    },
    _sum: { value: true },
  });

  for (const row of rows) {
    const entry = totals.get(row.receiverSubaccountId) ?? { completed: 0, pending: 0 };
    const value = Number(row._sum.value ?? 0);
    if (row.status === 'COMPLETED') entry.completed = value;
    else if (row.status === 'PENDING') entry.pending = value;
    totals.set(row.receiverSubaccountId, entry);
  }
  return totals;
}
