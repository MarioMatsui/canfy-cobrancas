/* eslint-disable no-console */
/**
 * Conciliação operacional com o Asaas — dry-run por padrão.
 *
 *   node scripts/reconcile.cjs payments --from 2026-11-20 --to 2026-12-01 [--apply-safe]
 *   node scripts/reconcile.cjs webhooks [--requeue GAVE_UP|PERMANENT|<id,id>] [--apply]
 *   node scripts/reconcile.cjs split-status-normalize [--apply]
 *
 * Regras:
 * - Sem --apply/--apply-safe nada é gravado (somente GETs no Asaas e leituras no banco).
 * - --apply-safe aplica apenas transições comprovadas pelo Asaas, pelas mesmas
 *   guardas do webhook/sync; nunca cria, cancela ou apaga cobranças, nunca
 *   altera valores e nunca vincula cobranças órfãs.
 * - O relatório (JSON) não contém nomes, documentos, e-mails ou chaves.
 * - Não inicia o servidor, filas nem rotinas agendadas.
 */
import { ConfigService } from '@nestjs/config';
import { Logger } from '@nestjs/common';
import { PaymentStatus, Prisma, PrismaClient } from '@prisma/client';
import { writeFileSync } from 'node:fs';
import { AsaasApiException, AsaasService } from '../asaas/asaas.service';
import { PrismaService, prismaTransactionOptions } from '../common/prisma/prisma.service';
import {
  applyPaymentState,
  recordStateEvent,
  writeSplitResults,
} from '../modules/payments-domain/payment-state.writer';
import {
  PAID_PAYMENT_STATUSES,
  classifyProviderPaymentStatus,
  decidePaymentTransition,
} from '../modules/payments-domain/payment-transitions';
import { PAYMENT_WITH_SPLITS_INCLUDE } from '../modules/payments-domain/provider-sync';
import { ProviderSplitRow, aggregateProviderSplits } from '../modules/payments-domain/split-status';
import { reconcileInstallmentGroup } from '../modules/public-checkout/installment-reconciliation';

type Args = { command: string; flags: Map<string, string | true> };

type RemotePayment = {
  id: string;
  status?: string;
  value?: number;
  netValue?: number | null;
  installment?: string | null;
  externalReference?: string | null;
  dateCreated?: string;
  deleted?: boolean;
  split?: ProviderSplitRow[];
};

const EXTERNAL_REFERENCE_PREFIX = 'canfy-payment-';
const MAX_PAGES = 300;
const MAX_ITEMS_IN_REPORT = 500;

/**
 * Normalização histórica decidida para os repasses: somente estes status
 * brutos mudam; todos os outros permanecem como estão.
 */
export const SPLIT_STATUS_NORMALIZATION: Readonly<Record<string, string>> = {
  DONE: 'COMPLETED',
  PROCESSING: 'PENDING',
  AWAITING_CREDIT: 'PENDING',
};

export function parseArgs(argv: string[]): Args {
  const [command = 'help', ...rest] = argv;
  const flags = new Map<string, string | true>();
  for (let index = 0; index < rest.length; index++) {
    const token = rest[index];
    if (!token.startsWith('--')) continue;
    const [name, inline] = token.slice(2).split('=', 2);
    if (inline !== undefined) {
      flags.set(name, inline);
    } else if (rest[index + 1] && !rest[index + 1].startsWith('--')) {
      flags.set(name, rest[++index]);
    } else {
      flags.set(name, true);
    }
  }
  return { command, flags };
}

function parseDay(value: string | true | undefined, flag: string): string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value) || Number.isNaN(Date.parse(value))) {
    throw new Error(`Informe --${flag} no formato AAAA-MM-DD.`);
  }
  return value;
}

function pushLimited<T>(list: T[], item: T) {
  if (list.length < MAX_ITEMS_IN_REPORT) list.push(item);
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** GET com espera pelo freio local/429 (GET é seguro de repetir). */
async function getWithPatience<T>(asaas: AsaasService, path: string): Promise<T> {
  for (let attempt = 0; attempt < 8; attempt++) {
    try {
      return await asaas.runInLane('background', () => asaas.get<T>(path), 'reconcile');
    } catch (error) {
      const waitable =
        error instanceof AsaasApiException &&
        (error.kind === 'LOCAL_THROTTLED' || error.isRateLimited || error.kind === 'PROVIDER_UNAVAILABLE' || error.kind === 'TIMEOUT');
      if (!waitable) throw error;
      const until = asaas.cooldownUntil(path);
      const wait = Math.min(Math.max(until - Date.now(), 2_000 * 2 ** attempt), 5 * 60_000);
      console.error(`[reconcile] aguardando ${Math.round(wait / 1000)}s (${(error as AsaasApiException).kind})`);
      await sleep(wait);
    }
  }
  throw new Error('Asaas indisponível para a conciliação; tente mais tarde.');
}

// ---------------------------------------------------------------------------
// split-status-normalize
// ---------------------------------------------------------------------------

export async function normalizeSplitStatuses(prisma: PrismaClient, apply: boolean) {
  const rows = await prisma.splitResult.groupBy({ by: ['status'], _count: { _all: true } });
  const plan = rows
    .filter((row) => SPLIT_STATUS_NORMALIZATION[row.status])
    .map((row) => ({ from: row.status, to: SPLIT_STATUS_NORMALIZATION[row.status], count: row._count._all }));
  const completedWithoutEvidence = await prisma.splitResult.count({
    where: { status: 'COMPLETED', providerStatus: null },
  });

  let updated = 0;
  if (apply) {
    for (const step of plan) {
      // Lotes pequenos, cada um numa transação: o status original fica em
      // provider_status (quando vazio) e em payment_state_events.
      for (;;) {
        const batch = await prisma.splitResult.findMany({
          where: { status: step.from },
          select: { id: true, chargeId: true, paymentId: true, providerStatus: true },
          take: 200,
        });
        if (batch.length === 0) break;
        await prisma.$transaction(async (tx) => {
          for (const row of batch) {
            const result = await tx.splitResult.updateMany({
              where: { id: row.id, status: step.from },
              data: {
                status: step.to,
                providerStatus: row.providerStatus ?? step.from,
                statusUpdatedAt: new Date(),
              },
            });
            if (result.count === 0) continue;
            updated++;
            await recordStateEvent(tx, {
              entity: 'SPLIT_RESULT',
              entityId: row.id,
              paymentId: row.paymentId,
              chargeId: row.chargeId,
              fromStatus: step.from,
              toStatus: step.to,
              source: 'RECONCILIATION',
              reference: 'split-status-normalize',
            });
          }
        });
      }
    }
  }

  return {
    command: 'split-status-normalize',
    dryRun: !apply,
    plan,
    unchangedStatuses: rows
      .filter((row) => !SPLIT_STATUS_NORMALIZATION[row.status])
      .map((row) => ({ status: row.status, count: row._count._all })),
    completedWithoutProviderEvidence: completedWithoutEvidence,
    note:
      'COMPLETED sem evidência do Asaas (gravados pela versão anterior) não são alterados; ' +
      'use o comando payments para comparar com o Asaas.',
    updated,
  };
}

// ---------------------------------------------------------------------------
// webhooks
// ---------------------------------------------------------------------------

function errorCode(message: string | null): string {
  if (!message) return 'NONE';
  return message.split(':')[0].slice(0, 40);
}

export async function webhookReport(
  prisma: PrismaClient,
  requeue: string | undefined,
  apply: boolean,
) {
  const byStatus = await prisma.webhookLog.groupBy({ by: ['status'], _count: { _all: true } });
  const oldestReceived = await prisma.webhookLog.findFirst({
    where: { status: 'RECEIVED' },
    orderBy: { createdAt: 'asc' },
    select: { createdAt: true },
  });
  const failed = await prisma.webhookLog.findMany({
    where: { status: 'FAILED' },
    orderBy: { createdAt: 'asc' },
    select: {
      id: true,
      event: true,
      providerEventId: true,
      attempts: true,
      errorMessage: true,
      createdAt: true,
    },
    take: 5_000,
  });
  const failedByCode: Record<string, number> = {};
  for (const row of failed) {
    const code = errorCode(row.errorMessage);
    failedByCode[code] = (failedByCode[code] ?? 0) + 1;
  }

  let selected: typeof failed = [];
  if (requeue) {
    if (/^[A-Z_]+$/.test(requeue)) {
      selected = failed.filter((row) => errorCode(row.errorMessage) === requeue);
    } else {
      const ids = new Set(requeue.split(',').map((id) => id.trim()).filter(Boolean));
      selected = failed.filter((row) => ids.has(row.id));
    }
  }

  let requeued = 0;
  if (apply && selected.length > 0) {
    for (const row of selected) {
      // Volta para RECEIVED com nova contagem de tentativas; o relay
      // reenfileira na próxima rodada (eventos já processados não mudam).
      const result = await prisma.webhookLog.updateMany({
        where: { id: row.id, status: 'FAILED' },
        data: {
          status: 'RECEIVED',
          attempts: 0,
          nextAttemptAt: new Date(),
          lockedUntil: null,
          errorMessage: ('REQUEUED:' + (row.errorMessage ?? '')).slice(0, 500),
        },
      });
      requeued += result.count;
    }
  }

  return {
    command: 'webhooks',
    dryRun: !apply,
    byStatus: Object.fromEntries(byStatus.map((row) => [row.status, row._count._all])),
    oldestReceivedAt: oldestReceived?.createdAt.toISOString() ?? null,
    failedByCode,
    failed: failed.slice(0, MAX_ITEMS_IN_REPORT).map((row) => ({
      id: row.id,
      event: row.event,
      providerEventId: row.providerEventId,
      attempts: row.attempts,
      code: errorCode(row.errorMessage),
      createdAt: row.createdAt.toISOString(),
    })),
    requeue: requeue
      ? { selector: requeue, selected: selected.length, requeued }
      : null,
  };
}

// ---------------------------------------------------------------------------
// payments
// ---------------------------------------------------------------------------

type PaymentItem = {
  category: string;
  providerPaymentId: string;
  paymentId?: string;
  chargeId?: string;
  localStatus?: string;
  remoteStatus?: string;
  detail?: string;
  action?: string;
};

export async function reconcilePayments(
  prisma: PrismaService,
  asaas: AsaasService,
  options: { from: string; to: string; applySafe: boolean },
) {
  const remote: RemotePayment[] = [];
  for (let page = 0, offset = 0; page < MAX_PAGES; page++) {
    const response = await getWithPatience<{ data?: RemotePayment[]; hasMore?: boolean }>(
      asaas,
      `/payments?dateCreated%5Bge%5D=${options.from}&dateCreated%5Ble%5D=${options.to}&limit=100&offset=${offset}`,
    );
    const data = Array.isArray(response.data) ? response.data : [];
    remote.push(...data);
    offset += data.length;
    if (response.hasMore !== true || data.length === 0) break;
    if (page === MAX_PAGES - 1) {
      throw new Error('Janela grande demais para uma execução; reduza o intervalo de datas.');
    }
  }

  const summary: Record<string, number> = {};
  const items: PaymentItem[] = [];
  const count = (category: string) => {
    summary[category] = (summary[category] ?? 0) + 1;
  };
  const report = (item: PaymentItem) => {
    count(item.category);
    if (item.category !== 'consistent') pushLimited(items, item);
  };

  const seenLocalPaymentIds = new Set<string>();
  const seenInstallmentGroups = new Set<string>();
  const byExternalReference = new Map<string, number>();
  let applied = 0;

  for (const remotePayment of remote) {
    if (remotePayment.externalReference) {
      byExternalReference.set(
        remotePayment.externalReference,
        (byExternalReference.get(remotePayment.externalReference) ?? 0) + 1,
      );
    }

    const local = await findLocalPayment(prisma, remotePayment);
    if (!local) {
      const legacy = await prisma.charge.findFirst({
        where: { asaasId: remotePayment.id },
        select: { id: true, status: true },
      });
      if (legacy) {
        report({
          category: legacy.status === remotePayment.status ? 'consistent' : 'legacyDivergent',
          providerPaymentId: remotePayment.id,
          chargeId: legacy.id,
          localStatus: legacy.status,
          remoteStatus: remotePayment.status,
          action: legacy.status === remotePayment.status ? undefined : 'sync periódico trata cobranças legadas',
        });
        continue;
      }
      const ours = remotePayment.externalReference?.startsWith(EXTERNAL_REFERENCE_PREFIX) ?? false;
      report({
        category: ours ? 'remoteOrphanCanfy' : 'remoteWithoutLocal',
        providerPaymentId: remotePayment.id,
        remoteStatus: remotePayment.status,
        detail: ours
          ? 'externalReference da Canfy sem Payment local (tentativa expirada/compensada?)'
          : undefined,
        action: 'revisão manual (nunca vinculado automaticamente)',
      });
      continue;
    }
    seenLocalPaymentIds.add(local.id);

    if ('unlinked' in local) {
      report({
        category: 'remoteUnlinkedAttempt',
        providerPaymentId: remotePayment.id,
        paymentId: local.id,
        chargeId: local.chargeId,
        localStatus: local.status,
        remoteStatus: remotePayment.status,
        detail: 'cobrança criada no Asaas para uma tentativa local sem vínculo (resultado incerto)',
        action: 'revisão manual; o checkout recupera ao reabrir se o motivo for incerto',
      });
      continue;
    }

    if (local.providerInstallmentId && local.installments >= 2) {
      if (seenInstallmentGroups.has(local.providerInstallmentId)) continue;
      seenInstallmentGroups.add(local.providerInstallmentId);
      const item: PaymentItem = {
        category: 'installmentGroup',
        providerPaymentId: remotePayment.id,
        paymentId: local.id,
        chargeId: local.chargeId,
        localStatus: local.status,
        remoteStatus: remotePayment.status,
      };
      if (options.applySafe) {
        try {
          const result = await reconcileInstallmentGroup(prisma, asaas, local.id, {
            source: 'RECONCILIATION',
            reference: 'reconcile-cli',
          });
          item.action = 'grupo conciliado: ' + result;
          applied++;
        } catch (error) {
          item.action = 'não conciliado: ' + (error instanceof Error ? error.message : 'erro');
        }
      }
      report(item);
      continue;
    }

    const classification = classifyProviderPaymentStatus(
      remotePayment.deleted ? 'DELETED' : remotePayment.status,
    );
    const base: PaymentItem = {
      category: 'consistent',
      providerPaymentId: remotePayment.id,
      paymentId: local.id,
      chargeId: local.chargeId,
      localStatus: local.status,
      remoteStatus: remotePayment.deleted ? 'DELETED' : remotePayment.status,
    };

    const target = remotePayment.deleted ? PaymentStatus.CANCELLED : classification.target;
    if (!target) {
      report({
        ...base,
        category: classification.category === 'IN_PROGRESS' ? 'inProgress' : 'manualReview',
        detail:
          classification.category === 'IN_PROGRESS'
            ? 'estorno/chargeback em andamento: estado local preservado'
            : 'status remoto sem mapeamento automático',
      });
      continue;
    }

    let paymentItem: PaymentItem;
    if (target === local.status) {
      paymentItem = base;
    } else {
      const decision = decidePaymentTransition(local.status, target, 'SNAPSHOT');
      if (decision.apply) {
        paymentItem = { ...base, category: 'updatable', detail: `${local.status} -> ${target}` };
        if (options.applySafe) {
          await prisma.$transaction(async (tx) => {
            await applyPaymentState(tx, {
              paymentId: local.id,
              target,
              mode: 'SNAPSHOT',
              source: 'RECONCILIATION',
              reference: 'reconcile-cli',
              netValue: typeof remotePayment.netValue === 'number' ? remotePayment.netValue : null,
            });
            // O sync revisita o pagamento pelo fluxo normal (repasses e
            // métodos alternativos), como faria ao receber o webhook.
            await tx.payment.update({
              where: { id: local.id },
              data: { providerNextCheckAt: new Date() },
            });
          });
          paymentItem.action = 'aplicado';
          applied++;
        }
      } else if (decision.conflict) {
        paymentItem = { ...base, category: 'divergent', detail: decision.reason };
      } else {
        paymentItem = base;
      }
    }
    report(paymentItem);

    // Repasses: só quando o Asaas devolveu os splits desta cobrança.
    if (Array.isArray(remotePayment.split) && remotePayment.split.length > 0 &&
        PAID_PAYMENT_STATUSES.has(target)) {
      const splitItem = await compareSplits(prisma, local.id, remotePayment, options.applySafe);
      if (splitItem) {
        if (splitItem.action === 'aplicado') applied++;
        report(splitItem);
      }
    }
  }

  // Pagamentos locais da janela que não apareceram na lista remota.
  const fromDate = new Date(options.from + 'T00:00:00-03:00');
  const toDate = new Date(new Date(options.to + 'T00:00:00-03:00').getTime() + 86_400_000);
  const localInWindow = await prisma.payment.findMany({
    where: { createdAt: { gte: fromDate, lt: toDate }, providerPaymentId: { not: null } },
    select: { id: true, chargeId: true, status: true, providerPaymentId: true, providerInstallmentId: true },
  });
  for (const payment of localInWindow) {
    if (seenLocalPaymentIds.has(payment.id)) continue;
    if (payment.providerInstallmentId && seenInstallmentGroups.has(payment.providerInstallmentId)) continue;
    report({
      category: 'localWithoutRemote',
      providerPaymentId: payment.providerPaymentId!,
      paymentId: payment.id,
      chargeId: payment.chargeId,
      localStatus: payment.status,
      detail: 'não listado no Asaas pela data de criação (fuso/janela ou cobrança removida)',
      action: 'o sync verifica individualmente; revisar se persistir',
    });
  }

  // Possíveis duplicidades.
  for (const [reference, total] of byExternalReference) {
    if (total > 1 && reference.startsWith(EXTERNAL_REFERENCE_PREFIX)) {
      report({
        category: 'possibleDuplicateRemote',
        providerPaymentId: '-',
        paymentId: reference.slice(EXTERNAL_REFERENCE_PREFIX.length),
        detail: `${total} cobranças no Asaas com o mesmo externalReference`,
        action: 'revisão manual',
      });
    }
  }
  const multiPaid = await prisma.payment.groupBy({
    by: ['chargeId'],
    where: { status: { in: [PaymentStatus.CONFIRMED, PaymentStatus.RECEIVED] }, createdAt: { gte: fromDate, lt: toDate } },
    _count: { _all: true },
    having: { chargeId: { _count: { gt: 1 } } },
  });
  for (const row of multiPaid) {
    report({
      category: 'possibleDuplicatePaid',
      providerPaymentId: '-',
      chargeId: row.chargeId,
      detail: `${row._count._all} pagamentos pagos no mesmo pedido`,
      action: 'revisão manual (estorno é decisão comercial)',
    });
  }

  return {
    command: 'payments',
    dryRun: !options.applySafe,
    window: { from: options.from, to: options.to },
    remoteCount: remote.length,
    summary,
    applied,
    items,
    truncated: items.length >= MAX_ITEMS_IN_REPORT,
  };
}

async function findLocalPayment(prisma: PrismaClient, remotePayment: RemotePayment) {
  const select = {
    id: true,
    chargeId: true,
    status: true,
    providerInstallmentId: true,
    installments: true,
  } satisfies Prisma.PaymentSelect;
  const byProvider = await prisma.payment.findFirst({
    where: { provider: 'ASAAS', providerPaymentId: remotePayment.id },
    select,
  });
  if (byProvider) return byProvider;
  if (remotePayment.installment) {
    const byGroup = await prisma.payment.findFirst({
      where: { providerInstallmentId: remotePayment.installment },
      select,
    });
    if (byGroup) return byGroup;
  }
  const reference = remotePayment.externalReference ?? '';
  if (reference.startsWith(EXTERNAL_REFERENCE_PREFIX)) {
    const id = reference.slice(EXTERNAL_REFERENCE_PREFIX.length);
    if (/^[0-9a-f-]{36}$/i.test(id)) {
      const byReference = await prisma.payment.findUnique({ where: { id }, select });
      // Tentativa local sem id do Asaas: é divergência a revisar, não um vínculo automático.
      if (byReference) return { ...byReference, unlinked: true as const };
    }
  }
  return null;
}

async function compareSplits(
  prisma: PrismaService,
  paymentId: string,
  remotePayment: RemotePayment,
  applySafe: boolean,
): Promise<PaymentItem | null> {
  const payment = await prisma.payment.findUniqueOrThrow({
    where: { id: paymentId },
    include: { ...PAYMENT_WITH_SPLITS_INCLUDE, splitResults: true },
  });
  const rows = remotePayment.split ?? [];
  const divergences: string[] = [];
  const byRecipient = new Map<string, ProviderSplitRow[]>();
  for (const row of rows) {
    const key = (row.walletId ?? '').toLowerCase();
    byRecipient.set(key, [...(byRecipient.get(key) ?? []), row]);
  }
  for (const split of payment.charge.splits) {
    const wallet = (split.subaccount.walletId ?? '').toLowerCase();
    const aggregated = aggregateProviderSplits(byRecipient.get(wallet) ?? [], 1);
    const local = payment.splitResults.find((result) => result.receiverSubaccountId === split.subaccountId);
    if (!aggregated.observed) continue;
    if (!local) {
      divergences.push('repasse ausente');
    } else if (local.status !== aggregated.status) {
      divergences.push(`${local.status}->${aggregated.status}`);
    }
  }
  if (divergences.length === 0) return null;

  const item: PaymentItem = {
    category: 'splitDivergent',
    providerPaymentId: remotePayment.id,
    paymentId,
    chargeId: payment.chargeId,
    detail: [...new Set(divergences)].join(', '),
  };
  if (applySafe) {
    await prisma.$transaction(async (tx) => {
      await writeSplitResults(tx, {
        chargeId: payment.chargeId,
        paymentId,
        chargeSplits: payment.charge.splits,
        providerSplits: rows,
        expectedRowsPerRecipient: 1,
        mode: 'SNAPSHOT',
        source: 'RECONCILIATION',
        reference: 'reconcile-cli',
      });
    });
    item.action = 'aplicado';
  }
  return item;
}

// ---------------------------------------------------------------------------

function loadEnv() {
  const loader = (process as unknown as { loadEnvFile?: (path?: string) => void }).loadEnvFile;
  try {
    if (typeof loader === 'function') {
      loader('.env');
      return;
    }
  } catch {
    // .env ausente: usa somente o ambiente atual.
    return;
  }
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    require('dotenv').config();
  } catch {
    // sem dotenv: usa somente o ambiente atual.
  }
}

const HELP = `Uso (a partir de backend/):
  node scripts/reconcile.cjs payments --from AAAA-MM-DD --to AAAA-MM-DD [--apply-safe] [--out arquivo.json]
  node scripts/reconcile.cjs webhooks [--requeue GAVE_UP|PERMANENT|<id,id>] [--apply] [--out arquivo.json]
  node scripts/reconcile.cjs split-status-normalize [--apply] [--out arquivo.json]
Sem --apply/--apply-safe nada é gravado.`;

export async function main(argv = process.argv.slice(2)): Promise<number> {
  const args = parseArgs(argv);
  if (!['payments', 'webhooks', 'split-status-normalize'].includes(args.command)) {
    console.log(HELP);
    return args.command === 'help' ? 0 : 2;
  }
  loadEnv();
  Logger.overrideLogger(['error', 'warn']);

  const prisma = new PrismaClient({ transactionOptions: prismaTransactionOptions() }) as PrismaService;
  try {
    let result: unknown;
    if (args.command === 'split-status-normalize') {
      result = await normalizeSplitStatuses(prisma, args.flags.get('apply') === true);
    } else if (args.command === 'webhooks') {
      const requeue = args.flags.get('requeue');
      result = await webhookReport(
        prisma,
        typeof requeue === 'string' ? requeue : undefined,
        args.flags.get('apply') === true,
      );
    } else {
      const asaas = new AsaasService(new ConfigService(process.env));
      result = await reconcilePayments(prisma, asaas, {
        from: parseDay(args.flags.get('from'), 'from'),
        to: parseDay(args.flags.get('to'), 'to'),
        applySafe: args.flags.get('apply-safe') === true,
      });
    }
    const json = JSON.stringify({ generatedAt: new Date().toISOString(), ...(result as object) }, null, 2);
    const out = args.flags.get('out');
    if (typeof out === 'string') {
      writeFileSync(out, json + '\n', { mode: 0o600 });
      console.log(`Relatório gravado em ${out}`);
    } else {
      console.log(json);
    }
    return 0;
  } catch (error) {
    console.error('[reconcile] falhou: ' + (error instanceof Error ? error.message : 'erro desconhecido'));
    return 1;
  } finally {
    await prisma.$disconnect();
  }
}

if (require.main === module) {
  void main().then((code) => {
    process.exitCode = code;
  });
}
