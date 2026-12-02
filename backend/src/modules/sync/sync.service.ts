import { Injectable, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Cron, CronExpression } from '@nestjs/schedule';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../common/prisma/prisma.service';
import { AsaasApiException, AsaasService } from '../../asaas/asaas.service';
import { nextProviderCheckAt } from '../payments-domain/check-schedule';
import { recordStateEvent, writeSplitResults } from '../payments-domain/payment-state.writer';
import { classifyProviderPaymentStatus, isProviderPaid } from '../payments-domain/payment-transitions';
import { refreshPaymentFromProvider } from '../payments-domain/provider-sync';
import { normalizeSplitStatus } from '../payments-domain/split-status';
import {
  clearSplitRestriction,
  recordSplitRestriction,
} from '../payments-domain/split-restrictions';

type AsaasSplitRow = {
  id?: string;
  walletId: string;
  totalValue: number;
  percentualValue?: number;
  fixedValue?: number;
  status?: string;
  cancellationReason?: string | null;
};

type PaidSplitRow = {
  id?: string;
  walletId?: string;
  totalValue?: number;
  status?: string;
  cancellationReason?: string | null;
  payment?: { id?: string };
};

type CycleStats = {
  at: string;
  checked: number;
  updated: number;
  errors: number;
  stoppedBy: string | null;
  durationMs: number;
};

const LEASE_MS = 10 * 60_000;
const ERROR_RETRY_MS = 15 * 60_000;

/** Cobrança inexistente no Asaas não melhora em 15 min: espaça a consulta. */
function retryDelay(error: unknown): number {
  return error instanceof AsaasApiException && error.kind === 'NOT_FOUND'
    ? 24 * 3600_000
    : ERROR_RETRY_MS;
}

function errorCode(error: unknown): string {
  if (error instanceof AsaasApiException) return 'ASAAS_' + error.kind;
  if (error instanceof Error && /^[A-Z][A-Z0-9_]{2,80}$/.test(error.message)) return error.message;
  return 'UNEXPECTED';
}

/**
 * Sincronização periódica de contingência com o Asaas.
 *
 * O webhook é o caminho primário. Aqui, cada pagamento tem a própria agenda
 * (provider_next_check_at) e é reservado por claim atômico (FOR UPDATE SKIP
 * LOCKED + lease), o que elimina o starvation da seleção antiga por
 * updated_at, permite retomar após reinício e impede consultas duplicadas
 * mesmo com mais de um processo. O volume por ciclo é limitado pelo
 * orçamento da faixa "background" do governador de chamadas ao Asaas e o
 * ciclo para no primeiro sinal de limite (429/cooldown).
 */
export type SyncCategory = 'payments' | 'legacy' | 'reusable';

/** Ordem de prioridade financeira (fluxo atual primeiro). */
const SYNC_PRIORITY: readonly SyncCategory[] = ['payments', 'legacy', 'reusable'];
/** Pesos da cota garantida por ciclo: 60% / 20% / 20%. */
const SYNC_WEIGHTS: Readonly<Record<SyncCategory, number>> = { payments: 3, legacy: 1, reusable: 1 };

/**
 * Divide o orçamento do ciclo entre as categorias de forma proporcional. O
 * resto da divisão (e, com orçamento menor que 3, a própria vez de consultar)
 * gira a cada ciclo, de modo que toda categoria é atendida em no máximo três
 * ciclos, mesmo com volume contínuo de pagamentos novos.
 */
export function allocateSyncBudget(
  budget: number,
  cycle: number,
): { order: SyncCategory[]; shares: Record<SyncCategory, number> } {
  const total = Math.max(0, Math.floor(budget));
  const weightSum = SYNC_PRIORITY.reduce((sum, category) => sum + SYNC_WEIGHTS[category], 0);
  const shares = { payments: 0, legacy: 0, reusable: 0 } as Record<SyncCategory, number>;
  let assigned = 0;
  for (const category of SYNC_PRIORITY) {
    shares[category] = Math.floor((total * SYNC_WEIGHTS[category]) / weightSum);
    assigned += shares[category];
  }
  const start = ((cycle % SYNC_PRIORITY.length) + SYNC_PRIORITY.length) % SYNC_PRIORITY.length;
  const order = SYNC_PRIORITY.map((_, i) => SYNC_PRIORITY[(start + i) % SYNC_PRIORITY.length]);
  for (let i = 0; assigned < total; i++, assigned++) {
    shares[order[i % order.length]]++;
  }
  return { order, shares };
}

@Injectable()
export class SyncService {
  private readonly logger = new Logger(SyncService.name);

  // Travas de reentrada por processo (o claim no banco protege entre processos).
  private chargeSyncRunning = false;
  private balanceSyncRunning = false;
  private splitSweepRunning = false;
  private syncCycle = 0;

  private readonly batchSize: number;
  private readonly balanceSyncEnabled: boolean;
  lastChargeSync: CycleStats | null = null;
  lastSplitSweepAt: string | null = null;
  lastBalanceSyncAt: string | null = null;

  constructor(
    private prisma: PrismaService,
    private asaas: AsaasService,
    @Optional() config?: ConfigService,
  ) {
    const batch = Number(config?.get<string>('SYNC_BATCH_SIZE'));
    this.batchSize = Number.isFinite(batch) && batch >= 1 ? Math.min(200, Math.floor(batch)) : 50;
    this.balanceSyncEnabled = config?.get<string>('ASAAS_BALANCE_SYNC_ENABLED') !== 'false';
  }

  @Cron(CronExpression.EVERY_MINUTE)
  async syncChargeStatuses() {
    if (this.chargeSyncRunning) {
      this.logger.warn('Sincronização de cobranças anterior ainda em andamento; esta execução foi ignorada.');
      return;
    }
    this.chargeSyncRunning = true;
    try {
      await this.runInBackground(() => this.runChargeStatusSync(), 'charge-sync');
    } finally {
      this.chargeSyncRunning = false;
    }
  }

  private runInBackground<T>(fn: () => Promise<T>, operation: string): Promise<T> {
    return typeof this.asaas.runInLane === 'function'
      ? this.asaas.runInLane('background', fn, operation)
      : fn();
  }

  /** Requisições que a sincronização pode fazer agora sem disputar com fluxos críticos. */
  private availableBudget(): number {
    if (typeof this.asaas.backgroundBudget !== 'function') return this.batchSize;
    if (this.asaas.cooldownUntil() > Date.now()) return 0;
    return Math.min(this.batchSize, this.asaas.backgroundBudget());
  }

  private async runChargeStatusSync() {
    const startedAt = Date.now();
    const budget = this.availableBudget();
    if (budget <= 0) return;

    const stats = { checked: 0, updated: 0, errors: 0, stoppedBy: null as string | null };
    const run = (category: SyncCategory, limit: number): Promise<number> =>
      category === 'payments'
        ? this.syncNewPayments(limit, stats)
        : category === 'legacy'
          ? this.syncLegacyCharges(limit, stats)
          : this.syncReusableCharges(limit, stats);

    // 1º passo: cota proporcional garantida a cada categoria, em ordem que
    // gira a cada ciclo (nenhuma fica sempre por último quando o orçamento
    // acaba no meio do ciclo). 2º passo: a sobra de quem tinha pouco a
    // consultar vai, por prioridade, para quem ainda tem itens vencidos.
    const { order, shares } = allocateSyncBudget(budget, this.syncCycle++);
    let used = 0;
    for (const category of order) {
      if (stats.stoppedBy) break;
      used += await run(category, shares[category]);
    }
    for (const category of SYNC_PRIORITY) {
      if (stats.stoppedBy || used >= budget) break;
      used += await run(category, budget - used);
    }

    this.lastChargeSync = {
      at: new Date().toISOString(),
      ...stats,
      durationMs: Date.now() - startedAt,
    };
    if (stats.checked > 0 || stats.stoppedBy) {
      this.logger.log(
        `Sincronização: ${stats.checked} consultado(s), ${stats.updated} alterado(s), ${stats.errors} erro(s)` +
          (stats.stoppedBy ? `; interrompida por ${stats.stoppedBy}, restante reagendado` : ''),
      );
    }
  }

  private async claim(
    table: 'payments' | 'charges',
    where: Prisma.Sql,
    limit: number,
  ): Promise<string[]> {
    if (limit <= 0) return [];
    const rows = await this.prisma.$queryRaw<Array<{ id: string }>>(Prisma.sql`
      UPDATE ${Prisma.raw(table)}
         SET provider_next_check_at = now() + ${LEASE_MS} * interval '1 millisecond'
       WHERE id IN (
         SELECT id FROM ${Prisma.raw(table)}
          WHERE ${where}
          ORDER BY provider_next_check_at ASC NULLS FIRST, created_at ASC
          LIMIT ${limit}
          FOR UPDATE SKIP LOCKED
       )
      RETURNING id
    `);
    return rows.map((row) => row.id);
  }

  /**
   * Pagamentos do fluxo novo: abertos ainda não agendados (primeira consulta)
   * ou qualquer pagamento com consulta vencida (inclui pagos aguardando
   * liquidação de repasse e conflitos sinalizados pelo webhook). Histórico
   * pago antigo não entra: não há rajada de consultas após o deploy.
   */
  async syncNewPayments(
    limit = this.batchSize,
    stats = { checked: 0, updated: 0, errors: 0, stoppedBy: null as string | null },
  ): Promise<number> {
    const ids = await this.claim(
      'payments',
      Prisma.sql`provider = 'ASAAS'
        AND provider_payment_id IS NOT NULL
        AND (
          (status IN ('PENDING', 'OVERDUE') AND provider_next_check_at IS NULL)
          OR provider_next_check_at <= now()
        )`,
      limit,
    );

    for (const [index, id] of ids.entries()) {
      const before = await this.prisma.payment.findUnique({
        where: { id },
        select: { status: true, createdAt: true, paidAt: true, installments: true },
      });
      if (!before) continue;
      stats.checked++;
      try {
        const outcome = await refreshPaymentFromProvider(
          this.prisma,
          this.asaas,
          id,
          { source: 'SYNC', reference: 'sync' },
          { cancelIfSuperseded: true },
        );
        if (outcome.status !== before.status) stats.updated++;
        const after = await this.prisma.payment.findUniqueOrThrow({
          where: { id },
          select: { status: true, createdAt: true, paidAt: true, installments: true },
        });
        await this.prisma.payment.update({
          where: { id },
          data: {
            providerCheckedAt: new Date(),
            providerNextCheckAt: nextProviderCheckAt({ ...after, pendingSplits: outcome.pendingSplits }),
          },
        });
      } catch (error) {
        if (error instanceof AsaasApiException && error.isRateLimited) {
          stats.stoppedBy = error.kind;
          await this.deferRest('payments', ids.slice(index), error);
          break;
        }
        stats.errors++;
        this.logger.warn(`Erro ao reconciliar Payment ${id} com o Asaas (${errorCode(error)}).`);
        await this.prisma.payment.update({
          where: { id },
          data: { providerNextCheckAt: new Date(Date.now() + ERROR_RETRY_MS) },
        });
      }
    }
    return ids.length;
  }

  /** Após 429/cooldown, devolve o restante do lote para depois do limite. */
  private async deferRest(
    table: 'payments' | 'charges',
    ids: string[],
    error: AsaasApiException,
  ): Promise<void> {
    if (ids.length === 0) return;
    const until = Math.max(
      Date.now() + 60_000,
      this.asaas.cooldownUntil?.() ?? 0,
      Date.now() + (error.details.retryAfterMs ?? 0),
    );
    const data = { providerNextCheckAt: new Date(until) };
    if (table === 'payments') {
      await this.prisma.payment.updateMany({ where: { id: { in: ids } }, data });
    } else {
      await this.prisma.charge.updateMany({ where: { id: { in: ids } }, data });
    }
  }

  /** Cobranças legadas (antes do modelo Payment), com a mesma agenda. */
  private async syncLegacyCharges(
    limit: number,
    stats: { checked: number; updated: number; errors: number; stoppedBy: string | null },
  ): Promise<number> {
    const ids = await this.claim(
      'charges',
      Prisma.sql`charge_type = 'CUSTOM'
        AND asaas_id IS NOT NULL
        AND status IN ('PENDING', 'OVERDUE')
        AND (provider_next_check_at IS NULL OR provider_next_check_at <= now())`,
      limit,
    );

    for (const [index, id] of ids.entries()) {
      const charge = await this.prisma.charge.findUnique({ where: { id } });
      if (!charge?.asaasId) continue;
      stats.checked++;
      try {
        const asaasCharge = await this.asaas.get<{ status: string; netValue?: number }>(
          '/payments/' + encodeURIComponent(charge.asaasId),
        );
        let status = charge.status;
        const remote = classifyProviderPaymentStatus(asaasCharge.status);
        const allowed =
          asaasCharge.status !== charge.status &&
          // Mesma regra do fluxo novo: só vence o que estava pendente.
          !(remote.category === 'OVERDUE' && charge.status !== 'PENDING');
        if (allowed) {
          const paid = isProviderPaid(asaasCharge.status);
          await this.prisma.$transaction(async (tx) => {
            await tx.charge.update({
              where: { id: charge.id },
              data: {
                status: asaasCharge.status,
                ...(paid ? { orderStatus: 'PAID' } : {}),
                ...(paid && asaasCharge.netValue !== undefined ? { netValue: asaasCharge.netValue } : {}),
              },
            });
            if (paid && charge.orderStatus !== 'PAID') {
              await recordStateEvent(tx, {
                entity: 'CHARGE', entityId: charge.id, chargeId: charge.id,
                fromStatus: charge.orderStatus, toStatus: 'PAID', source: 'SYNC', reference: 'sync-legacy',
              });
            }
          });
          status = asaasCharge.status;
          stats.updated++;
          if (paid) await this.createLegacySplitResults(charge.id, charge.asaasId);
        }
        await this.prisma.charge.update({
          where: { id: charge.id },
          data: {
            providerCheckedAt: new Date(),
            providerNextCheckAt: nextProviderCheckAt({
              status: status === 'PENDING' || status === 'OVERDUE' ? status : 'CLOSED',
              createdAt: charge.createdAt,
            }),
          },
        });
      } catch (error) {
        if (error instanceof AsaasApiException && error.isRateLimited) {
          stats.stoppedBy = error.kind;
          await this.deferRest('charges', ids.slice(index), error);
          break;
        }
        stats.errors++;
        this.logger.warn(`Erro ao sincronizar cobrança legada ${charge.id} (${errorCode(error)}).`);
        await this.prisma.charge.update({
          where: { id: charge.id },
          data: { providerNextCheckAt: new Date(Date.now() + retryDelay(error)) },
        });
      }
    }
    return ids.length;
  }

  private async syncReusableCharges(
    limit: number,
    stats: { checked: number; updated: number; errors: number; stoppedBy: string | null },
  ): Promise<number> {
    const ids = await this.claim(
      'charges',
      Prisma.sql`charge_type = 'REUSABLE'
        AND asaas_id IS NOT NULL
        AND is_active = true
        AND (provider_next_check_at IS NULL OR provider_next_check_at <= now())`,
      limit,
    );

    for (const [index, id] of ids.entries()) {
      const charge = await this.prisma.charge.findUnique({ where: { id } });
      if (!charge?.asaasId) continue;
      stats.checked++;
      try {
        const payments = await this.asaas.get<{
          data: Array<{
            id: string;
            status: string;
            value: number;
            netValue: number;
            paymentLink: string | null;
          }>;
        }>('/payments?paymentLink=' + encodeURIComponent(charge.asaasId) + '&limit=50');

        const linkPayments = (payments.data ?? []).filter(
          (payment) => payment.paymentLink === charge.asaasId,
        );

        for (const payment of linkPayments) {
          if (!isProviderPaid(payment.status)) continue;

          const alreadyProcessed = await this.prisma.splitResult.count({
            where: { chargeId: charge.id },
          });

          if (alreadyProcessed > 0) {
            if (charge.status === 'PENDING' || charge.orderStatus !== 'PAID') {
              await this.prisma.charge.update({
                where: { id: charge.id },
                data: { status: payment.status, orderStatus: 'PAID', netValue: payment.netValue },
              });
              stats.updated++;
            }
            continue;
          }

          await this.prisma.charge.update({
            where: { id: charge.id },
            data: { status: payment.status, orderStatus: 'PAID', netValue: payment.netValue },
          });
          stats.updated++;

          await this.createLegacySplitResults(charge.id, payment.id);
          this.logger.log(`Pagamento processado para link reutilizável ${charge.id}`);
          break;
        }
        await this.prisma.charge.update({
          where: { id: charge.id },
          data: {
            providerCheckedAt: new Date(),
            providerNextCheckAt: nextProviderCheckAt({ status: 'PENDING', createdAt: charge.createdAt }),
          },
        });
      } catch (error) {
        if (error instanceof AsaasApiException && error.isRateLimited) {
          stats.stoppedBy = error.kind;
          await this.deferRest('charges', ids.slice(index), error);
          break;
        }
        stats.errors++;
        this.logger.warn(`Erro ao sincronizar link reutilizável ${charge.id} (${errorCode(error)}).`);
        await this.prisma.charge.update({
          where: { id: charge.id },
          data: { providerNextCheckAt: new Date(Date.now() + retryDelay(error)) },
        });
      }
    }
    return ids.length;
  }

  /**
   * Liquidação de repasses em lote: uma listagem paginada substitui consultas
   * individuais. Atualiza somente repasses existentes, com a evidência do
   * Asaas (DONE → COMPLETED).
   */
  @Cron(CronExpression.EVERY_30_MINUTES)
  async sweepSettledSplits() {
    if (this.splitSweepRunning) return;
    this.splitSweepRunning = true;
    try {
      await this.runInBackground(() => this.runSplitSweep(), 'split-sweep');
    } finally {
      this.splitSweepRunning = false;
    }
  }

  private async runSplitSweep(days = 2) {
    const since = new Date(Date.now() - days * 24 * 3600_000).toISOString().slice(0, 10);
    let offset = 0;
    let updated = 0;
    for (let page = 0; page < 10; page++) {
      if (this.availableBudget() <= 0) break;
      let response: { data?: PaidSplitRow[]; hasMore?: boolean };
      try {
        response = await this.asaas.get('/payments/splits/paid?creditDate%5Bge%5D=' + since +
          '&limit=100&offset=' + offset);
      } catch (error) {
        this.logger.warn(`Varredura de repasses interrompida (${errorCode(error)}).`);
        break;
      }
      const rows = response.data ?? [];
      const byPayment = new Map<string, PaidSplitRow[]>();
      for (const row of rows) {
        const paymentId = row.payment?.id;
        if (!paymentId || !row.walletId) continue;
        byPayment.set(paymentId, [...(byPayment.get(paymentId) ?? []), row]);
      }
      for (const [providerPaymentId, splitRows] of byPayment) {
        updated += await this.applySweepRows(providerPaymentId, splitRows);
      }
      if (!response.hasMore || rows.length === 0) break;
      offset += rows.length;
    }
    this.lastSplitSweepAt = new Date().toISOString();
    if (updated > 0) this.logger.log(`Varredura de repasses: ${updated} pagamento(s) atualizados.`);
  }

  private async applySweepRows(providerPaymentId: string, rows: PaidSplitRow[]): Promise<number> {
    const payment = await this.prisma.payment.findFirst({
      where: {
        provider: 'ASAAS',
        OR: [
          { providerPaymentId },
          { installmentPayments: { some: { providerPaymentId } } },
        ],
      },
      include: { charge: { include: { splits: { include: { subaccount: true } } } } },
    });
    if (!payment) return 0;
    if (payment.providerInstallmentId && payment.installments >= 2) {
      // Repasse de parcela: o agregado do grupo é recalculado pelo GET do grupo.
      await this.prisma.payment.update({
        where: { id: payment.id },
        data: { providerNextCheckAt: new Date() },
      });
      return 1;
    }
    await this.prisma.$transaction(async (tx) => {
      const result = await writeSplitResults(tx, {
        chargeId: payment.chargeId,
        paymentId: payment.id,
        chargeSplits: payment.charge.splits,
        providerSplits: rows,
        expectedRowsPerRecipient: 1,
        mode: 'SNAPSHOT',
        onlyExisting: true,
        source: 'SYNC',
        reference: 'split-sweep',
      });
      await clearSplitRestriction(tx, result.completedWalletIds);
      if (result.unableWalletIds.length > 0) {
        await recordSplitRestriction(tx, result.unableWalletIds, 'WALLET_UNABLE_TO_RECEIVE');
      }
    });
    return 1;
  }

  @Cron(CronExpression.EVERY_6_HOURS)
  async syncSubaccountBalances() {
    if (!this.balanceSyncEnabled) return;
    if (this.balanceSyncRunning) {
      this.logger.warn('Sincronização de saldos anterior ainda em andamento; esta execução foi ignorada.');
      return;
    }
    this.balanceSyncRunning = true;
    try {
      await this.runInBackground(() => this.runSubaccountBalanceSync(), 'balance-sync');
    } finally {
      this.balanceSyncRunning = false;
    }
  }

  /**
   * GET /v3/finance/balance retorna o saldo da conta dona da chave e não
   * aceita walletId (documentação oficial). O saldo de cada subconta só é
   * lido com a chave da própria subconta; sem chave, o valor registrado é
   * preservado e o saldo permanece desconhecido (balance_synced_at nulo).
   */
  private async runSubaccountBalanceSync() {
    const subaccounts = await this.prisma.subaccount.findMany({
      where: { active: true, deletedAt: null, apiKey: { not: null } },
      select: { id: true, apiKey: true },
    });
    let synced = 0;
    for (const sub of subaccounts) {
      try {
        const balance = await this.asaas.requestWithApiKey<{ balance?: number }>(
          'GET',
          '/finance/balance',
          sub.apiKey!,
        );
        if (typeof balance?.balance !== 'number' || !Number.isFinite(balance.balance)) continue;
        await this.prisma.subaccount.update({
          where: { id: sub.id },
          data: { balance: balance.balance, balanceSyncedAt: new Date() },
        });
        synced++;
      } catch (error) {
        this.logger.warn(`Saldo da subconta ${sub.id} não sincronizado (${errorCode(error)}).`);
        if (error instanceof AsaasApiException && error.kind === 'LOCAL_THROTTLED') break;
      }
    }
    this.lastBalanceSyncAt = new Date().toISOString();
    this.logger.log(`Saldos sincronizados: ${synced}/${subaccounts.length} subconta(s) com chave própria.`);
  }

  private async createLegacySplitResults(chargeId: string, asaasPaymentId: string) {
    const existing = await this.prisma.splitResult.count({ where: { chargeId } });
    if (existing > 0) return;

    const charge = await this.prisma.charge.findUnique({
      where: { id: chargeId },
      include: { splits: { include: { subaccount: true } } },
    });
    if (!charge) return;

    let asaasSplits: AsaasSplitRow[] = [];
    let netValue = Number(charge.netValue || charge.value);
    try {
      const asaasPayment = await this.asaas.get<{ netValue?: number; split?: AsaasSplitRow[] }>(
        '/payments/' + encodeURIComponent(asaasPaymentId),
      );
      asaasSplits = charge.chargeType === 'CUSTOM' ? asaasPayment.split || [] : [];
      if (charge.chargeType === 'REUSABLE' && typeof asaasPayment.netValue === 'number') {
        netValue = asaasPayment.netValue;
      }
    } catch {
      this.logger.warn('Não foi possível buscar splits reais do Asaas; usando cálculo local.');
    }

    const totalFixed = charge.splits.reduce(
      (sum, split) => sum + Number(split.fixedValue || 0),
      0,
    );
    const remainingForPercent = netValue - totalFixed;

    await this.prisma.$transaction(async (tx) => {
      for (const split of charge.splits) {
        const walletId = split.subaccount?.walletId;
        const asaasSplit = asaasSplits.find((item) => item.walletId === walletId);
        const fallbackValue = split.fixedValue
          ? Number(split.fixedValue)
          : +((remainingForPercent * Number(split.percentage || 0)) / 100).toFixed(2);

        // Status só COMPLETED com evidência de liquidação (split DONE).
        const status = normalizeSplitStatus(asaasSplit?.status);
        const created = await tx.splitResult.create({
          data: {
            chargeId: charge.id,
            receiverSubaccountId: split.subaccountId,
            value: asaasSplit ? asaasSplit.totalValue : fallbackValue,
            percentage: split.percentage ?? null,
            fixedValue: split.fixedValue ?? null,
            status,
            providerStatus: asaasSplit?.status ?? null,
            providerCancellationReason: asaasSplit?.cancellationReason ?? null,
            providerSplitId: asaasSplit?.id ?? null,
            statusUpdatedAt: asaasSplit?.status ? new Date() : null,
          },
        });
        await recordStateEvent(tx, {
          entity: 'SPLIT_RESULT', entityId: created.id, chargeId: charge.id,
          fromStatus: null, toStatus: status, source: 'SYNC', reference: 'sync-legacy',
        });
      }
    });

    this.logger.log(
      `Split results legados criados para cobrança ${chargeId}: ${charge.splits.length} splits`,
    );
  }

  status() {
    return {
      lastChargeSync: this.lastChargeSync,
      lastSplitSweepAt: this.lastSplitSweepAt,
      lastBalanceSyncAt: this.lastBalanceSyncAt,
      batchSize: this.batchSize,
      balanceSyncEnabled: this.balanceSyncEnabled,
      running: {
        charges: this.chargeSyncRunning,
        splitSweep: this.splitSweepRunning,
        balances: this.balanceSyncRunning,
      },
    };
  }
}
