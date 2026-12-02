import {
  BadRequestException,
  ConflictException,
  GoneException,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PaymentStatus, Prisma } from '@prisma/client';
import { randomUUID } from 'crypto';
import {
  AsaasApiException,
  AsaasService,
} from '../../asaas/asaas.service';
import { PrismaService } from '../../common/prisma/prisma.service';
import {
  PublicActivePaymentDto,
  PublicChargeItemDto,
  PublicChargeResponseDto,
  PublicChargeShipmentDto,
  PublicFulfillmentType,
  PublicOrderKind,
  PublicOrderStatus,
  PublicPaymentMethod,
  PublicPaymentStartResponseDto,
  PublicPaymentStatus,
  PublicProductType,
  PublicShipmentType,
} from './dto/public-charge.response.dto';
import { StartPublicPaymentDto } from './dto/start-public-payment.dto';
import {
  cancelUnpaidInstallmentGroup,
  getInstallmentMembers,
  memberPaid,
} from './installment-reconciliation';
import {
  applyPaymentState,
  recordStateEvent,
  syncOrderStatus,
} from '../payments-domain/payment-state.writer';
import { classifyProviderPaymentStatus } from '../payments-domain/payment-transitions';
import {
  clearSplitRestriction,
  recordSplitRestriction,
} from '../payments-domain/split-restrictions';

const PUBLIC_TOKEN_V4 =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const EXIBIVEL = new Set<PublicOrderStatus>(['READY', 'PENDING_PAYMENT', 'PAID']);
const ACTIVE_PAYMENT_STATUSES = new Set<PaymentStatus>([
  PaymentStatus.PENDING,
  PaymentStatus.OVERDUE,
]);
const PAID_PAYMENT_STATUSES = new Set<PaymentStatus>([
  PaymentStatus.CONFIRMED,
  PaymentStatus.RECEIVED,
]);

/** Prefixo das tentativas cujo POST /payments teve resultado incerto. */
const OUTCOME_UNKNOWN_PREFIX = 'ASAAS_OUTCOME_UNKNOWN_';
/** Mesmo caso, já consultado no Asaas pelo externalReference sem encontrar. */
const OUTCOME_CHECKED_PREFIX = 'ASAAS_OUTCOME_NOT_FOUND_';
/** Só consideramos "não criada" uma tentativa incerta depois desta janela. */
const OUTCOME_SETTLE_MS = 10 * 60_000;
/** Máximo de tentativas incertas consultadas por início de pagamento. */
const MAX_RECOVERY_CANDIDATES = 2;

/** Cache curto do QR Code Pix para o polling público (12 s no checkout). */
const PIX_CACHE_TTL_MS = 2 * 60_000;
const PIX_CACHE_MAX_ENTRIES = 2_000;

const PUBLIC_CHARGE_SELECT = {
  publicToken: true,
  orderStatus: true,
  orderKind: true,
  customerName: true,
  description: true,
  subtotal: true,
  discountAmount: true,
  shippingAmount: true,
  totalAmount: true,
  maxInstallments: true,
  expiresAt: true,
  isActive: true,
  value: true,
  billingType: true,
  asaasId: true,
  invoiceUrl: true,
  pixQrCode: true,
  pixCopiaECola: true,
  items: {
    select: {
      productName: true,
      productType: true,
      quantity: true,
      unitPrice: true,
      lineTotal: true,
      fulfillmentType: true,
    },
    orderBy: { createdAt: 'asc' as const },
  },
  shipments: {
    select: {
      type: true,
      shippingAmount: true,
      estimatedDaysMin: true,
      estimatedDaysMax: true,
    },
    orderBy: { createdAt: 'asc' as const },
  },
  payments: {
    select: {
      providerPaymentId: true,
      providerInstallmentId: true,
      installments: true,
      billingType: true,
      amount: true,
      status: true,
      invoiceUrl: true,
      pixQrCode: true,
      pixCopyPaste: true,
      createdAt: true,
    },
    orderBy: { createdAt: 'desc' as const },
    take: 10,
  },
} satisfies Prisma.ChargeSelect;

const START_CHARGE_SELECT = {
  id: true,
  publicToken: true,
  orderStatus: true,
  orderKind: true,
  isActive: true,
  expiresAt: true,
  dueDate: true,
  description: true,
  totalAmount: true,
  maxInstallments: true,
  customer: {
    select: {
      id: true,
      name: true,
      email: true,
      cpfCnpj: true,
      asaasCustomerId: true,
    },
  },
  splits: {
    select: {
      subaccountId: true,
      recipientType: true,
      calculatedValue: true,
      subaccount: {
        select: {
          walletId: true,
        },
      },
    },
    orderBy: { createdAt: 'asc' as const },
  },
  payments: {
    select: {
      id: true,
      providerPaymentId: true,
      providerInstallmentId: true,
      installments: true,
      billingType: true,
      amount: true,
      status: true,
      invoiceUrl: true,
      pixQrCode: true,
      pixCopyPaste: true,
      dueDate: true,
      failureReason: true,
      createdAt: true,
    },
    orderBy: { createdAt: 'desc' as const },
    take: 20,
  },
} satisfies Prisma.ChargeSelect;

type PublicChargeRecord = Prisma.ChargeGetPayload<{ select: typeof PUBLIC_CHARGE_SELECT }>;
type StartChargeRecord = Prisma.ChargeGetPayload<{ select: typeof START_CHARGE_SELECT }>;
type StartPaymentRecord = StartChargeRecord['payments'][number];

type AsaasPayment = {
  id: string;
  installment?: string | null;
  status?: string;
  value?: number;
  billingType?: string;
  invoiceUrl?: string | null;
  bankSlipUrl?: string | null;
  netValue?: number | null;
  dueDate?: string | null;
  externalReference?: string | null;
};

type AsaasPixQrCode = {
  encodedImage?: string;
  payload?: string;
  expirationDate?: string | null;
};

type AsaasListResponse<T> = {
  data?: T[];
};

type StartOutcome =
  | { kind: 'success'; response: PublicPaymentStartResponseDto }
  | { kind: 'provider_error' };

type PixData = { encodedImage: string; payload: string; expirationDate?: string };

@Injectable()
export class PublicCheckoutService {
  private readonly logger = new Logger(PublicCheckoutService.name);
  private readonly pixCache = new Map<string, { data: PixData; expiresAt: number }>();
  private readonly pixInFlight = new Map<string, Promise<PixData | null>>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly asaas: AsaasService,
    private readonly config: ConfigService,
  ) {}

  async findByToken(token: string): Promise<PublicChargeResponseDto> {
    this.assertToken(token);

    const charge = await this.prisma.charge.findUnique({
      where: { publicToken: token },
      select: PUBLIC_CHARGE_SELECT,
    });

    this.assertChargeAvailable(charge);

    return this.toResponse(charge);
  }

  async startPayment(
    token: string,
    dto: StartPublicPaymentDto,
  ): Promise<PublicPaymentStartResponseDto> {
    this.assertToken(token);

    let providerPaymentCreatedDuringTransaction:
      | { id: string; installmentId?: string; count: number }
      | undefined;
    let outcome: StartOutcome;

    try {
      outcome = await this.prisma.$transaction(
        async (tx) => {
          const initial = await tx.charge.findUnique({
            where: { publicToken: token },
            select: START_CHARGE_SELECT,
          });
          this.assertChargeAvailable(initial);

          await this.acquireLock(tx, 'charge:' + initial.id);

          const charge = await tx.charge.findUnique({
            where: { publicToken: token },
            select: START_CHARGE_SELECT,
          });
          this.assertChargeAvailable(charge);

          if (charge.orderStatus === 'PAID') {
            return { kind: 'success', response: { orderStatus: 'PAID' } };
          }

          const alreadyPaid = charge.payments.find((payment) =>
            PAID_PAYMENT_STATUSES.has(payment.status),
          );
          if (alreadyPaid) {
            await syncOrderStatus(tx, charge.id, { source: 'CHECKOUT', reference: 'start' });
            return { kind: 'success', response: { orderStatus: 'PAID' } };
          }

          this.assertPayableTotal(charge.totalAmount);

          const billingType = this.billingTypeFor(dto.method);
          const installments = dto.method === 'CARD' ? (dto.installments ?? 1) : 1;
          if (dto.method !== 'CARD' && dto.installments != null && dto.installments !== 1) {
            throw new BadRequestException('Pix não permite parcelamento');
          }
          if (!Number.isInteger(installments) || installments < 1 ||
              installments > Math.min(charge.maxInstallments ?? 1, 12)) {
            throw new BadRequestException('Quantidade de parcelas não permitida para este pedido');
          }
          const activePayments = charge.payments.filter((payment) =>
            ACTIVE_PAYMENT_STATUSES.has(payment.status),
          );
          const sameMethod = activePayments.find(
            (payment) => payment.billingType === billingType,
          );

          if (sameMethod) {
            if ((sameMethod.installments ?? 1) !== installments) {
              throw new ConflictException(
                'Já existe uma fatura de cartão para este pedido com outro parcelamento. ' +
                'Ela precisa ser cancelada antes de criar uma nova.',
              );
            }
            const resumed = await this.resumePayment(tx, charge, sameMethod, dto.method);
            return resumed;
          }

          // Ao selecionar outro método, preservamos a tentativa anterior.
          // Antes de criar a alternativa, reconciliamos o estado remoto para
          // evitar abrir uma segunda cobrança quando a primeira acabou de ser paga.
          for (const payment of activePayments) {
            const alternative = await this.reconcileAlternativePaymentBeforeStart(
              tx,
              charge,
              payment,
            );
            if (alternative === 'PAID') {
              return { kind: 'success', response: { orderStatus: 'PAID' } };
            }
            if (alternative === 'UNRESOLVED') {
              return { kind: 'provider_error' };
            }
          }

          const resolved = await this.resolveUncertainAttempts(
            tx,
            charge,
            billingType,
            dto.method,
          );
          if (resolved) {
            return resolved;
          }

          const paymentId = randomUUID();
          const dueDate = this.resolveDueDate(charge);
          await tx.payment.create({
            data: {
              id: paymentId,
              chargeId: charge.id,
              provider: 'ASAAS',
              billingType,
              amount: charge.totalAmount,
              installments,
              status: 'PENDING',
              dueDate,
            },
          });

          let paymentPostAttempted = false;
          let splitWalletIds: string[] = [];
          try {
            if (!charge.customer) {
              throw new Error('CUSTOMER_NOT_LINKED');
            }

            const asaasCustomerId = await this.ensureAsaasCustomer(tx, charge.customer);
            const providerPayload = this.buildProviderPayload(
              charge,
              paymentId,
              asaasCustomerId,
              dto.method,
              dueDate,
              installments,
            );

            splitWalletIds = this.splitWalletIds(providerPayload);
            paymentPostAttempted = true;
            const remote = await this.asaas.post<AsaasPayment>('/payments', providerPayload);
            if (!remote?.id) {
              throw new Error('PROVIDER_PAYMENT_ID_MISSING');
            }
            providerPaymentCreatedDuringTransaction = {
              id: remote.id,
              installmentId: remote.installment ?? undefined,
              count: installments,
            };
            if (installments > 1 && !remote.installment) {
              throw new Error('PROVIDER_INSTALLMENT_ID_MISSING');
            }

            await tx.payment.update({
              where: { id: paymentId },
              data: {
                providerPaymentId: remote.id,
                providerInstallmentId: remote.installment ?? null,
                invoiceUrl: remote.invoiceUrl ?? null,
                bankSlipUrl: remote.bankSlipUrl ?? null,
                // Pago já na criação: a transição para pago (com paidAt e
                // auditoria) é feita por markPaid logo adiante.
                status: this.isProviderPaid(remote.status)
                  ? PaymentStatus.PENDING
                  : this.paymentStatusFromProvider(remote.status),
              },
            });
            // O Asaas aceitou o split para estas wallets: restrição anterior encerrada.
            await clearSplitRestriction(tx, splitWalletIds);

            await tx.charge.update({
              where: { id: charge.id },
              data: {
                orderStatus: 'PENDING_PAYMENT',
                status: remote.status || 'PENDING',
              },
            });

            const payment: StartPaymentRecord = {
              id: paymentId,
              providerPaymentId: remote.id,
              providerInstallmentId: remote.installment ?? null,
              installments,
              billingType,
              amount: charge.totalAmount,
              status: this.paymentStatusFromProvider(remote.status),
              invoiceUrl: remote.invoiceUrl ?? null,
              pixQrCode: null,
              pixCopyPaste: null,
              dueDate,
              failureReason: null,
              createdAt: new Date(),
            };

            return this.completeStartedPayment(tx, charge, payment, dto.method);
          } catch (error) {
            // Se o provider já devolveu um id e a persistência local falhou,
            // deixamos a transação abortar para o bloco externo compensar a
            // cobrança remota. Não marcamos FAILED e seguimos silenciosamente,
            // pois isso poderia deixar uma cobrança órfã pagável.
            if (providerPaymentCreatedDuringTransaction) {
              throw error;
            }

            const failureReason = this.providerFailureReason(error, paymentPostAttempted);
            this.logger.warn(
              'Falha do provedor ao iniciar uma tentativa de pagamento: ' +
                failureReason,
            );
            await this.recordRestrictionEvidence(tx, error, splitWalletIds);
            await tx.payment.update({
              where: { id: paymentId },
              data: {
                status: 'FAILED',
                failureReason,
              },
            });
            const orderStatus = await this.orderStatusAfterAttemptStops(
              tx,
              charge.id,
              paymentId,
            );
            await tx.charge.update({
              where: { id: charge.id },
              data: { orderStatus },
            });
            return { kind: 'provider_error' };
          }
        },
        { maxWait: 5_000, timeout: 30_000 },
      );
    } catch (error) {
      if (providerPaymentCreatedDuringTransaction) {
        await this.compensateProviderPayment(providerPaymentCreatedDuringTransaction);
      }
      if (error instanceof NotFoundException || error instanceof GoneException ||
          error instanceof BadRequestException || error instanceof ConflictException) {
        throw error;
      }
      this.logger.error('Falha interna ao iniciar pagamento público.');
      throw this.publicProviderError();
    }

    providerPaymentCreatedDuringTransaction = undefined;

    if (outcome.kind === 'provider_error') {
      throw this.publicProviderError();
    }

    return outcome.response;
  }

  private async resumePayment(
    tx: Prisma.TransactionClient,
    charge: StartChargeRecord,
    payment: StartPaymentRecord,
    method: PublicPaymentMethod,
  ): Promise<StartOutcome> {
    if (!payment.providerPaymentId) {
      try {
        const recovered = await this.findProviderPayment(payment.id);
        if (recovered?.id) {
          const recoveredPayment = await this.attachRecoveredPayment(tx, charge.id, payment, recovered);
          await tx.charge.update({
            where: { id: charge.id },
            data: { orderStatus: 'PENDING_PAYMENT', status: recovered.status || 'PENDING' },
          });
          return this.completeStartedPayment(tx, charge, recoveredPayment, method);
        }

        // Uma tentativa PENDING sem providerPaymentId pode ser resíduo de uma
        // chamada interrompida. Primeiro tentamos reconciliar pelo
        // externalReference. Ausência logo após a tentativa não prova
        // inexistência: dentro da janela de acomodação nada é encerrado nem
        // criado. Depois dela, encerramos esta tentativa local; o próximo POST
        // criará uma nova tentativa auditável pelo caminho normal.
        if (!this.outcomeSettled(payment.createdAt)) {
          return { kind: 'provider_error' };
        }
        await tx.payment.update({
          where: { id: payment.id },
          data: {
            status: 'FAILED',
            failureReason: 'PROVIDER_PAYMENT_NOT_FOUND',
          },
        });
        const orderStatus = await this.orderStatusAfterAttemptStops(
          tx,
          charge.id,
          payment.id,
        );
        await tx.charge.update({
          where: { id: charge.id },
          data: { orderStatus },
        });
        return { kind: 'provider_error' };
      } catch {
        return { kind: 'provider_error' };
      }
    }

    if (method === 'PIX' && (!payment.pixQrCode || !payment.pixCopyPaste)) {
      return this.completeStartedPayment(tx, charge, payment, method);
    }

    if (method === 'CARD' && !payment.invoiceUrl) {
      try {
        const remote = await this.asaas.get<AsaasPayment>(
          '/payments/' + encodeURIComponent(payment.providerPaymentId),
        );
        if (this.isProviderPaid(remote.status)) {
          await this.markPaid(tx, charge.id, payment.id, remote.status);
          return { kind: 'success', response: { orderStatus: 'PAID' } };
        }
        await tx.payment.update({
          where: { id: payment.id },
          data: { invoiceUrl: remote.invoiceUrl ?? null },
        });
        return {
          kind: 'success',
          response: {
            orderStatus: 'PENDING_PAYMENT',
            activePayment: this.toPublicPayment({
              ...payment,
              invoiceUrl: remote.invoiceUrl ?? null,
            }),
          },
        };
      } catch {
        return { kind: 'provider_error' };
      }
    }

    await tx.charge.update({
      where: { id: charge.id },
      data: { orderStatus: 'PENDING_PAYMENT' },
    });
    return {
      kind: 'success',
      response: {
        orderStatus: 'PENDING_PAYMENT',
        activePayment: this.toPublicPayment(payment),
      },
    };
  }

  private async completeStartedPayment(
    tx: Prisma.TransactionClient,
    charge: StartChargeRecord,
    payment: StartPaymentRecord,
    method: PublicPaymentMethod,
  ): Promise<StartOutcome> {
    if (this.isLocalPaid(payment.status)) {
      await this.markPaid(tx, charge.id, payment.id, payment.status);
      return { kind: 'success', response: { orderStatus: 'PAID' } };
    }

    if (method === 'PIX') {
      if (!payment.providerPaymentId) {
        return { kind: 'provider_error' };
      }
      try {
        const pix = await this.asaas.get<AsaasPixQrCode>(
          '/payments/' + encodeURIComponent(payment.providerPaymentId) + '/pixQrCode',
        );
        if (!pix?.encodedImage || !pix?.payload) {
          return { kind: 'provider_error' };
        }
        this.rememberPix(payment.providerPaymentId, {
          encodedImage: pix.encodedImage,
          payload: pix.payload,
          ...(pix.expirationDate ? { expirationDate: pix.expirationDate } : {}),
        });
        await tx.payment.update({
          where: { id: payment.id },
          data: {
            pixQrCode: pix.encodedImage,
            pixCopyPaste: pix.payload,
          },
        });
        return {
          kind: 'success',
          response: {
            orderStatus: 'PENDING_PAYMENT',
            activePayment: this.toPublicPayment(
              {
                ...payment,
                pixQrCode: pix.encodedImage,
                pixCopyPaste: pix.payload,
              },
              pix.expirationDate ?? undefined,
            ),
          },
        };
      } catch {
        return { kind: 'provider_error' };
      }
    }

    let invoiceUrl = payment.invoiceUrl;
    if (!invoiceUrl && payment.providerPaymentId) {
      try {
        const remote = await this.asaas.get<AsaasPayment>(
          '/payments/' + encodeURIComponent(payment.providerPaymentId),
        );
        if (this.isProviderPaid(remote.status)) {
          await this.markPaid(tx, charge.id, payment.id, remote.status);
          return { kind: 'success', response: { orderStatus: 'PAID' } };
        }
        invoiceUrl = remote.invoiceUrl ?? null;
        await tx.payment.update({
          where: { id: payment.id },
          data: { invoiceUrl },
        });
      } catch {
        return { kind: 'provider_error' };
      }
    }

    if (!invoiceUrl) {
      return { kind: 'provider_error' };
    }

    return {
      kind: 'success',
      response: {
        orderStatus: 'PENDING_PAYMENT',
        activePayment: this.toPublicPayment({ ...payment, invoiceUrl }),
      },
    };
  }

  private async reconcileAlternativePaymentBeforeStart(
    tx: Prisma.TransactionClient,
    charge: StartChargeRecord,
    payment: StartPaymentRecord,
  ): Promise<'PAID' | 'OPEN' | 'UNRESOLVED'> {
    let current = payment;

    if (!current.providerPaymentId) {
      const recovered = await this.findProviderPayment(current.id);
      if (!recovered?.id) {
        if (!this.outcomeSettled(current.createdAt)) {
          // Resultado ainda indeterminado: não abre outro método agora.
          return 'UNRESOLVED';
        }
        await tx.payment.update({
          where: { id: current.id },
          data: {
            status: 'FAILED',
            failureReason: 'PROVIDER_PAYMENT_NOT_FOUND',
          },
        });
        return 'OPEN';
      }
      current = await this.attachRecoveredPayment(tx, charge.id, current, recovered);
      if (this.isProviderPaid(recovered.status)) {
        await this.markPaid(tx, charge.id, current.id, recovered.status);
        return 'PAID';
      }
      return 'OPEN';
    }

    const remote = await this.asaas.get<AsaasPayment>(
      '/payments/' + encodeURIComponent(current.providerPaymentId),
    );
    if (this.isProviderPaid(remote.status)) {
      await this.markPaid(tx, charge.id, current.id, remote.status);
      return 'PAID';
    }

    // PENDING/OVERDUE do outro método permanece intacto e reutilizável.
    return 'OPEN';
  }

  /**
   * Resolve tentativas anteriores cujo POST /payments teve resultado incerto
   * (timeout, rede, 5xx, resposta inválida), de qualquer método, antes de
   * criar uma cobrança nova. O Asaas não documenta chave de idempotência para
   * POST /payments; o mecanismo suportado é o externalReference
   * (canfy-payment-<id>) consultado em GET /payments e enviado nos webhooks.
   * Ausência na listagem logo após a falha não prova inexistência: dentro da
   * janela de acomodação a tentativa continua pendente e nenhuma cobrança nova
   * é criada.
   *
   * Devolve um desfecho (pago, retomada, erro) ou null quando é seguro criar.
   */
  private async resolveUncertainAttempts(
    tx: Prisma.TransactionClient,
    charge: StartChargeRecord,
    billingType: string,
    method: PublicPaymentMethod,
  ): Promise<StartOutcome | null> {
    // charge.payments vem do mais recente para o mais antigo. Recusas
    // definitivas (4xx) e recusas locais não geram consulta.
    const uncertain = charge.payments.filter(
      (payment) =>
        payment.status === PaymentStatus.FAILED &&
        !payment.providerPaymentId &&
        this.isAmbiguousFailure(payment.failureReason),
    );
    if (uncertain.length === 0) return null;

    let unresolved = uncertain.length > MAX_RECOVERY_CANDIDATES;
    for (const failed of uncertain.slice(0, MAX_RECOVERY_CANDIDATES)) {
      let remote: AsaasPayment | null;
      try {
        remote = await this.findProviderPayment(failed.id);
      } catch {
        return { kind: 'provider_error' };
      }

      if (!remote?.id) {
        if (!this.outcomeSettled(failed.createdAt)) {
          unresolved = true;
          continue;
        }
        // Consultado depois da janela de acomodação e inexistente no Asaas:
        // não será consultado de novo. O motivo original é preservado.
        await tx.payment.update({
          where: { id: failed.id },
          data: {
            failureReason: (
              OUTCOME_CHECKED_PREFIX +
              (failed.failureReason ?? '').replace(OUTCOME_UNKNOWN_PREFIX, '')
            ).slice(0, 255),
          },
        });
        continue;
      }

      const category = classifyProviderPaymentStatus(remote.status).category;
      if (category === 'PAID') {
        return this.adoptRecoveredPayment(tx, charge, failed, remote, method);
      }
      if (category === 'OPEN' || category === 'OVERDUE') {
        if (failed.billingType === billingType) {
          return this.adoptRecoveredPayment(tx, charge, failed, remote, method);
        }
        // Outro método aberto: passa a ser uma alternativa ativa, como as
        // demais (cancelada se outro método for pago).
        await this.attachRecoveredPayment(tx, charge.id, failed, remote);
        continue;
      }
      if (category === 'REFUNDED') {
        await this.attachRecoveredPayment(tx, charge.id, failed, remote);
        continue;
      }
      // Estorno/chargeback em andamento ou recebimento fora do fluxo: exige
      // revisão (reconcile CLI); nenhuma cobrança nova é criada.
      this.logger.warn(
        `Tentativa incerta encontrada no Asaas em situação que exige revisão (status ${remote.status}); nova cobrança não criada.`,
      );
      return { kind: 'provider_error' };
    }

    if (unresolved) {
      this.logger.warn(
        'Tentativa anterior com resultado incerto ainda não confirmada no Asaas; nova cobrança não criada.',
      );
      return { kind: 'provider_error' };
    }
    return null;
  }

  /** Janela após a qual a ausência no Asaas encerra uma tentativa incerta. */
  private outcomeSettled(createdAt: Date): boolean {
    return Date.now() - createdAt.getTime() >= OUTCOME_SETTLE_MS;
  }

  private async adoptRecoveredPayment(
    tx: Prisma.TransactionClient,
    charge: StartChargeRecord,
    failed: StartPaymentRecord,
    remote: AsaasPayment,
    method: PublicPaymentMethod,
  ): Promise<StartOutcome> {
    const recovered = await this.attachRecoveredPayment(tx, charge.id, failed, remote);
    if (this.isProviderPaid(remote.status)) {
      await this.markPaid(tx, charge.id, failed.id, remote.status);
      return { kind: 'success', response: { orderStatus: 'PAID' } };
    }

    await tx.charge.update({
      where: { id: charge.id },
      data: { orderStatus: 'PENDING_PAYMENT', status: remote.status || 'PENDING' },
    });
    return this.completeStartedPayment(tx, charge, recovered, method);
  }

  private async attachRecoveredPayment(
    tx: Prisma.TransactionClient,
    chargeId: string,
    payment: StartPaymentRecord,
    remote: AsaasPayment,
  ): Promise<StartPaymentRecord> {
    const status = this.paymentStatusFromProvider(remote.status);
    // Status pago é aplicado por markPaid (guardas, paidAt e auditoria).
    const paid = this.isProviderPaid(remote.status);
    await tx.payment.update({
      where: { id: payment.id },
      data: {
        providerPaymentId: remote.id,
        providerInstallmentId: remote.installment ?? null,
        invoiceUrl: remote.invoiceUrl ?? null,
        bankSlipUrl: remote.bankSlipUrl ?? null,
        ...(paid ? {} : { status, failureReason: null }),
      },
    });
    if (!paid && status !== payment.status) {
      await recordStateEvent(tx, {
        entity: 'PAYMENT',
        entityId: payment.id,
        paymentId: payment.id,
        chargeId,
        fromStatus: payment.status,
        toStatus: status,
        source: 'CHECKOUT',
        reference: 'recovered-by-external-reference',
      });
    }
    return {
      ...payment,
      providerPaymentId: remote.id,
      providerInstallmentId: remote.installment ?? null,
      invoiceUrl: remote.invoiceUrl ?? null,
      status,
    };
  }

  private async ensureAsaasCustomer(
    tx: Prisma.TransactionClient,
    customer: NonNullable<StartChargeRecord['customer']>,
  ): Promise<string> {
    await this.acquireLock(tx, 'customer:' + customer.id);

    const current = await tx.customer.findUnique({
      where: { id: customer.id },
      select: {
        id: true,
        name: true,
        email: true,
        cpfCnpj: true,
        asaasCustomerId: true,
      },
    });
    if (!current) {
      throw new Error('CUSTOMER_NOT_FOUND');
    }
    if (current.asaasCustomerId) {
      return current.asaasCustomerId;
    }

    const externalReferenceResult = await this.asaas.get<AsaasListResponse<{ id: string }>>(
      '/customers?externalReference=' + encodeURIComponent(current.id) + '&limit=1',
    );
    let asaasCustomerId = externalReferenceResult.data?.[0]?.id;

    if (!asaasCustomerId) {
      const byCpf = await this.asaas.get<AsaasListResponse<{ id: string }>>(
        '/customers?cpfCnpj=' + encodeURIComponent(current.cpfCnpj) + '&limit=1',
      );
      asaasCustomerId = byCpf.data?.[0]?.id;
    }

    if (!asaasCustomerId) {
      const created = await this.asaas.post<{ id: string }>('/customers', {
        name: current.name,
        cpfCnpj: current.cpfCnpj,
        ...(current.email ? { email: current.email } : {}),
        externalReference: current.id,
      });
      if (!created?.id) {
        throw new Error('PROVIDER_CUSTOMER_ID_MISSING');
      }
      asaasCustomerId = created.id;
    }

    await tx.customer.update({
      where: { id: current.id },
      data: { asaasCustomerId },
    });
    return asaasCustomerId;
  }

  private buildProviderPayload(
    charge: StartChargeRecord,
    paymentId: string,
    asaasCustomerId: string,
    method: PublicPaymentMethod,
    dueDate: Date,
    installments: number,
  ): Record<string, unknown> {
    // A mesma subconta pode receber splits de mais de um item do pedido.
    // O provedor recebe UM único total por wallet, sem multiplicar por parcela.
    const splitCentsByWallet = new Map<string, number>();
    for (const row of charge.splits) {
      if (row.calculatedValue == null || Number(row.calculatedValue) <= 0) continue;
      const walletId = row.subaccount.walletId;
      if (!walletId) throw new Error('SPLIT_WALLET_MISSING');
      const cents = Math.round(this.decimalToNumber(row.calculatedValue) * 100);
      splitCentsByWallet.set(walletId, (splitCentsByWallet.get(walletId) ?? 0) + cents);
    }
    const split = Array.from(splitCentsByWallet, ([walletId, cents]) => ({
      walletId,
      ...(installments > 1
        ? { totalFixedValue: cents / 100 }
        : { fixedValue: cents / 100 }),
    }));

    if (charge.splits.some((row) => row.calculatedValue == null)) {
      throw new Error('LOCKED_SPLIT_VALUE_MISSING');
    }

    const payload: Record<string, unknown> = {
      customer: asaasCustomerId,
      billingType: this.billingTypeFor(method),
      ...(installments > 1
        ? { installmentCount: installments, totalValue: this.decimalToNumber(charge.totalAmount) }
        : { value: this.decimalToNumber(charge.totalAmount) }),
      dueDate: this.formatAsaasDate(dueDate),
      externalReference: this.externalReference(paymentId),
      split,
    };

    if (charge.description?.trim()) {
      payload.description = charge.description.trim().slice(0, 500);
    }

    if (method === 'CARD') {
      const callbackUrl = this.paymentCallbackSuccessUrl(charge.publicToken);
      if (callbackUrl) {
        payload.callback = {
          successUrl: callbackUrl,
          autoRedirect: true,
        };
      }
    }

    return payload;
  }

  private paymentCallbackSuccessUrl(publicToken: string): string | undefined {
    const configured = this.config
      .get<string>('ASAAS_PAYMENT_CALLBACK_BASE_URL')
      ?.trim();

    // O callback da Asaas e opcional. Nao usamos CHECKOUT_FRONTEND_URL
    // automaticamente porque a Asaas exige que successUrl pertença ao dominio
    // cadastrado nos dados comerciais da conta. Uma URL invalida impede a
    // propria criacao da cobranca. O retorno so e habilitado quando configurado
    // explicitamente no ambiente.
    if (!configured) return undefined;

    try {
      const base = new URL(configured);
      if (base.protocol !== 'https:' && base.protocol !== 'http:') {
        this.logger.warn(
          'ASAAS_PAYMENT_CALLBACK_BASE_URL ignorada por usar protocolo invalido.',
        );
        return undefined;
      }

      base.search = '';
      base.hash = '';
      if (!base.pathname.endsWith('/')) {
        base.pathname += '/';
      }

      return new URL(encodeURIComponent(publicToken), base).toString();
    } catch {
      this.logger.warn(
        'ASAAS_PAYMENT_CALLBACK_BASE_URL ignorada por ser uma URL invalida.',
      );
      return undefined;
    }
  }

  private async findProviderPayment(paymentId: string): Promise<AsaasPayment | null> {
    const response = await this.asaas.get<AsaasListResponse<AsaasPayment>>(
      '/payments?externalReference=' +
        encodeURIComponent(this.externalReference(paymentId)) +
        '&limit=1',
    );
    return response.data?.[0] ?? null;
  }

  private async markPaid(
    tx: Prisma.TransactionClient,
    chargeId: string,
    paymentId: string,
    providerStatus?: string | PaymentStatus,
  ): Promise<void> {
    const status =
      providerStatus === 'RECEIVED' || providerStatus === PaymentStatus.RECEIVED
        ? PaymentStatus.RECEIVED
        : PaymentStatus.CONFIRMED;
    // Mesmas guardas do webhook/sync: não rebaixa RECEIVED para CONFIRMED,
    // preserva o paidAt original e recalcula o pedido a partir dos pagamentos.
    await applyPaymentState(tx, {
      paymentId,
      target: status,
      mode: 'SNAPSHOT',
      source: 'CHECKOUT',
      reference: 'checkout',
    });

    // Se o cliente deixou Pix e cartão abertos, somente o método vencedor
    // continua válido. A limpeza é best-effort aqui; o webhook repete a
    // reconciliação de forma autoritativa caso haja falha transitória.
    await this.cancelAlternativePaymentsAfterPaid(tx, chargeId, paymentId);
  }

  private async cancelAlternativePaymentsAfterPaid(
    tx: Prisma.TransactionClient,
    chargeId: string,
    winnerPaymentId: string,
  ): Promise<void> {
    const alternatives = await tx.payment.findMany({
      where: {
        chargeId,
        id: { not: winnerPaymentId },
        status: {
          in: [PaymentStatus.PENDING, PaymentStatus.OVERDUE],
        },
      },
      select: {
        id: true,
        providerPaymentId: true,
        providerInstallmentId: true,
        installments: true,
      },
    });

    for (const alternative of alternatives) {
      if (!alternative.providerPaymentId) {
        await this.applyAlternativeState(tx, alternative.id, PaymentStatus.CANCELLED);
        continue;
      }

      try {
        if (alternative.providerInstallmentId) {
          const members = await getInstallmentMembers(
            this.asaas, alternative.providerInstallmentId, alternative.installments,
          );
          if (members.some((member) => memberPaid(member.status))) {
            this.logger.error(
              'Método alternativo parcelado tem ao menos uma parcela confirmada. Revisão manual necessária.',
            );
            continue;
          }
          await cancelUnpaidInstallmentGroup(
            this.asaas, alternative.providerInstallmentId, alternative.installments,
          );
          await this.applyAlternativeState(tx, alternative.id, PaymentStatus.CANCELLED);
          continue;
        }
        const remote = await this.asaas.get<AsaasPayment>(
          '/payments/' + encodeURIComponent(alternative.providerPaymentId),
        );

        if (this.isProviderPaid(remote.status)) {
          const alternativeStatus =
            remote.status === 'RECEIVED'
              ? PaymentStatus.RECEIVED
              : PaymentStatus.CONFIRMED;
          await this.applyAlternativeState(tx, alternative.id, alternativeStatus);
          this.logger.error(
            'Mais de um método da mesma cobrança foi pago antes da conciliação.',
          );
          continue;
        }

        if (remote.status === 'REFUNDED') {
          await this.applyAlternativeState(tx, alternative.id, PaymentStatus.REFUNDED);
          continue;
        }

        if (alternative.providerInstallmentId) {
          await cancelUnpaidInstallmentGroup(
            this.asaas, alternative.providerInstallmentId, alternative.installments,
          );
        } else {
          await this.asaas.delete<void>(
            '/payments/' + encodeURIComponent(alternative.providerPaymentId),
          );
        }
        await this.applyAlternativeState(tx, alternative.id, PaymentStatus.CANCELLED);
      } catch {
        this.logger.error(
          'Falha ao encerrar método alternativo depois da confirmação do pagamento.',
        );
      }
    }
  }

  /**
   * QR Code Pix para leituras públicas (polling do checkout a cada 12 s).
   * Cache de 2 min (limitado à expiração informada pelo Asaas) e uma única
   * consulta em andamento por cobrança. Em falha, usa o que está no banco.
   */
  private async readPix(providerPaymentId: string): Promise<PixData | null> {
    const cached = this.pixCache.get(providerPaymentId);
    if (cached && cached.expiresAt > Date.now()) return cached.data;

    const pending = this.pixInFlight.get(providerPaymentId);
    if (pending) return pending;

    const request = this.asaas
      .runInLane('standard', () =>
        this.asaas.get<AsaasPixQrCode>(
          '/payments/' + encodeURIComponent(providerPaymentId) + '/pixQrCode',
        ),
      )
      .then((pix) => {
        if (!pix?.encodedImage || !pix?.payload) return null;
        const data: PixData = {
          encodedImage: pix.encodedImage,
          payload: pix.payload,
          ...(pix.expirationDate ? { expirationDate: pix.expirationDate } : {}),
        };
        this.rememberPix(providerPaymentId, data);
        return data;
      })
      .catch(() => {
        this.logger.warn(
          'Não foi possível atualizar os dados Pix durante uma leitura pública.',
        );
        return null;
      })
      .finally(() => {
        this.pixInFlight.delete(providerPaymentId);
      });
    this.pixInFlight.set(providerPaymentId, request);
    return request;
  }

  private rememberPix(providerPaymentId: string, data: PixData): void {
    const now = Date.now();
    let expiresAt = now + PIX_CACHE_TTL_MS;
    const expiration = data.expirationDate ? Date.parse(data.expirationDate) : NaN;
    if (Number.isFinite(expiration)) expiresAt = Math.min(expiresAt, expiration);
    if (expiresAt <= now) {
      this.pixCache.delete(providerPaymentId);
      return;
    }
    if (this.pixCache.size >= PIX_CACHE_MAX_ENTRIES && !this.pixCache.has(providerPaymentId)) {
      for (const [key, entry] of this.pixCache) {
        if (entry.expiresAt <= now) this.pixCache.delete(key);
      }
      if (this.pixCache.size >= PIX_CACHE_MAX_ENTRIES) {
        const oldest = this.pixCache.keys().next().value;
        if (oldest !== undefined) this.pixCache.delete(oldest);
      }
    }
    this.pixCache.set(providerPaymentId, { data, expiresAt });
  }

  private async applyAlternativeState(
    tx: Prisma.TransactionClient,
    paymentId: string,
    target: PaymentStatus,
  ): Promise<void> {
    await applyPaymentState(tx, {
      paymentId,
      target,
      mode: 'SNAPSHOT',
      source: 'CHECKOUT',
      reference: 'alternative-after-paid',
    });
  }

  private async orderStatusAfterAttemptStops(
    tx: Prisma.TransactionClient,
    chargeId: string,
    stoppedPaymentId: string,
  ): Promise<'READY' | 'PENDING_PAYMENT'> {
    const anotherActive = await tx.payment.count({
      where: {
        chargeId,
        id: { not: stoppedPaymentId },
        status: {
          in: [PaymentStatus.PENDING, PaymentStatus.OVERDUE],
        },
      },
    });
    return anotherActive > 0 ? 'PENDING_PAYMENT' : 'READY';
  }

  private async toResponse(charge: PublicChargeRecord): Promise<PublicChargeResponseDto> {
    const items: PublicChargeItemDto[] =
      charge.items.length > 0
        ? charge.items.map((item) => ({
            name: item.productName,
            quantity: item.quantity,
            unitPrice: this.decimalToNumber(item.unitPrice),
            lineTotal: this.decimalToNumber(item.lineTotal),
            ...(charge.orderKind === 'PRODUCT'
              ? {
                  fulfillmentType: item.fulfillmentType as PublicFulfillmentType,
                  ...(item.productType
                    ? { productType: item.productType as PublicProductType }
                    : {}),
                }
              : {}),
          }))
        : [
            {
              name: charge.description?.trim() || 'Pagamento',
              quantity: 1,
              unitPrice: this.decimalToNumber(charge.totalAmount ?? charge.value),
              lineTotal: this.decimalToNumber(charge.totalAmount ?? charge.value),
            },
          ];

    const shipments: PublicChargeShipmentDto[] = charge.shipments.map((shipment) => ({
      type: shipment.type as PublicShipmentType,
      shippingAmount: this.decimalToNumber(shipment.shippingAmount),
      ...(shipment.estimatedDaysMin != null
        ? { estimatedDaysMin: shipment.estimatedDaysMin }
        : {}),
      ...(shipment.estimatedDaysMax != null
        ? { estimatedDaysMax: shipment.estimatedDaysMax }
        : {}),
    }));

    const availablePayments = await this.resolveAvailablePayments(charge);
    const activePayment = availablePayments[0];

    return {
      publicToken: charge.publicToken,
      orderStatus: charge.orderStatus as PublicOrderStatus,
      ...(charge.orderKind ? { orderKind: charge.orderKind as PublicOrderKind } : {}),
      customerName: charge.customerName,
      description: charge.description ?? undefined,
      items,
      subtotal: this.decimalToNumber(charge.subtotal),
      discountAmount: this.decimalToNumber(charge.discountAmount),
      shippingAmount: this.decimalToNumber(charge.shippingAmount),
      totalAmount: this.decimalToNumber(charge.totalAmount),
      maxInstallments: charge.maxInstallments,
      shipments,
      expiresAt: charge.expiresAt?.toISOString(),
      availablePayments,
      ...(activePayment ? { activePayment } : {}),
    };
  }

  private async resolveAvailablePayments(
    charge: PublicChargeRecord,
  ): Promise<PublicActivePaymentDto[]> {
    if (charge.orderStatus !== 'PENDING_PAYMENT') return [];

    const byMethod = new Map<
      PublicPaymentMethod,
      PublicChargeRecord['payments'][number]
    >();

    // A ordenacao createdAt DESC permanece util apenas para escolher a
    // tentativa reutilizavel mais recente de CADA metodo. Ela nao decide mais
    // qual tela o cliente esta vendo.
    for (const candidate of charge.payments) {
      if (
        !ACTIVE_PAYMENT_STATUSES.has(candidate.status) &&
        !PAID_PAYMENT_STATUSES.has(candidate.status)
      ) {
        continue;
      }

      const method: PublicPaymentMethod =
        candidate.billingType === 'PIX' ? 'PIX' : 'CARD';
      if (!byMethod.has(method)) {
        byMethod.set(method, candidate);
      }
    }

    const available: PublicActivePaymentDto[] = [];
    for (const payment of byMethod.values()) {
      let pixExpirationDate: string | undefined;
      let pixQrCode = payment.pixQrCode;
      let pixCopyPaste = payment.pixCopyPaste;

      if (payment.billingType === 'PIX' && payment.providerPaymentId) {
        const pix = await this.readPix(payment.providerPaymentId);
        if (pix) {
          pixQrCode = pix.encodedImage;
          pixCopyPaste = pix.payload;
          pixExpirationDate = pix.expirationDate;
        }
      }

      available.push(
        this.toPublicPayment(
          { ...payment, pixQrCode, pixCopyPaste },
          pixExpirationDate,
        ),
      );
    }

    if (available.length > 0) return available;

    if (charge.billingType === 'PIX' && (charge.pixQrCode || charge.pixCopiaECola)) {
      return [
        {
          method: 'PIX',
          status: 'PENDING',
          installments: 1,
          amount: this.decimalToNumber(charge.totalAmount ?? charge.value),
          ...(charge.pixQrCode ? { pixQrCode: charge.pixQrCode } : {}),
          ...(charge.pixCopiaECola ? { pixCopyPaste: charge.pixCopiaECola } : {}),
        },
      ];
    }

    if (
      (charge.billingType === 'CREDIT_CARD' || charge.billingType === 'UNDEFINED') &&
      charge.invoiceUrl
    ) {
      return [
        {
          method: 'CARD',
          status: 'PENDING',
          installments: 1,
          amount: this.decimalToNumber(charge.totalAmount ?? charge.value),
          invoiceUrl: charge.invoiceUrl,
        },
      ];
    }

    return [];
  }

  private toPublicPayment(
    payment: Pick<
      StartPaymentRecord,
      'billingType' | 'amount' | 'status' | 'invoiceUrl' | 'pixQrCode' | 'pixCopyPaste' | 'installments'
    >,
    pixExpirationDate?: string,
  ): PublicActivePaymentDto {
    const method: PublicPaymentMethod =
      payment.billingType === 'PIX' ? 'PIX' : 'CARD';
    const status = this.publicPaymentStatus(payment.status);

    return {
      method,
      status,
      installments: payment.installments ?? 1,
      amount: this.decimalToNumber(payment.amount),
      ...(payment.invoiceUrl ? { invoiceUrl: payment.invoiceUrl } : {}),
      ...(payment.pixQrCode ? { pixQrCode: payment.pixQrCode } : {}),
      ...(payment.pixCopyPaste ? { pixCopyPaste: payment.pixCopyPaste } : {}),
      ...(pixExpirationDate ? { pixExpirationDate } : {}),
    };
  }

  private publicPaymentStatus(status: PaymentStatus): PublicPaymentStatus {
    if (status === PaymentStatus.RECEIVED) return 'RECEIVED';
    if (status === PaymentStatus.CONFIRMED) return 'CONFIRMED';
    if (status === PaymentStatus.OVERDUE) return 'OVERDUE';
    return 'PENDING';
  }

  private paymentStatusFromProvider(status?: string): PaymentStatus {
    if (status === 'RECEIVED') return PaymentStatus.RECEIVED;
    if (status === 'CONFIRMED') return PaymentStatus.CONFIRMED;
    if (status === 'OVERDUE') return PaymentStatus.OVERDUE;
    if (status === 'REFUNDED') return PaymentStatus.REFUNDED;
    return PaymentStatus.PENDING;
  }

  private isProviderPaid(status?: string): boolean {
    return status === 'CONFIRMED' || status === 'RECEIVED';
  }

  private isLocalPaid(status: PaymentStatus): boolean {
    return PAID_PAYMENT_STATUSES.has(status);
  }

  private billingTypeFor(method: PublicPaymentMethod): 'PIX' | 'CREDIT_CARD' {
    return method === 'PIX' ? 'PIX' : 'CREDIT_CARD';
  }

  private resolveDueDate(charge: StartChargeRecord): Date {
    const candidate = charge.expiresAt ?? charge.dueDate;
    if (candidate) return candidate;
    return new Date();
  }

  private formatAsaasDate(date: Date): string {
    return date.toISOString().slice(0, 10);
  }

  private externalReference(paymentId: string): string {
    return 'canfy-payment-' + paymentId;
  }

  private decimalToNumber(
    value: Prisma.Decimal | number | null | undefined,
  ): number {
    return value == null ? 0 : Number(value.toString());
  }

  private async acquireLock(
    tx: Prisma.TransactionClient,
    key: string,
  ): Promise<void> {
    // pg_advisory_xact_lock() retorna o tipo PostgreSQL "void". Quando a funcao
    // e selecionada diretamente, o Prisma tenta desserializar essa coluna e
    // falha com P2010 ("Failed to deserialize column of type 'void'").
    // O CTE materializado garante a execucao do lock, mas devolve ao Prisma
    // apenas um inteiro suportado. O lock continua transaction-scoped.
    await tx.$queryRaw(
      Prisma.sql`
        WITH acquired_lock AS MATERIALIZED (
          SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))
        )
        SELECT 1 AS locked
        FROM acquired_lock
      `,
    );
  }

  private assertToken(token: string): void {
    if (!PUBLIC_TOKEN_V4.test(token)) {
      throw new NotFoundException('Cobrança não encontrada');
    }
  }

  private assertPayableTotal(value: Prisma.Decimal | number | null | undefined): void {
    const total = this.decimalToNumber(value);
    if (!Number.isFinite(total) || total <= 0) {
      throw new GoneException('Esta cobrança não está disponível para pagamento');
    }
  }

  private assertChargeAvailable<T extends {
    isActive: boolean;
    orderStatus: string;
    expiresAt: Date | null;
  }>(charge: T | null): asserts charge is T {
    if (!charge || !charge.isActive) {
      throw new NotFoundException('Cobrança não encontrada');
    }
    if (!EXIBIVEL.has(charge.orderStatus as PublicOrderStatus)) {
      throw new GoneException('Esta cobrança não está mais disponível');
    }
    if (
      charge.orderStatus !== 'PAID' &&
      charge.expiresAt &&
      charge.expiresAt.getTime() < Date.now()
    ) {
      throw new GoneException('Este link de pagamento expirou');
    }
  }

  /**
   * Motivo gravado em payments.failure_reason (interno; nunca exibido ao
   * paciente). Formatos:
   * - ASAAS_OUTCOME_UNKNOWN_<HTTP_5xx|TIMEOUT|NETWORK|INVALID_RESPONSE|LOCAL>:
   *   o POST /payments pode ter criado a cobrança; elegível à recuperação.
   * - ASAAS_HTTP_<4xx>[_CÓDIGOS][_RESTRIÇÃO]: recusa definitiva do Asaas,
   *   ex.: ASAAS_HTTP_400_INVALID_ACTION_SPLIT_WALLET_BLOCKED.
   * - ASAAS_PRE_PAYMENT_<...>: falhou antes do POST /payments (ex.: cliente).
   * - ASAAS_<KIND>: não enviado (ex.: LOCAL_THROTTLED).
   * - LOCAL_<CÓDIGO>: pré-condição local (ex.: CUSTOMER_NOT_LINKED).
   */
  private providerFailureReason(error: unknown, paymentPostAttempted: boolean): string {
    if (!(error instanceof AsaasApiException)) {
      if (paymentPostAttempted) return OUTCOME_UNKNOWN_PREFIX + 'LOCAL';
      const code =
        error instanceof Error && /^[A-Z][A-Z0-9_]{2,60}$/.test(error.message)
          ? error.message
          : 'ERROR';
      return 'LOCAL_' + code;
    }

    const status =
      error.providerStatus !== undefined ? 'HTTP_' + error.providerStatus : error.kind;
    if (paymentPostAttempted && error.outcomeUnknown) {
      return (OUTCOME_UNKNOWN_PREFIX + status).slice(0, 255);
    }
    const definitive = error.providerStatus !== undefined && error.providerStatus < 500;
    if (!definitive) {
      return ((paymentPostAttempted ? 'ASAAS_' : 'ASAAS_PRE_PAYMENT_') + status).slice(0, 255);
    }

    const restriction = error.details.financialRestriction;
    const codes = error.errorCodes
      .slice(0, 3)
      .map((code) =>
        code
          .toUpperCase()
          .replace(/[^A-Z0-9_-]+/g, '_')
          .slice(0, 80),
      )
      .filter(Boolean);

    const base = 'ASAAS_' + status + (codes.length > 0 ? '_' + codes.join('_') : '');
    return (
      restriction && !base.includes(restriction) ? base + '_' + restriction : base
    ).slice(0, 255);
  }

  /** Falhas anteriores ao deploy (TRANSPORT/5xx) continuam elegíveis. */
  private isAmbiguousFailure(reason: string | null): boolean {
    if (!reason) return false;
    return (
      reason.startsWith(OUTCOME_UNKNOWN_PREFIX) ||
      reason === 'ASAAS_TRANSPORT' ||
      reason === 'PROVIDER_REQUEST_FAILED' ||
      /^ASAAS_HTTP_5\d\d(_|$)/.test(reason)
    );
  }

  private splitWalletIds(payload: Record<string, unknown>): string[] {
    const split = Array.isArray(payload.split) ? payload.split : [];
    return split
      .map((row) => (row as { walletId?: unknown }).walletId)
      .filter((walletId): walletId is string => typeof walletId === 'string' && walletId.length > 0);
  }

  /**
   * Registra a restrição de recebimento somente para wallets que o próprio
   * Asaas citou na recusa e que estavam nesta cobrança. Sem citação, nada é
   * inferido: o motivo fica no failureReason para análise.
   */
  private async recordRestrictionEvidence(
    tx: Prisma.TransactionClient,
    error: unknown,
    payloadWalletIds: string[],
  ): Promise<void> {
    if (!(error instanceof AsaasApiException)) return;
    const restriction = error.details.financialRestriction;
    if (!restriction) return;
    const inPayload = new Set(payloadWalletIds.map((walletId) => walletId.toLowerCase()));
    const cited = (error.details.walletIds ?? []).filter((walletId) =>
      inPayload.has(walletId.toLowerCase()),
    );
    if (cited.length === 0) {
      this.logger.warn(
        `Recusa de split classificada como ${restriction} sem wallet identificada pelo Asaas; ` +
          `destinatários nesta cobrança: ${payloadWalletIds.length}.`,
      );
      return;
    }
    await recordSplitRestriction(tx, cited, restriction);
  }

  private publicProviderError(): ServiceUnavailableException {
    return new ServiceUnavailableException(
      'Não foi possível iniciar o pagamento agora. Tente novamente em alguns instantes.',
    );
  }

  private async compensateProviderPayment(
    payment: { id: string; installmentId?: string; count: number },
  ): Promise<void> {
    try {
      if (payment.count > 1) {
        if (!payment.installmentId) {
          this.logger.error('Parcelamento criado sem ID retornado. Não é seguro apagar apenas a primeira cobrança; reconciliação manual necessária.');
          return;
        }
        await cancelUnpaidInstallmentGroup(this.asaas, payment.installmentId, payment.count);
      } else {
        await this.asaas.delete<void>('/payments/' + encodeURIComponent(payment.id));
      }
    } catch {
      this.logger.error('Falha ao compensar cobrança no Asaas. Conferir cobranças órfãs antes de nova tentativa.');
    }
  }
}