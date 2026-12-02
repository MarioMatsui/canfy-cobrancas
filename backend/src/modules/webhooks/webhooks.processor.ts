import { Process, Processor } from '@nestjs/bull';
import { Logger } from '@nestjs/common';
import { PaymentStatus, Prisma } from '@prisma/client';
import { Job } from 'bull';
import { PrismaService } from '../../common/prisma/prisma.service';
import { AsaasService } from '../../asaas/asaas.service';
import { nextProviderCheckAt } from '../payments-domain/check-schedule';
import {
  StateContext,
  applyPaymentState,
  lockCharge,
  recordStateEvent,
  writeSplitResults,
} from '../payments-domain/payment-state.writer';
import { PAID_PAYMENT_STATUSES } from '../payments-domain/payment-transitions';
import {
  AsaasPaymentDetail,
  PAYMENT_WITH_SPLITS_INCLUDE,
  refreshPaymentFromProvider,
} from '../payments-domain/provider-sync';
import { ProviderSplitRow } from '../payments-domain/split-status';
import {
  clearSplitRestriction,
  recordSplitRestriction,
} from '../payments-domain/split-restrictions';
import { AsaasWebhookPayload, isValidPayload } from './webhooks.service';
import { InboxHandlerResult, WebhookInboxService } from './webhook-inbox.service';

/** Eventos que alteram o estado de um grupo parcelado (conciliado por GET). */
const INSTALLMENT_GROUP_EVENTS = new Set([
  'PAYMENT_CONFIRMED', 'PAYMENT_RECEIVED', 'PAYMENT_OVERDUE',
  'PAYMENT_REFUNDED', 'PAYMENT_PARTIALLY_REFUNDED', 'PAYMENT_DELETED', 'PAYMENT_RESTORED',
  'PAYMENT_CREDIT_CARD_CAPTURE_REFUSED', 'PAYMENT_REPROVED_BY_RISK_ANALYSIS',
  'PAYMENT_SPLIT_DONE', 'PAYMENT_SPLIT_CANCELLED',
  'PAYMENT_SPLIT_DIVERGENCE_BLOCK', 'PAYMENT_SPLIT_DIVERGENCE_BLOCK_FINISHED',
]);

const SPLIT_EVENTS = new Set([
  'PAYMENT_SPLIT_DONE', 'PAYMENT_SPLIT_CANCELLED',
  'PAYMENT_SPLIT_DIVERGENCE_BLOCK', 'PAYMENT_SPLIT_DIVERGENCE_BLOCK_FINISHED',
]);

/** Eventos informativos: registrados sem alterar estado financeiro. */
const NO_STATE_CHANGE_EVENTS = new Set([
  'PAYMENT_CREATED', 'PAYMENT_UPDATED', 'PAYMENT_AWAITING_RISK_ANALYSIS',
  'PAYMENT_APPROVED_BY_RISK_ANALYSIS', 'PAYMENT_AUTHORIZED', 'PAYMENT_ANTICIPATED',
  'PAYMENT_REFUND_IN_PROGRESS', 'PAYMENT_REFUND_DENIED', 'PAYMENT_RECEIVED_IN_CASH_UNDONE',
  'PAYMENT_DUNNING_REQUESTED', 'PAYMENT_DUNNING_RECEIVED', 'PAYMENT_BANK_SLIP_VIEWED',
  'PAYMENT_BANK_SLIP_CANCELLED', 'PAYMENT_CHECKOUT_VIEWED',
]);

/** externalReference gravado pelo checkout no POST /payments. */
const CANFY_EXTERNAL_REFERENCE =
  /^canfy-payment-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;

const CHARGEBACK_EVENTS = new Set([
  'PAYMENT_CHARGEBACK_REQUESTED', 'PAYMENT_CHARGEBACK_DISPUTE',
  'PAYMENT_AWAITING_CHARGEBACK_REVERSAL',
]);

type WebhookPayment = NonNullable<AsaasWebhookPayload['payment']>;

@Processor('webhooks')
export class WebhooksProcessor {
  private readonly logger = new Logger(WebhooksProcessor.name);

  constructor(
    private prisma: PrismaService,
    private asaas: AsaasService,
    private inbox: WebhookInboxService,
  ) {}

  /**
   * Jobs carregam apenas o id do log; o payload é lido do banco. Jobs antigos
   * (com o payload completo) continuam compatíveis porque também trazem
   * webhookLogId.
   */
  @Process('process')
  async handleWebhookEvent(job: Job<{ webhookLogId: string }>) {
    const logId = job.data?.webhookLogId;
    if (!logId) return;
    await this.inbox.process(logId, (log) =>
      this.processEvent(log.payload as unknown as AsaasWebhookPayload, log.id),
    );
  }

  async processEvent(
    payload: AsaasWebhookPayload,
    webhookLogId: string,
  ): Promise<InboxHandlerResult> {
    if (!isValidPayload(payload)) throw new Error('INVALID_PAYLOAD');
    const { event, payment } = payload;
    const ctx: StateContext = {
      source: 'WEBHOOK',
      reference: event + ' log=' + webhookLogId,
    };
    this.logger.log('Processando webhook: ' + event);

    if (!payment) {
      this.logger.warn('Evento sem cobrança associada: ' + event);
      return 'IGNORED';
    }

    // Tentativa do checkout cujo POST teve resultado incerto: o Asaas criou a
    // cobrança, mas o id não chegou a ser gravado. O externalReference do
    // evento identifica a tentativa local; vinculá-la antes do roteamento faz
    // os caminhos normais (inclusive parcelamentos) a encontrarem.
    await this.linkByExternalReference(payment, ctx);

    // Events may refer to any member of the group, not only the first ID.
    // Never mark an installment sale paid from one PAYMENT_CONFIRMED.
    if (INSTALLMENT_GROUP_EVENTS.has(event)) {
      const grouped = await this.prisma.payment.findFirst({
        where: {
          provider: 'ASAAS',
          OR: [
            { providerPaymentId: payment.id },
            ...(payment.installment ? [{ providerInstallmentId: payment.installment }] : []),
            { installmentPayments: { some: { providerPaymentId: payment.id } } },
          ],
          providerInstallmentId: { not: null },
        },
        select: { id: true },
      });
      if (grouped) {
        await this.attachLogToPayment(webhookLogId, grouped.id);
        const outcome = await refreshPaymentFromProvider(this.prisma, this.asaas, grouped.id, ctx);
        await this.reschedule(grouped.id, outcome.pendingSplits);
        return 'PROCESSED';
      }
    }

    if (CHARGEBACK_EVENTS.has(event)) {
      const local = await this.findPayment(payment.id);
      if (local) await this.attachLogToPayment(webhookLogId, local.id);
      // Chargeback solicitado/em disputa ainda não é reembolso definitivo.
      // A documentação do Asaas prevê tanto reversão para CONFIRMED/RECEIVED
      // quanto evolução posterior para PAYMENT_REFUNDED. Mantemos o estado
      // financeiro atual e deixamos o evento final decidir a transição.
      this.logger.warn(
        'Chargeback em andamento; estado do pagamento preservado até evento conclusivo.',
      );
      return 'PROCESSED';
    }

    if (NO_STATE_CHANGE_EVENTS.has(event)) {
      const local = await this.findPayment(payment.id);
      if (local) await this.attachLogToPayment(webhookLogId, local.id);
      return 'IGNORED';
    }

    switch (event) {
      case 'PAYMENT_CONFIRMED':
      case 'PAYMENT_RECEIVED':
        await this.handlePaymentConfirmed(event, payment, webhookLogId, ctx);
        return 'PROCESSED';
      case 'PAYMENT_OVERDUE':
        await this.handleSimpleTransition(payment, webhookLogId, ctx, PaymentStatus.OVERDUE);
        return 'PROCESSED';
      case 'PAYMENT_REFUNDED':
        await this.handlePaymentRefunded(payment, webhookLogId, ctx);
        return 'PROCESSED';
      case 'PAYMENT_PARTIALLY_REFUNDED':
        await this.handlePartialRefund(payment, webhookLogId, ctx);
        return 'PROCESSED';
      case 'PAYMENT_DELETED':
        await this.handleSimpleTransition(payment, webhookLogId, ctx, PaymentStatus.CANCELLED);
        return 'PROCESSED';
      case 'PAYMENT_CREDIT_CARD_CAPTURE_REFUSED':
      case 'PAYMENT_REPROVED_BY_RISK_ANALYSIS':
        await this.handleSimpleTransition(payment, webhookLogId, ctx, PaymentStatus.FAILED);
        return 'PROCESSED';
      case 'PAYMENT_RESTORED':
        await this.handleSimpleTransition(payment, webhookLogId, ctx, PaymentStatus.PENDING);
        return 'PROCESSED';
      case 'PAYMENT_SPLIT_DONE':
      case 'PAYMENT_SPLIT_CANCELLED':
      case 'PAYMENT_SPLIT_DIVERGENCE_BLOCK':
      case 'PAYMENT_SPLIT_DIVERGENCE_BLOCK_FINISHED':
        await this.handleSplitEvent(payload, payment, webhookLogId, ctx);
        return 'PROCESSED';
      default:
        this.logger.warn('Evento não tratado: ' + event);
        return 'IGNORED';
    }
  }

  private async handlePaymentConfirmed(
    event: string,
    payment: WebhookPayment,
    webhookLogId: string,
    ctx: StateContext,
  ) {
    const localPayment = await this.findPayment(payment.id);
    if (!localPayment) {
      await this.handleLegacyPaymentConfirmed(payment, ctx);
      return;
    }
    await this.attachLogToPayment(webhookLogId, localPayment.id);

    // O GET é a fonte de verdade (o evento pode ser antigo). Se o Asaas não
    // responder, usa o objeto do próprio evento, que é a cobrança naquele
    // momento; as regras de transição impedem regressões.
    let remote: AsaasPaymentDetail | undefined;
    try {
      remote = await this.asaas.get<AsaasPaymentDetail>(
        '/payments/' + encodeURIComponent(payment.id),
      );
    } catch {
      this.logger.warn('Não foi possível buscar os detalhes financeiros do pagamento.');
    }
    const outcome = await refreshPaymentFromProvider(
      this.prisma,
      this.asaas,
      localPayment.id,
      ctx,
      remote
        ? { remote, mode: 'SNAPSHOT' }
        : {
            remote: {
              ...payment,
              status:
                event === 'PAYMENT_RECEIVED' || payment.status === 'RECEIVED'
                  ? 'RECEIVED'
                  : 'CONFIRMED',
            },
            mode: 'EVENT',
          },
    );
    await this.reschedule(localPayment.id, outcome.pendingSplits);
    if (PAID_PAYMENT_STATUSES.has(outcome.status)) {
      this.logger.log('Pagamento novo confirmado via Payment.');
    }
  }

  private async handleSimpleTransition(
    payment: WebhookPayment,
    webhookLogId: string,
    ctx: StateContext,
    target: PaymentStatus,
  ) {
    const localPayment = await this.findPayment(payment.id);
    if (!localPayment) {
      if (target === PaymentStatus.OVERDUE) {
        // Cobrança legada: só vence o que ainda estava pendente.
        await this.prisma.charge.updateMany({
          where: { asaasId: payment.id, status: 'PENDING' },
          data: { status: 'OVERDUE' },
        });
      }
      return;
    }
    await this.attachLogToPayment(webhookLogId, localPayment.id);
    const result = await this.prisma.$transaction((tx) =>
      applyPaymentState(tx, {
        paymentId: localPayment.id,
        target,
        mode: 'EVENT',
        ...(target === PaymentStatus.FAILED ? { failureReason: 'PROVIDER_PAYMENT_FAILED' } : {}),
        ...ctx,
      }),
    );
    if (result.conflict) {
      // Evento contraditório com o estado local (ex.: remoção de cobrança
      // já paga): agenda conferência imediata pelo GET na sincronização.
      await this.prisma.payment.update({
        where: { id: localPayment.id },
        data: { providerNextCheckAt: new Date() },
      });
      return;
    }
    await this.reschedule(localPayment.id, false);
  }

  private async handlePaymentRefunded(
    payment: WebhookPayment,
    webhookLogId: string,
    ctx: StateContext,
  ) {
    const localPayment = await this.findPayment(payment.id);
    if (!localPayment) {
      await this.prisma.charge.updateMany({
        where: { asaasId: payment.id },
        data: { orderStatus: 'REFUNDED', status: 'REFUNDED' },
      });
      return;
    }
    await this.attachLogToPayment(webhookLogId, localPayment.id);
    await this.prisma.$transaction(async (tx) => {
      // O pedido só vira REFUNDED se nenhum outro pagamento válido existir.
      await applyPaymentState(tx, {
        paymentId: localPayment.id,
        target: PaymentStatus.REFUNDED,
        mode: 'EVENT',
        ...ctx,
      });
      // O estorno reverte as transferências de split: atualiza os repasses
      // já registrados com a evidência do evento.
      if (Array.isArray(payment.split)) {
        await writeSplitResults(tx, {
          chargeId: localPayment.chargeId,
          paymentId: localPayment.id,
          chargeSplits: localPayment.charge.splits,
          providerSplits: payment.split,
          expectedRowsPerRecipient: 1,
          mode: 'EVENT',
          onlyExisting: true,
          ...ctx,
        });
      }
    });
    await this.reschedule(localPayment.id, false);
  }

  private async handlePartialRefund(
    payment: WebhookPayment,
    webhookLogId: string,
    ctx: StateContext,
  ) {
    const localPayment = await this.findPayment(payment.id);
    if (!localPayment) return;
    await this.attachLogToPayment(webhookLogId, localPayment.id);
    // Estorno parcial não muda o status do pagamento (continua pago com valor
    // menor). Registra para auditoria e atualiza repasses com a evidência.
    await this.prisma.$transaction(async (tx) => {
      await recordStateEvent(tx, {
        entity: 'PAYMENT',
        entityId: localPayment.id,
        paymentId: localPayment.id,
        chargeId: localPayment.chargeId,
        fromStatus: localPayment.status,
        toStatus: 'PARTIALLY_REFUNDED',
        ...ctx,
      });
      if (Array.isArray(payment.split)) {
        await writeSplitResults(tx, {
          chargeId: localPayment.chargeId,
          paymentId: localPayment.id,
          chargeSplits: localPayment.charge.splits,
          providerSplits: payment.split,
          expectedRowsPerRecipient: 1,
          mode: 'EVENT',
          onlyExisting: true,
          ...ctx,
        });
      }
    });
    this.logger.warn('Estorno parcial registrado; revisar valores com o financeiro.');
  }

  /**
   * PAYMENT_SPLIT_*: um evento por split (additionalInfo.splitId). O objeto
   * da cobrança no evento traz o array `split`; cada repasse é identificado
   * pela wallet do destinatário.
   */
  private async handleSplitEvent(
    payload: AsaasWebhookPayload,
    payment: WebhookPayment,
    webhookLogId: string,
    ctx: StateContext,
  ) {
    const splitId = typeof payload.additionalInfo?.splitId === 'string'
      ? payload.additionalInfo.splitId
      : undefined;
    let rows: ProviderSplitRow[] | undefined = Array.isArray(payment.split)
      ? payment.split.map((row) => ({ ...row }))
      : undefined;
    if (rows && splitId && payload.event === 'PAYMENT_SPLIT_DONE') {
      const row = rows.find((item) => item.id === splitId);
      if (row) row.status = 'DONE';
    }

    const localPayment = await this.findPayment(payment.id);
    if (localPayment) {
      await this.attachLogToPayment(webhookLogId, localPayment.id);
      const knownRow = !splitId || rows?.some((row) => row.id === splitId);
      if (!rows || !knownRow || !PAID_PAYMENT_STATUSES.has(localPayment.status)) {
        // Sem dados suficientes no evento (ou pagamento ainda não confirmado
        // localmente): uma leitura direta resolve o estado completo.
        const outcome = await refreshPaymentFromProvider(this.prisma, this.asaas, localPayment.id, ctx);
        await this.reschedule(localPayment.id, outcome.pendingSplits);
        return;
      }
      const outcome = await this.prisma.$transaction(async (tx) => {
        const result = await writeSplitResults(tx, {
          chargeId: localPayment.chargeId,
          paymentId: localPayment.id,
          chargeSplits: localPayment.charge.splits,
          providerSplits: rows,
          expectedRowsPerRecipient: 1,
          mode: 'EVENT',
          ...ctx,
        });
        await this.applyRestrictionEvidence(tx, result);
        return tx.splitResult.count({ where: { paymentId: localPayment.id, status: 'PENDING' } });
      });
      await this.reschedule(localPayment.id, outcome > 0);
      return;
    }

    // Cobrança legada (sem Payment): repasses ligados apenas à Charge.
    const charge = await this.prisma.charge.findFirst({
      where: { asaasId: payment.id },
      include: { splits: { include: { subaccount: true } } },
    });
    if (!charge || !rows) return;
    await this.prisma.$transaction(async (tx) => {
      const result = await writeSplitResults(tx, {
        chargeId: charge.id,
        paymentId: null,
        chargeSplits: charge.splits,
        providerSplits: rows,
        mode: 'EVENT',
        onlyExisting: true,
        ...ctx,
      });
      await this.applyRestrictionEvidence(tx, result);
    });
  }

  private async applyRestrictionEvidence(
    tx: Prisma.TransactionClient,
    result: { completedWalletIds: string[]; unableWalletIds: string[] },
  ) {
    await clearSplitRestriction(tx, result.completedWalletIds);
    if (result.unableWalletIds.length > 0) {
      await recordSplitRestriction(tx, result.unableWalletIds, 'WALLET_UNABLE_TO_RECEIVE');
    }
  }

  private async linkByExternalReference(payment: WebhookPayment, ctx: StateContext) {
    const match = CANFY_EXTERNAL_REFERENCE.exec(payment.externalReference ?? '');
    if (!match) return;
    const alreadyLinked = await this.prisma.payment.findFirst({
      where: { provider: 'ASAAS', providerPaymentId: payment.id },
      select: { id: true },
    });
    if (alreadyLinked) return;
    const attempt = await this.prisma.payment.findUnique({
      where: { id: match[1] },
      select: { id: true, chargeId: true },
    });
    if (!attempt) return;

    await this.prisma.$transaction(async (tx) => {
      await lockCharge(tx, attempt.chargeId);
      const current = await tx.payment.findUnique({
        where: { id: attempt.id },
        select: { provider: true, providerPaymentId: true, status: true },
      });
      if (
        !current ||
        current.provider !== 'ASAAS' ||
        current.providerPaymentId !== null ||
        (current.status !== PaymentStatus.FAILED && current.status !== PaymentStatus.PENDING)
      ) {
        return;
      }
      // Linha de base aberta; o status real vem do handler do evento (GET).
      await tx.payment.update({
        where: { id: attempt.id },
        data: {
          providerPaymentId: payment.id,
          providerInstallmentId: payment.installment ?? null,
          status: PaymentStatus.PENDING,
          failureReason: null,
        },
      });
      await recordStateEvent(tx, {
        entity: 'PAYMENT',
        entityId: attempt.id,
        paymentId: attempt.id,
        chargeId: attempt.chargeId,
        fromStatus: current.status,
        toStatus: PaymentStatus.PENDING,
        source: ctx.source,
        reference: 'linked-by-external-reference ' + (ctx.reference ?? ''),
      });
      this.logger.warn(
        'Tentativa do checkout com resultado incerto vinculada pelo externalReference do webhook.',
      );
    });
  }

  private findPayment(providerPaymentId: string) {
    return this.prisma.payment.findFirst({
      where: { provider: 'ASAAS', providerPaymentId },
      include: PAYMENT_WITH_SPLITS_INCLUDE,
    });
  }

  private async attachLogToPayment(webhookLogId: string, paymentId: string) {
    await this.prisma.webhookLog.update({
      where: { id: webhookLogId },
      data: { paymentId },
    });
  }

  /** Mantém a agenda da sincronização coerente com o estado após o evento. */
  private async reschedule(paymentId: string, pendingSplits: boolean) {
    const payment = await this.prisma.payment.findUnique({
      where: { id: paymentId },
      select: { status: true, createdAt: true, paidAt: true, installments: true },
    });
    if (!payment) return;
    await this.prisma.payment.update({
      where: { id: paymentId },
      data: {
        providerCheckedAt: new Date(),
        providerNextCheckAt: nextProviderCheckAt({ ...payment, pendingSplits }),
      },
    });
  }

  private async handleLegacyPaymentConfirmed(payment: WebhookPayment, ctx: StateContext) {
    let details: AsaasPaymentDetail = {};
    try {
      details = await this.asaas.get<AsaasPaymentDetail>(
        '/payments/' + encodeURIComponent(payment.id),
      );
    } catch {
      this.logger.warn('Não foi possível buscar detalhes do pagamento legado.');
    }

    let charge = await this.prisma.charge.findFirst({
      where: { asaasId: payment.id },
      include: { splits: { include: { subaccount: true } } },
    });

    if (!charge && details.paymentLink) {
      charge = await this.prisma.charge.findFirst({
        where: { asaasId: details.paymentLink, chargeType: 'REUSABLE' },
        include: { splits: { include: { subaccount: true } } },
      });
    }

    if (!charge) {
      this.logger.warn('Pagamento sem Payment novo e sem Charge legada correspondente.');
      return;
    }

    const status = payment.status === 'RECEIVED' || details.status === 'RECEIVED'
      ? 'RECEIVED'
      : 'CONFIRMED';
    const legacyCharge = charge;
    await this.prisma.$transaction(async (tx) => {
      await tx.charge.update({
        where: { id: legacyCharge.id },
        data: {
          orderStatus: 'PAID',
          // Nunca rebaixa RECEIVED para CONFIRMED.
          status: legacyCharge.status === 'RECEIVED' ? 'RECEIVED' : status,
          ...(details.netValue !== undefined ? { netValue: details.netValue } : {}),
        },
      });
      if (legacyCharge.orderStatus !== 'PAID') {
        await recordStateEvent(tx, {
          entity: 'CHARGE',
          entityId: legacyCharge.id,
          chargeId: legacyCharge.id,
          fromStatus: legacyCharge.orderStatus,
          toStatus: 'PAID',
          ...ctx,
        });
      }
      const providerSplits = Array.isArray(details.split)
        ? details.split
        : Array.isArray(payment.split) ? payment.split : undefined;
      if (legacyCharge.asaasId !== payment.id) {
        // Link reutilizável legado: vários pagamentos compartilham a mesma
        // Charge e os repasses legados não têm paymentId. Como antes, só o
        // primeiro pagamento gera repasses; um pagamento posterior nunca
        // sobrescreve os registros de outro (só atualiza se os ids de split
        // do Asaas comprovarem que é o mesmo pagamento).
        const existingRows = await tx.splitResult.findMany({
          where: { chargeId: legacyCharge.id, paymentId: null },
          select: { providerSplitId: true },
        });
        if (existingRows.length > 0) {
          const knownIds = new Set(
            existingRows.map((row) => row.providerSplitId).filter((id): id is string => Boolean(id)),
          );
          const samePayment =
            providerSplits !== undefined && providerSplits.some((row) => row.id && knownIds.has(row.id));
          if (!samePayment) return;
        }
      }
      const result = await writeSplitResults(tx, {
        chargeId: legacyCharge.id,
        paymentId: null,
        chargeSplits: legacyCharge.splits,
        providerSplits,
        mode: Array.isArray(details.split) ? 'SNAPSHOT' : 'EVENT',
        ...ctx,
      });
      await this.applyRestrictionEvidence(tx, result);
    });
  }
}
