import { InjectQueue } from '@nestjs/bull';
import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Interval } from '@nestjs/schedule';
import { Prisma } from '@prisma/client';
import { Queue } from 'bull';
import { AsaasApiException } from '../../asaas/asaas.service';
import { runInAsaasLane } from '../../asaas/asaas-request-context';
import { PrismaService } from '../../common/prisma/prisma.service';

export type InboxHandlerResult = 'PROCESSED' | 'IGNORED';

type ClaimedLog = {
  id: string;
  event: string;
  payload: Prisma.JsonValue;
  attempts: number;
};

/** Falhas que não melhoram com nova tentativa. */
const PERMANENT_ERRORS = new Set([
  'INVALID_PAYLOAD',
  'ASAAS_INSTALLMENT_TOTAL_MISMATCH',
  'ASAAS_INSTALLMENT_FIRST_PAYMENT_MISMATCH',
  'INSTALLMENT_GROUP_NOT_FOUND',
]);

const BACKOFF_MS = [
  60_000, 5 * 60_000, 15 * 60_000, 30 * 60_000, 60 * 60_000,
  2 * 60 * 60_000, 4 * 60 * 60_000, 8 * 60 * 60_000, 12 * 60 * 60_000,
];

export function webhookErrorCode(error: unknown): string {
  if (error instanceof AsaasApiException) {
    return 'ASAAS_' + error.kind + (error.providerStatus ? '_' + error.providerStatus : '');
  }
  if (error instanceof Prisma.PrismaClientKnownRequestError) return 'DB_' + error.code;
  if (
    error instanceof Prisma.PrismaClientInitializationError ||
    error instanceof Prisma.PrismaClientUnknownRequestError
  ) {
    return 'DB_UNAVAILABLE';
  }
  if (error instanceof Error && /^[A-Z][A-Z0-9_]{2,80}$/.test(error.message)) {
    return error.message;
  }
  return 'PROCESSING_FAILED';
}

/**
 * Inbox durável dos webhooks do Asaas sobre a tabela webhook_logs.
 *
 * - O PostgreSQL é a fonte de verdade: um evento só é confirmado ao Asaas
 *   depois de gravado. O Redis/Bull é apenas o meio de despacho.
 * - Cada processamento começa com um claim atômico (lease), então entregas
 *   duplicadas, jobs repetidos e reinícios nunca processam o mesmo evento em
 *   paralelo.
 * - Falhas transitórias são reagendadas no banco com backoff; o relay
 *   reenfileira o que estiver vencido quando o Redis está disponível.
 *
 * Status preservados para o painel: RECEIVED (pendente ou reagendado),
 * PROCESSED e FAILED (desistência/erro permanente). O detalhe fica em
 * error_message (RETRY_SCHEDULED:<código>, GAVE_UP:<código>,
 * PERMANENT:<código>, IGNORED_EVENT).
 */
@Injectable()
export class WebhookInboxService {
  private readonly logger = new Logger(WebhookInboxService.name);
  private readonly enqueueTimeoutMs: number;
  private readonly leaseMs = 5 * 60_000;
  private readonly maxAttempts: number;
  private readonly relayMaxAgeDays: number;
  private relayRunning = false;
  lastRelayAt: Date | null = null;

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
    @InjectQueue('webhooks') private readonly queue: Queue,
  ) {
    const num = (key: string, fallback: number) => {
      const value = Number(this.config.get<string>(key));
      return Number.isFinite(value) && value > 0 ? value : fallback;
    };
    this.enqueueTimeoutMs = num('WEBHOOK_ENQUEUE_TIMEOUT_MS', 1_500);
    this.maxAttempts = num('WEBHOOK_MAX_ATTEMPTS', 10);
    this.relayMaxAgeDays = num('WEBHOOK_RELAY_MAX_AGE_DAYS', 30);
  }

  redisReady(): boolean {
    const client = (this.queue as unknown as { client?: { status?: string } }).client;
    return client?.status === 'ready';
  }

  /**
   * Despacha o processamento sem nunca bloquear o chamador além do timeout.
   * Retorna false quando o Redis está indisponível; o relay tenta depois.
   */
  async enqueue(logId: string, attempts: number): Promise<boolean> {
    if (!this.redisReady()) return false;
    let timer: NodeJS.Timeout | undefined;
    try {
      const jobId = 'wh:' + logId + ':' + attempts;
      await Promise.race([
        (async () => {
          // Um job que falhou antes de reivindicar o log (ex.: banco indisponível no claim)
          // não incrementa `attempts`; o jobId se repete e o Bull ignoraria o novo add
          // enquanto o job falho existir (até 7 dias), deixando o evento parado. O banco é a
          // fonte da verdade e o claim é atômico, então remover o job falho é seguro.
          const previous = await this.queue.getJob(jobId);
          if (previous && (await previous.isFailed())) {
            await previous.remove();
          }
          await this.queue.add(
            'process',
            { webhookLogId: logId },
            {
              jobId,
              attempts: 1,
              removeOnComplete: true,
              removeOnFail: { age: 7 * 24 * 3600 },
            },
          );
        })(),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('ENQUEUE_TIMEOUT')), this.enqueueTimeoutMs);
        }),
      ]);
      return true;
    } catch {
      return false;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async claim(logId: string): Promise<ClaimedLog | null> {
    const rows = await this.prisma.$queryRaw<ClaimedLog[]>(Prisma.sql`
      UPDATE webhook_logs
         SET locked_until = now() + ${this.leaseMs} * interval '1 millisecond',
             attempts = attempts + 1,
             last_attempt_at = now()
       WHERE id = ${logId}
         AND status = 'RECEIVED'
         AND (locked_until IS NULL OR locked_until < now())
      RETURNING id, event, payload, attempts
    `);
    return rows[0] ?? null;
  }

  /**
   * Processa um log com claim/lease. Nunca relança erros de negócio: o
   * resultado fica registrado no próprio log.
   */
  async process(
    logId: string,
    handler: (log: ClaimedLog) => Promise<InboxHandlerResult>,
  ): Promise<'DONE' | 'SKIPPED' | 'RETRY' | 'FAILED'> {
    const log = await this.claim(logId);
    if (!log) return 'SKIPPED';

    try {
      const result = await runInAsaasLane('standard', () => handler(log), 'webhook');
      await this.prisma.webhookLog.update({
        where: { id: log.id },
        data: {
          status: 'PROCESSED',
          processedAt: new Date(),
          errorMessage: result === 'IGNORED' ? 'IGNORED_EVENT' : null,
          lockedUntil: null,
          nextAttemptAt: null,
        },
      });
      return 'DONE';
    } catch (error) {
      return this.registerFailure(log, error);
    }
  }

  private async registerFailure(log: ClaimedLog, error: unknown): Promise<'RETRY' | 'FAILED'> {
    const code = webhookErrorCode(error);
    const neverSent = error instanceof AsaasApiException && error.kind === 'LOCAL_THROTTLED';
    // Uma recusa local (cooldown) não chegou ao Asaas: não consome tentativa.
    const attempts = neverSent ? Math.max(0, log.attempts - 1) : log.attempts;
    const permanent = PERMANENT_ERRORS.has(code);

    if (!permanent && attempts < this.maxAttempts) {
      let delay = BACKOFF_MS[Math.min(Math.max(attempts - 1, 0), BACKOFF_MS.length - 1)];
      if (error instanceof AsaasApiException && error.details.retryAfterMs) {
        delay = Math.max(delay, error.details.retryAfterMs);
      }
      await this.prisma.webhookLog.update({
        where: { id: log.id },
        data: {
          status: 'RECEIVED',
          attempts,
          errorMessage: 'RETRY_SCHEDULED:' + code,
          nextAttemptAt: new Date(Date.now() + delay),
          lockedUntil: null,
        },
      });
      this.logger.warn(
        `Webhook ${log.event} reagendado (${code}) tentativa=${attempts} log=${log.id}`,
      );
      return 'RETRY';
    }

    await this.prisma.webhookLog.update({
      where: { id: log.id },
      data: {
        status: 'FAILED',
        attempts,
        errorMessage: (permanent ? 'PERMANENT:' : 'GAVE_UP:') + code,
        nextAttemptAt: null,
        lockedUntil: null,
      },
    });
    this.logger.error(
      `[ALERT] Webhook ${log.event} não processado (${permanent ? 'erro permanente' : 'tentativas esgotadas'}: ${code}) log=${log.id}`,
    );
    return 'FAILED';
  }

  /**
   * Reenfileira eventos pendentes/vencidos (entregas que não chegaram à fila,
   * reagendamentos, leases expirados após reinício). Só roda com Redis pronto.
   */
  @Interval('webhook-inbox-relay', 30_000)
  async relayDue(limit = 100): Promise<number> {
    if (this.relayRunning || !this.redisReady()) return 0;
    this.relayRunning = true;
    try {
      const rows = await this.prisma.$queryRaw<Array<{ id: string; attempts: number }>>(Prisma.sql`
        UPDATE webhook_logs
           SET next_attempt_at = now() + interval '5 minutes'
         WHERE id IN (
           SELECT id FROM webhook_logs
            WHERE status = 'RECEIVED'
              AND (locked_until IS NULL OR locked_until < now())
              AND (
                (next_attempt_at IS NOT NULL AND next_attempt_at <= now())
                OR (
                  next_attempt_at IS NULL
                  AND created_at <= (now() AT TIME ZONE 'UTC') - interval '60 seconds'
                  AND created_at >= (now() AT TIME ZONE 'UTC') - ${this.relayMaxAgeDays} * interval '1 day'
                )
              )
            ORDER BY created_at ASC
            LIMIT ${limit}
            FOR UPDATE SKIP LOCKED
         )
        RETURNING id, attempts
      `);
      let enqueued = 0;
      for (const row of rows) {
        if (await this.enqueue(row.id, row.attempts)) enqueued++;
        else break;
      }
      this.lastRelayAt = new Date();
      if (rows.length > 0) {
        this.logger.log(`Relay de webhooks: ${enqueued}/${rows.length} evento(s) reenfileirado(s).`);
      }
      return enqueued;
    } catch (error) {
      this.logger.warn('Relay de webhooks falhou: ' + webhookErrorCode(error));
      return 0;
    } finally {
      this.relayRunning = false;
    }
  }

  async stats() {
    const [byStatus, oldestPending, retryScheduled, gaveUp24h] = await Promise.all([
      this.prisma.webhookLog.groupBy({ by: ['status'], _count: { _all: true } }),
      this.prisma.webhookLog.findFirst({
        where: { status: 'RECEIVED' },
        orderBy: { createdAt: 'asc' },
        select: { createdAt: true },
      }),
      this.prisma.webhookLog.count({
        where: { status: 'RECEIVED', errorMessage: { startsWith: 'RETRY_SCHEDULED:' } },
      }),
      this.prisma.webhookLog.count({
        where: {
          status: 'FAILED',
          createdAt: { gte: new Date(Date.now() - 24 * 3600_000) },
          OR: [
            { errorMessage: { startsWith: 'GAVE_UP:' } },
            { errorMessage: { startsWith: 'PERMANENT:' } },
          ],
        },
      }),
    ]);
    return {
      redisReady: this.redisReady(),
      byStatus: Object.fromEntries(byStatus.map((row) => [row.status, row._count._all])),
      pending: byStatus.find((row) => row.status === 'RECEIVED')?._count._all ?? 0,
      oldestPendingAt: oldestPending?.createdAt?.toISOString() ?? null,
      oldestPendingAgeSeconds: oldestPending
        ? Math.round((Date.now() - oldestPending.createdAt.getTime()) / 1000)
        : null,
      retryScheduled,
      failedFinal24h: gaveUp24h,
      lastRelayAt: this.lastRelayAt?.toISOString() ?? null,
    };
  }
}
