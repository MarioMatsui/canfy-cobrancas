import { Logger } from '@nestjs/common';
import { Prisma, PrismaClient } from '@prisma/client';

type Db = Prisma.TransactionClient | PrismaClient;

const logger = new Logger('SplitRestrictions');

/**
 * Restrição de recebimento de split observada no Asaas. Gravada somente com
 * evidência (recusa classificada citando a wallet, ou split cancelado com
 * WALLET_UNABLE_TO_RECEIVE). Nunca altera destinatários, valores ou regras:
 * serve para diagnóstico no painel/status operacional.
 */
export async function recordSplitRestriction(
  db: Db,
  walletIds: string[],
  code: string,
  now = new Date(),
): Promise<number> {
  const ids = [...new Set(walletIds.filter(Boolean))];
  if (ids.length === 0) return 0;
  const walletFilter = { in: ids, mode: 'insensitive' as const };
  const first = await db.subaccount.updateMany({
    where: { walletId: walletFilter, splitRestrictionCode: null },
    data: {
      splitRestrictionCode: code,
      splitRestrictionDetectedAt: now,
      splitRestrictionLastSeenAt: now,
      splitRestrictionClearedAt: null,
    },
  });
  const again = await db.subaccount.updateMany({
    where: { walletId: walletFilter, splitRestrictionCode: { not: null } },
    data: { splitRestrictionCode: code, splitRestrictionLastSeenAt: now },
  });
  if (first.count > 0) {
    logger.warn(`Restrição de split registrada code=${code} subcontas=${first.count}`);
  }
  return Math.max(first.count, again.count);
}

/** Limpa a restrição quando o Asaas aceita ou liquida um split da wallet. */
export async function clearSplitRestriction(
  db: Db,
  walletIds: string[],
  now = new Date(),
): Promise<number> {
  const ids = [...new Set(walletIds.filter(Boolean))];
  if (ids.length === 0) return 0;
  const result = await db.subaccount.updateMany({
    where: {
      walletId: { in: ids, mode: 'insensitive' },
      splitRestrictionCode: { not: null },
    },
    data: { splitRestrictionCode: null, splitRestrictionClearedAt: now },
  });
  if (result.count > 0) {
    logger.log(`Restrição de split encerrada para ${result.count} subconta(s).`);
  }
  return result.count;
}
