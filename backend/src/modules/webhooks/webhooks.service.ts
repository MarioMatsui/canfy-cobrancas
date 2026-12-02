import { ForbiddenException, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../common/prisma/prisma.service';
import * as crypto from 'crypto';
import { WebhookInboxService } from './webhook-inbox.service';

export interface AsaasWebhookPayload {
  id?: string;
  event: string;
  dateCreated?: string;
  payment?: {
    id: string;
    installment?: string | null;
    status: string;
    value: number;
    netValue?: number;
    customer: string;
    billingType: string;
    paymentLink?: string | null;
    externalReference?: string | null;
    deleted?: boolean;
    split?: Array<{
      id?: string;
      walletId?: string;
      fixedValue?: number;
      percentualValue?: number;
      totalValue?: number;
      status?: string;
      cancellationReason?: string | null;
      refusalReason?: string | null;
    }>;
  };
  additionalInfo?: { splitId?: string } & Record<string, unknown>;
}

/** Estrutura mínima de um evento: id do evento (quando houver) e nome. */
export function isValidPayload(payload: unknown): payload is AsaasWebhookPayload {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return false;
  const value = payload as Record<string, unknown>;
  if (typeof value.event !== 'string' || !/^[A-Z0-9_]{3,80}$/.test(value.event)) return false;
  if (value.id !== undefined && (typeof value.id !== 'string' || value.id.length > 200)) return false;
  if (value.payment !== undefined && value.payment !== null) {
    const payment = value.payment as Record<string, unknown>;
    if (typeof payment !== 'object' || typeof payment.id !== 'string' || !payment.id) return false;
  }
  return true;
}

function toJson(payload: unknown): Prisma.InputJsonValue {
  try {
    const value = JSON.parse(JSON.stringify(payload ?? null));
    return value === null ? {} : value;
  } catch {
    return {};
  }
}

@Injectable()
export class WebhooksService {
  private readonly logger = new Logger(WebhooksService.name);
  private readonly webhookSecret: string;

  constructor(
    private prisma: PrismaService,
    private configService: ConfigService,
    private inbox: WebhookInboxService,
  ) {
    this.webhookSecret = this.configService.get<string>('WEBHOOK_SECRET', '');
  }

  validateToken(token: string | undefined): void {
    if (!this.webhookSecret || this.webhookSecret === 'your_webhook_secret_here') {
      throw new ForbiddenException('WEBHOOK_SECRET não configurado');
    }
    if (!token) {
      throw new ForbiddenException('Token de webhook ausente');
    }
    const tokenBuf = Buffer.from(token);
    const secretBuf = Buffer.from(this.webhookSecret);
    if (
      tokenBuf.length !== secretBuf.length ||
      !crypto.timingSafeEqual(tokenBuf, secretBuf)
    ) {
      throw new ForbiddenException('Token de webhook inválido');
    }
  }

  /**
   * Recebimento durável: o evento é gravado no PostgreSQL antes da resposta.
   * O despacho para a fila é tentado com timeout curto e nunca segura a
   * resposta ao Asaas (que espera no máximo 10 s). Sem Redis, o evento fica
   * no banco e o relay o processa quando a fila voltar.
   */
  async handleWebhook(payload: AsaasWebhookPayload, token: string | undefined) {
    this.validateToken(token);

    const valid = isValidPayload(payload);
    const rawId =
      payload && typeof payload === 'object'
        ? (payload as { id?: unknown }).id
        : undefined;
    const providerEventId =
      typeof rawId === 'string' && rawId.length > 0 && rawId.length <= 200 ? rawId : null;

    const payment = valid && payload.payment?.id
      ? await this.prisma.payment.findFirst({
          where: { provider: 'ASAAS', providerPaymentId: payload.payment.id },
          select: { id: true },
        })
      : null;

    let log: { id: string };
    try {
      log = await this.prisma.webhookLog.create({
        data: {
          provider: 'ASAAS',
          providerEventId,
          event: valid ? payload.event : 'INVALID_PAYLOAD',
          payload: toJson(payload),
          // Payload autenticado mas sem estrutura mínima: guardado para
          // análise, sem processamento.
          status: valid ? 'RECEIVED' : 'FAILED',
          errorMessage: valid ? null : 'PERMANENT:INVALID_PAYLOAD',
          paymentId: payment?.id ?? null,
        },
        select: { id: true },
      });
    } catch (error) {
      const code =
        typeof error === 'object' && error !== null && 'code' in error
          ? String((error as { code?: unknown }).code)
          : '';

      if (providerEventId && code === 'P2002') {
        const existing = await this.prisma.webhookLog.findUnique({
          where: { providerEventId },
          select: { id: true, status: true, attempts: true },
        });

        // Se a primeira entrega persistiu no banco, mas não chegou a ser
        // processada, a repetição tenta despachar de novo. O claim no banco
        // impede duas execuções simultâneas do mesmo evento.
        if (existing && existing.status === 'RECEIVED') {
          await this.inbox.enqueue(existing.id, existing.attempts);
        }

        this.logger.log('Webhook duplicado recebido com idempotência.');
        return { received: true, duplicate: true };
      }
      throw error;
    }

    if (!valid) {
      this.logger.warn('Webhook autenticado com estrutura inválida armazenado sem processamento.');
      return { received: true };
    }

    const dispatched = await this.inbox.enqueue(log.id, 0);
    this.logger.log(
      dispatched
        ? 'Webhook recebido e enfileirado: ' + payload.event
        : 'Webhook recebido e armazenado; fila indisponível, será processado pelo relay: ' + payload.event,
    );
    return { received: true };
  }

  async getLogs(page = 1, limit = 50, summary = false) {
    const skip = (page - 1) * limit;
    const [data, total] = await Promise.all([
      this.prisma.webhookLog.findMany({
        skip,
        take: limit,
        orderBy: { createdAt: 'desc' },
        ...(summary ? { omit: { payload: true } } : {}),
      }),
      this.prisma.webhookLog.count(),
    ]);
    return { data, total, page, limit };
  }
}
