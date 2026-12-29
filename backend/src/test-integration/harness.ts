import { Logger } from '@nestjs/common';
import { OrderStatus, PaymentStatus, Prisma, PrismaClient } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { AsaasApiException, AsaasService } from '../asaas/asaas.service';
import { PrismaService, prismaTransactionOptions } from '../common/prisma/prisma.service';

/**
 * Banco de testes descartável. Por segurança, recusa qualquer URL cujo nome de
 * banco não termine em "_test" (nunca roda contra produção).
 */
export function integrationDatabaseUrl(): string {
  const url = process.env.INTEGRATION_DATABASE_URL ?? '';
  const name = url.split('?')[0].split('/').pop() ?? '';
  if (!url || !name.endsWith('_test')) {
    throw new Error(
      'Defina INTEGRATION_DATABASE_URL apontando para um banco descartável cujo nome termine em _test.',
    );
  }
  return url;
}

export function createPrisma(): PrismaService {
  const url = integrationDatabaseUrl();
  process.env.DATABASE_URL = url;
  // Mesmos limites de transação do PrismaService da aplicação.
  return new PrismaClient({
    datasources: { db: { url } },
    transactionOptions: prismaTransactionOptions(),
  }) as PrismaService;
}

export async function resetDatabase(prisma: PrismaClient): Promise<void> {
  await prisma.$executeRawUnsafe(`
    TRUNCATE TABLE payment_state_events, webhook_logs, split_results, payment_installments,
      payments, charge_splits, charges, subaccounts, customers, product_classification_runs RESTART IDENTITY CASCADE
  `);
}

export function quietLogs(): void {
  for (const level of ['log', 'warn', 'error', 'debug'] as const) {
    jest.spyOn(Logger.prototype, level).mockImplementation(() => undefined);
  }
}

export async function createSubaccount(prisma: PrismaClient, walletId: string, extra: Partial<Prisma.SubaccountCreateInput> = {}) {
  return prisma.subaccount.create({
    data: {
      asaasId: 'acc_' + randomUUID().slice(0, 8),
      walletId,
      name: 'Fornecedor ' + walletId.slice(0, 6),
      cpfCnpj: '00000000000191',
      ...extra,
    },
  });
}

export async function createCharge(
  prisma: PrismaClient,
  options: {
    orderStatus?: OrderStatus;
    total?: string;
    splits?: Array<{ subaccountId: string; calculatedValue: string }>;
    createdAt?: Date;
  } = {},
) {
  const total = options.total ?? '110.00';
  return prisma.charge.create({
    data: {
      customerName: 'Paciente Teste',
      subtotal: total,
      totalAmount: total,
      orderStatus: options.orderStatus ?? 'PENDING_PAYMENT',
      publicToken: 'tok_' + randomUUID(),
      billingType: 'UNDEFINED',
      value: total,
      status: 'PENDING',
      ...(options.createdAt ? { createdAt: options.createdAt } : {}),
      splits: {
        create: (options.splits ?? []).map((split) => ({
          subaccountId: split.subaccountId,
          recipientType: 'SUPPLIER' as const,
          calculationType: 'FIXED' as const,
          calculatedValue: split.calculatedValue,
        })),
      },
    },
  });
}

export async function createPayment(
  prisma: PrismaClient,
  chargeId: string,
  options: {
    providerPaymentId?: string | null;
    billingType?: string;
    status?: PaymentStatus;
    amount?: string;
    installments?: number;
    providerInstallmentId?: string | null;
    createdAt?: Date;
    paidAt?: Date | null;
  } = {},
) {
  return prisma.payment.create({
    data: {
      chargeId,
      providerPaymentId:
        options.providerPaymentId === undefined ? 'pay_' + randomUUID().slice(0, 12) : options.providerPaymentId,
      billingType: options.billingType ?? 'PIX',
      amount: options.amount ?? '110.00',
      installments: options.installments ?? 1,
      providerInstallmentId: options.providerInstallmentId ?? null,
      status: options.status ?? PaymentStatus.PENDING,
      paidAt: options.paidAt ?? null,
      ...(options.createdAt ? { createdAt: options.createdAt } : {}),
    },
  });
}

type Responder = (path: string, method: string) => unknown;

/**
 * Asaas falso para testes de domínio: respostas por rota, registro de
 * chamadas e erros no formato do AsaasService real. Nenhuma chamada sai da
 * máquina.
 */
export class FakeAsaas {
  calls: Array<{ method: string; path: string }> = [];
  private routes: Array<{ method: string; match: RegExp | string; respond: Responder }> = [];

  on(method: string, match: RegExp | string, respond: unknown | Responder) {
    this.routes.unshift({
      method,
      match,
      respond: typeof respond === 'function' ? (respond as Responder) : () => respond,
    });
    return this;
  }

  private async handle<T>(method: string, path: string): Promise<T> {
    this.calls.push({ method, path });
    const route = this.routes.find(
      (item) =>
        item.method === method &&
        (typeof item.match === 'string' ? item.match === path : item.match.test(path)),
    );
    if (!route) throw new AsaasApiException(404);
    const value = route.respond(path, method);
    if (value instanceof Error) throw value;
    return value as T;
  }

  get = <T>(path: string) => this.handle<T>('GET', path);
  post = <T>(path: string) => this.handle<T>('POST', path);
  put = <T>(path: string) => this.handle<T>('PUT', path);
  delete = <T>(path: string) => this.handle<T>('DELETE', path);
  requestWithApiKey = <T>(method: string, path: string) => this.handle<T>(method, path);
  runInLane = <T>(_lane: string, fn: () => Promise<T>) => fn();
  backgroundBudget = () => 1000;
  cooldownUntil = () => 0;

  count(method: string, match: RegExp | string) {
    return this.calls.filter(
      (call) =>
        call.method === method &&
        (typeof match === 'string' ? call.path === match : match.test(call.path)),
    ).length;
  }

  asService(): AsaasService {
    return this as unknown as AsaasService;
  }
}
