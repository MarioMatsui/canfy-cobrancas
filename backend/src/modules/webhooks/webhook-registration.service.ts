import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Cron } from '@nestjs/schedule';
import { AsaasApiException, AsaasService } from '../../asaas/asaas.service';

const WEBHOOK_NAME = 'CanFy - pagamentos';

/** Eventos tratados pelo processador. */
export const PAYMENT_EVENTS = [
  'PAYMENT_CONFIRMED',
  'PAYMENT_RECEIVED',
  'PAYMENT_OVERDUE',
  'PAYMENT_REFUNDED',
  'PAYMENT_PARTIALLY_REFUNDED',
  'PAYMENT_CHARGEBACK_REQUESTED',
  'PAYMENT_CHARGEBACK_DISPUTE',
  'PAYMENT_AWAITING_CHARGEBACK_REVERSAL',
  'PAYMENT_DELETED',
  'PAYMENT_CREDIT_CARD_CAPTURE_REFUSED',
  'PAYMENT_REPROVED_BY_RISK_ANALYSIS',
  'PAYMENT_RESTORED',
  'PAYMENT_SPLIT_DONE',
  'PAYMENT_SPLIT_CANCELLED',
  'PAYMENT_SPLIT_DIVERGENCE_BLOCK',
  'PAYMENT_SPLIT_DIVERGENCE_BLOCK_FINISHED',
] as const;

/** Campos documentados de GET /v3/webhooks (o token nunca é devolvido). */
type AsaasWebhook = {
  id: string;
  name?: string;
  url?: string;
  email?: string;
  enabled?: boolean;
  interrupted?: boolean;
  apiVersion?: number;
  hasAuthToken?: boolean;
  sendType?: string;
  penalizedRequestsCount?: number;
  events?: string[];
};

type AsaasWebhookList = { data?: AsaasWebhook[] };

type CommercialInfo = { email?: string | null };

type WebhookConfiguration = { url: string; authToken: string };

export type AutoConfigureMode = 'off' | 'verify' | 'configure';

export type WebhookIssue =
  | 'NOT_FOUND'
  | 'AMBIGUOUS'
  | 'DISABLED'
  | 'INTERRUPTED'
  | 'PENALIZED'
  | 'URL_MISMATCH'
  | 'NOT_HTTPS'
  | 'NO_AUTH_TOKEN'
  | 'NOT_SEQUENTIAL'
  | 'MISSING_EVENTS'
  | 'CONFIG_INVALID'
  | 'CHECK_FAILED';

export type WebhookHealth = {
  checkedAt: string;
  mode: AutoConfigureMode;
  found: boolean;
  webhookId: string | null;
  enabled: boolean | null;
  interrupted: boolean | null;
  penalizedRequestsCount: number | null;
  hasAuthToken: boolean | null;
  sendType: string | null;
  urlMatches: boolean | null;
  https: boolean | null;
  missingEvents: string[];
  issues: WebhookIssue[];
  lastAction: 'none' | 'created' | 'updated' | 'refused' | null;
};

/**
 * Configuração do webhook de pagamentos no Asaas.
 *
 * ASAAS_WEBHOOK_AUTO_CONFIGURE:
 * - false: nada é consultado nem alterado.
 * - verify (padrão): somente leitura (GET a cada 15 min) com alertas para
 *   fila interrompida, penalizações, URL/HTTPS/token/eventos divergentes.
 * - true: além de verificar, corrige divergências com PUT apenas quando há
 *   diferença real; une eventos (não remove eventos manuais) e NUNCA envia
 *   interrupted=false — a fila só deve ser reativada manualmente, depois de
 *   corrigida a causa (documentação do Asaas).
 */
@Injectable()
export class WebhookRegistrationService implements OnApplicationBootstrap {
  private readonly logger = new Logger(WebhookRegistrationService.name);
  private lastHealth: WebhookHealth | null = null;
  private lastIssuesKey = '';
  private running = false;
  /** Última escrita recusada pelo Asaas: não é repetida enquanto for igual. */
  private refusedWrite: string | null = null;

  constructor(
    private readonly config: ConfigService,
    private readonly asaas: AsaasService,
  ) {}

  onApplicationBootstrap(): void {
    if (this.mode() === 'off') return;

    // Não bloqueia o boot da API por uma chamada externa.
    const timer = setTimeout(() => {
      void this.reconcileConfiguration();
    }, 1_500);
    timer.unref();
  }

  status(): WebhookHealth | null {
    return this.lastHealth;
  }

  mode(): AutoConfigureMode {
    const value = this.config
      .get<string>('ASAAS_WEBHOOK_AUTO_CONFIGURE', 'verify')
      .trim()
      .toLowerCase();
    if (['false', '0', 'no', 'off'].includes(value)) return 'off';
    if (['true', '1', 'yes', 'on'].includes(value)) return 'configure';
    return 'verify';
  }

  @Cron('*/15 * * * *')
  async reconcileConfiguration(): Promise<void> {
    if (this.mode() === 'off' || this.running) return;
    this.running = true;
    try {
      const run = () => this.ensureConfigured();
      if (typeof this.asaas.runInLane === 'function') {
        await this.asaas.runInLane('background', run, 'webhook-config');
      } else {
        await run();
      }
    } catch (error) {
      // Freio local (cota/cooldown): nenhuma chamada saiu; tenta no próximo ciclo.
      if (error instanceof AsaasApiException && error.kind === 'LOCAL_THROTTLED') return;
      this.report({ ...(this.lastHealth ?? this.emptyHealth([])), checkedAt: new Date().toISOString(), issues: ['CHECK_FAILED'] });
      this.logger.warn(
        'Não foi possível verificar a configuração do webhook no Asaas. ' +
          'Nova tentativa automática; a sincronização periódica continua como contingência.',
      );
    } finally {
      this.running = false;
    }
  }

  async ensureConfigured(): Promise<'skipped' | 'verified' | 'created' | 'updated'> {
    const mode = this.mode();
    if (mode === 'off') return 'skipped';

    const desired = this.resolveConfiguration();
    if (!desired) {
      this.report(this.emptyHealth(['CONFIG_INVALID']));
      return 'skipped';
    }

    const list = await this.asaas.get<AsaasWebhookList>('/webhooks?offset=0&limit=100');
    const webhooks = list.data ?? [];
    const byUrl = webhooks.filter(
      (item) => typeof item.url === 'string' && this.comparableUrl(item.url) === this.comparableUrl(desired.url),
    );
    const byName = webhooks.filter((item) => item.name === WEBHOOK_NAME);
    const candidates = byUrl.length > 0 ? byUrl : byName;

    if (candidates.length > 1) {
      // Mais de um webhook para o mesmo destino: não escolhe por conta própria.
      this.report(this.emptyHealth(['AMBIGUOUS']));
      return 'verified';
    }

    const existing = candidates[0];
    if (!existing) {
      if (mode !== 'configure') {
        this.report(this.emptyHealth(['NOT_FOUND']));
        return 'verified';
      }
      if (!this.urlAllowedForWrite(desired.url)) {
        this.report({ ...this.emptyHealth(['NOT_FOUND', 'NOT_HTTPS']), lastAction: 'refused' });
        return 'skipped';
      }
      const email = await this.resolveNotificationEmail();
      if (!email) {
        this.logger.warn(
          'Webhook Asaas não criado: defina ASAAS_WEBHOOK_EMAIL ou cadastre um e-mail comercial na conta.',
        );
        this.report(this.emptyHealth(['NOT_FOUND']));
        return 'skipped';
      }
      const created = await this.write('create', () =>
        this.asaas.post('/webhooks', {
          name: WEBHOOK_NAME,
          url: desired.url,
          email,
          enabled: true,
          apiVersion: 3,
          authToken: desired.authToken,
          sendType: 'SEQUENTIALLY',
          events: [...PAYMENT_EVENTS],
        }),
      );
      if (!created) {
        this.report({ ...this.emptyHealth(['NOT_FOUND']), lastAction: 'refused' });
        return 'skipped';
      }
      this.logger.log('Webhook de pagamentos do Asaas criado com sucesso.');
      this.report({ ...this.inspect(undefined, desired), lastAction: 'created' });
      return 'created';
    }

    const health = this.inspect(existing, desired);
    if (mode !== 'configure') {
      this.report({ ...health, lastAction: 'none' });
      return 'verified';
    }

    const update: Record<string, unknown> = {};
    if (!health.urlMatches) update.url = desired.url;
    if (existing.sendType !== 'SEQUENTIALLY') update.sendType = 'SEQUENTIALLY';
    if (health.missingEvents.length > 0) {
      update.events = [...new Set([...(existing.events ?? []), ...PAYMENT_EVENTS])];
    }
    if (existing.hasAuthToken === false || Object.keys(update).length > 0) {
      update.authToken = desired.authToken;
    }

    if (Object.keys(update).length === 0) {
      this.report({ ...health, lastAction: 'none' });
      return 'verified';
    }
    if (!this.urlAllowedForWrite(desired.url)) {
      this.report({ ...health, issues: [...new Set([...health.issues, 'NOT_HTTPS' as const])], lastAction: 'refused' });
      return 'skipped';
    }

    const fields = Object.keys(update).sort();
    const updated = await this.write(existing.id + ':' + fields.join(',') + ':' + String(update.events ?? '') + ':' + String(update.url ?? ''), () =>
      this.asaas.put('/webhooks/' + encodeURIComponent(existing.id), update),
    );
    if (!updated) {
      this.report({ ...health, lastAction: 'refused' });
      return 'verified';
    }
    // Só nomes de campos (nunca valores) vão para o log.
    this.logger.log('Webhook de pagamentos do Asaas atualizado: ' + fields.join(', '));
    const after = this.inspect(
      {
        ...existing,
        url: desired.url,
        sendType: 'SEQUENTIALLY',
        hasAuthToken: true,
        events: (update.events as string[] | undefined) ?? existing.events,
      },
      desired,
    );
    this.report({ ...after, lastAction: 'updated' });
    return 'updated';
  }

  /**
   * Executa uma escrita no Asaas. Se o Asaas recusar (4xx), a mesma escrita
   * não é repetida nos ciclos seguintes — só volta a ser tentada quando a
   * configuração desejada mudar ou o processo reiniciar. Falhas transitórias
   * propagam e são tentadas no próximo ciclo.
   */
  private async write(key: string, fn: () => Promise<unknown>): Promise<boolean> {
    if (this.refusedWrite === key) return false;
    try {
      await fn();
      this.refusedWrite = null;
      return true;
    } catch (error) {
      if (
        error instanceof AsaasApiException &&
        ['VALIDATION', 'FINANCIAL_RESTRICTION', 'AUTH', 'NOT_FOUND'].includes(error.kind)
      ) {
        this.refusedWrite = key;
        this.logger.error(
          `[ALERT] FIRING WEBHOOK_CONFIG_WRITE_REFUSED: o Asaas recusou a alteração do webhook (HTTP ${error.providerStatus ?? '?'}, ${error.kind}). Ajuste manualmente no painel do Asaas.`,
        );
        return false;
      }
      throw error;
    }
  }

  private inspect(existing: AsaasWebhook | undefined, desired: WebhookConfiguration): WebhookHealth {
    const health = this.emptyHealth([]);
    if (!existing) {
      return { ...health, found: true, urlMatches: true, https: desired.url.startsWith('https://'), hasAuthToken: true, enabled: true, interrupted: false, sendType: 'SEQUENTIALLY' };
    }
    const issues: WebhookIssue[] = [];
    const urlMatches = typeof existing.url === 'string' && this.normalizeUrl(existing.url) === desired.url;
    const https = typeof existing.url === 'string' && existing.url.trim().toLowerCase().startsWith('https://');
    const missingEvents = PAYMENT_EVENTS.filter((event) => !(existing.events ?? []).includes(event));
    if (existing.enabled === false) issues.push('DISABLED');
    if (existing.interrupted === true) issues.push('INTERRUPTED');
    if ((existing.penalizedRequestsCount ?? 0) > 0) issues.push('PENALIZED');
    if (!urlMatches) issues.push('URL_MISMATCH');
    if (!https) issues.push('NOT_HTTPS');
    if (existing.hasAuthToken === false) issues.push('NO_AUTH_TOKEN');
    if (existing.sendType && existing.sendType !== 'SEQUENTIALLY') issues.push('NOT_SEQUENTIAL');
    if (missingEvents.length > 0) issues.push('MISSING_EVENTS');
    return {
      ...health,
      found: true,
      webhookId: existing.id,
      enabled: existing.enabled ?? null,
      interrupted: existing.interrupted ?? null,
      penalizedRequestsCount: existing.penalizedRequestsCount ?? null,
      hasAuthToken: existing.hasAuthToken ?? null,
      sendType: existing.sendType ?? null,
      urlMatches,
      https,
      missingEvents,
      issues,
    };
  }

  private emptyHealth(issues: WebhookIssue[]): WebhookHealth {
    return {
      checkedAt: new Date().toISOString(),
      mode: this.mode(),
      found: false,
      webhookId: null,
      enabled: null,
      interrupted: null,
      penalizedRequestsCount: null,
      hasAuthToken: null,
      sendType: null,
      urlMatches: null,
      https: null,
      missingEvents: [],
      issues,
      lastAction: null,
    };
  }

  /** Registra o estado e alerta só quando o conjunto de problemas muda. */
  private report(health: WebhookHealth) {
    this.lastHealth = health;
    const key = [...health.issues].sort().join(',');
    if (key === this.lastIssuesKey) return;
    this.lastIssuesKey = key;
    if (health.issues.length === 0) {
      this.logger.log('[ALERT] RESOLVED WEBHOOK_CONFIG: webhook de pagamentos do Asaas sem pendências.');
      return;
    }
    const critical = health.issues.some((issue) =>
      ['INTERRUPTED', 'NOT_FOUND', 'DISABLED', 'NOT_HTTPS', 'URL_MISMATCH', 'AMBIGUOUS', 'NO_AUTH_TOKEN'].includes(issue),
    );
    const message =
      `[ALERT] FIRING WEBHOOK_CONFIG: ${health.issues.join(', ')}` +
      (health.missingEvents.length > 0 ? ` (eventos ausentes: ${health.missingEvents.join(', ')})` : '') +
      (health.issues.includes('INTERRUPTED')
        ? '. Fila interrompida no Asaas: corrija a causa e reative manualmente no painel do Asaas.'
        : '');
    if (critical) this.logger.error(message);
    else this.logger.warn(message);
  }

  /**
   * Em produção o Asaas exige destino estável: sem HTTPS a URL é recusada
   * (redirecionamentos 3xx não são seguidos e contam como falha).
   */
  private urlAllowedForWrite(url: string): boolean {
    if (url.startsWith('https://')) return true;
    const apiUrl = this.config.get<string>('ASAAS_API_URL', '').toLowerCase();
    const production = !apiUrl.includes('sandbox');
    if (production) {
      this.logger.error('Webhook não alterado: a URL de produção precisa usar HTTPS.');
      return false;
    }
    return true;
  }

  private resolveConfiguration(): WebhookConfiguration | null {
    const authToken = this.config.get<string>('WEBHOOK_SECRET', '').trim();
    const apiKey = this.config.get<string>('ASAAS_API_KEY', '').trim();

    if (
      authToken.length < 32 ||
      authToken.length > 255 ||
      /\s/.test(authToken) ||
      (apiKey && authToken === apiKey)
    ) {
      this.logger.warn(
        'Webhook Asaas não verificado: WEBHOOK_SECRET precisa ter 32-255 caracteres, sem espaços, e ser diferente da API key.',
      );
      return null;
    }

    const url = this.resolveWebhookUrl();
    if (!url) {
      this.logger.warn('Webhook Asaas não verificado: não há URL pública válida.');
      return null;
    }

    return { url, authToken };
  }

  private resolveWebhookUrl(): string | null {
    const explicit = this.config.get<string>('ASAAS_WEBHOOK_URL', '').trim();
    if (explicit) {
      return this.validatePublicUrl(explicit);
    }

    const frontend = this.config
      .get<string>('FRONTEND_URL', '')
      .split(',')
      .map((value) => value.trim())
      .find(Boolean);

    if (!frontend) return null;

    try {
      const url = new URL(frontend);
      url.pathname = '/api/webhooks/asaas';
      url.search = '';
      url.hash = '';
      return this.validatePublicUrl(url.toString());
    } catch {
      return null;
    }
  }

  private validatePublicUrl(value: string): string | null {
    try {
      const url = new URL(value);
      if (url.protocol !== 'https:' && url.protocol !== 'http:') {
        return null;
      }

      const hostname = url.hostname.toLowerCase();
      if (hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1') {
        return null;
      }

      return this.normalizeUrl(url.toString());
    } catch {
      return null;
    }
  }

  private normalizeUrl(value: string): string {
    return value.trim().replace(/\/+$/, '');
  }

  /** Igualdade de destino ignorando o esquema (http e https do mesmo endereço). */
  private comparableUrl(value: string): string {
    return this.normalizeUrl(value).replace(/^https?:\/\//i, '').toLowerCase();
  }

  private async resolveNotificationEmail(): Promise<string | null> {
    const configured = this.config.get<string>('ASAAS_WEBHOOK_EMAIL', '').trim();
    if (this.isEmail(configured)) {
      return configured;
    }

    try {
      const info = await this.asaas.get<CommercialInfo>('/myAccount/commercialInfo/');
      const email = info.email?.trim() ?? '';
      return this.isEmail(email) ? email : null;
    } catch {
      this.logger.warn(
        'Não foi possível recuperar o e-mail comercial da conta Asaas para criar o webhook.',
      );
      return null;
    }
  }

  private isEmail(value: string): boolean {
    return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
  }
}
