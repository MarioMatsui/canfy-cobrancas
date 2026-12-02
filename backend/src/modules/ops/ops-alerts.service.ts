import { Injectable, Logger } from '@nestjs/common';
import { Interval } from '@nestjs/schedule';
import { AsaasService } from '../../asaas/asaas.service';
import { PrismaService } from '../../common/prisma/prisma.service';
import { SyncService } from '../sync/sync.service';
import { WebhookInboxService } from '../webhooks/webhook-inbox.service';
import { WebhookRegistrationService } from '../webhooks/webhook-registration.service';

export type OpsAlert = {
  key: string;
  severity: 'critical' | 'warning';
  message: string;
  since: string;
};

const REALERT_MS = 60 * 60_000;
const INBOX_BACKLOG_SECONDS = 10 * 60;
const SYNC_STALE_MS = 15 * 60_000;
const QUOTA_LOW_RATIO = 0.1;
const AUTH_FAILURE_WINDOW_MS = 10 * 60_000;
const START_FAILURE_WINDOW_MS = 15 * 60_000;
const START_FAILURE_THRESHOLD = 5;

/**
 * Alertas operacionais por log (`[ALERT] FIRING|RESOLVED <CHAVE>`), avaliados
 * a cada minuto, com deduplicação e reaviso a cada 60 min enquanto ativos.
 * Não usa canais externos: o encaminhamento (e-mail, chat) depende de
 * autorização e pode ser feito por quem coleta os logs do PM2.
 * Problemas de configuração do webhook são alertados pelo próprio
 * WebhookRegistrationService e aparecem aqui só na lista de ativos.
 */
@Injectable()
export class OpsAlertsService {
  private readonly logger = new Logger('OpsAlerts');
  private readonly startedAt = Date.now();
  private readonly active = new Map<string, OpsAlert & { lastLoggedAt: number }>();
  private evaluating = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly asaas: AsaasService,
    private readonly inbox: WebhookInboxService,
    private readonly registration: WebhookRegistrationService,
    private readonly sync: SyncService,
  ) {}

  list(): OpsAlert[] {
    const alerts: OpsAlert[] = [...this.active.values()].map(({ lastLoggedAt: _ignored, ...alert }) => alert);
    const webhook = this.registration.status();
    if (webhook && webhook.issues.length > 0) {
      alerts.push({
        key: webhook.issues.includes('INTERRUPTED') ? 'WEBHOOK_QUEUE_INTERRUPTED' : 'WEBHOOK_CONFIG_DRIFT',
        severity: webhook.issues.some((issue) => issue !== 'PENALIZED' && issue !== 'MISSING_EVENTS' && issue !== 'CHECK_FAILED')
          ? 'critical'
          : 'warning',
        message: 'Webhook do Asaas: ' + webhook.issues.join(', '),
        since: webhook.checkedAt,
      });
    }
    return alerts;
  }

  @Interval('ops-alerts', 60_000)
  async evaluate(now = Date.now()): Promise<OpsAlert[]> {
    if (this.evaluating) return this.list();
    this.evaluating = true;
    try {
      const firing = await this.collect(now);
      for (const [key, alert] of firing) {
        const current = this.active.get(key);
        if (!current) {
          this.active.set(key, { ...alert, since: new Date(now).toISOString(), lastLoggedAt: now });
          this.log(alert.severity, `[ALERT] FIRING ${key}: ${alert.message}`);
        } else {
          current.message = alert.message;
          current.severity = alert.severity;
          if (now - current.lastLoggedAt >= REALERT_MS) {
            current.lastLoggedAt = now;
            this.log(alert.severity, `[ALERT] FIRING ${key} (ativo desde ${current.since}): ${alert.message}`);
          }
        }
      }
      for (const key of [...this.active.keys()]) {
        if (!firing.has(key)) {
          this.active.delete(key);
          this.logger.log(`[ALERT] RESOLVED ${key}`);
        }
      }
      return this.list();
    } catch {
      this.logger.warn('Avaliação de alertas operacionais falhou; nova tentativa no próximo minuto.');
      return this.list();
    } finally {
      this.evaluating = false;
    }
  }

  private log(severity: OpsAlert['severity'], message: string) {
    if (severity === 'critical') this.logger.error(message);
    else this.logger.warn(message);
  }

  private async collect(now: number): Promise<Map<string, Omit<OpsAlert, 'since'>>> {
    const firing = new Map<string, Omit<OpsAlert, 'since'>>();
    const fire = (key: string, severity: OpsAlert['severity'], message: string) =>
      firing.set(key, { key, severity, message });

    // Redis / inbox de webhooks.
    const inbox = await this.inbox.stats();
    if (!inbox.redisReady) {
      fire('REDIS_UNAVAILABLE', 'critical',
        'Redis indisponível: webhooks continuam sendo gravados no banco e serão processados quando o Redis voltar.');
    }
    if ((inbox.oldestPendingAgeSeconds ?? 0) > INBOX_BACKLOG_SECONDS) {
      fire('INBOX_BACKLOG', 'warning',
        `${inbox.pending} evento(s) de webhook pendente(s); o mais antigo há ${Math.round((inbox.oldestPendingAgeSeconds ?? 0) / 60)} min.`);
    }
    if (inbox.failedFinal24h > 0) {
      fire('WEBHOOK_GAVE_UP', 'warning',
        `${inbox.failedFinal24h} evento(s) de webhook sem processamento nas últimas 24h; ver CLI "webhooks".`);
    }

    // Asaas: limites e autenticação.
    const ops = this.asaas.opsSnapshot();
    for (const state of ops.governor) {
      if (state.accountCooldownUntil && Date.parse(state.accountCooldownUntil) > now) {
        fire(`ASAAS_RATE_LIMITED:${state.credential}`, 'warning',
          `Chamadas ao Asaas em espera (${state.accountCooldownKind}) até ${state.accountCooldownUntil}.`);
      }
      const headers = state.lastRateLimitHeaders;
      if (headers?.limit && headers.remaining != null && headers.resetAt &&
          Date.parse(headers.resetAt) > now && headers.remaining / headers.limit < QUOTA_LOW_RATIO) {
        fire(`ASAAS_QUOTA_LOW:${state.credential}`, 'warning',
          `Cota do Asaas baixa: ${headers.remaining}/${headers.limit} até ${headers.resetAt}.`);
      }
    }
    const lastError = ops.metrics.lastError;
    if (lastError?.kind === 'AUTH' && now - Date.parse(lastError.at) < AUTH_FAILURE_WINDOW_MS) {
      fire('ASAAS_AUTH_FAILURE', 'critical', `Asaas recusou a autenticação em ${lastError.route}.`);
    }

    // Sincronização periódica.
    const sync = this.sync.status();
    const lastSyncAt = sync.lastChargeSync ? Date.parse(sync.lastChargeSync.at) : this.startedAt;
    if (now - lastSyncAt > SYNC_STALE_MS) {
      fire('SYNC_STALE', 'warning',
        `Sincronização de cobranças sem ciclo concluído há ${Math.round((now - lastSyncAt) / 60_000)} min.`);
    }

    // Restrições de recebimento de split observadas no Asaas.
    const restricted = await this.prisma.subaccount.count({ where: { splitRestrictionCode: { not: null } } });
    if (restricted > 0) {
      fire('SPLIT_WALLET_RESTRICTED', 'warning',
        `${restricted} subconta(s) com restrição de recebimento de split registrada pelo Asaas.`);
    }

    // Falhas ao iniciar pagamento no checkout.
    const startFailures = await this.prisma.payment.count({
      where: {
        status: 'FAILED',
        createdAt: { gte: new Date(now - START_FAILURE_WINDOW_MS) },
        failureReason: { startsWith: 'ASAAS_' },
      },
    });
    if (startFailures >= START_FAILURE_THRESHOLD) {
      fire('PAYMENT_START_FAILURE_SPIKE', 'critical',
        `${startFailures} falha(s) do Asaas ao iniciar pagamentos nos últimos 15 min.`);
    }

    return firing;
  }
}
