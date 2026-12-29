import { Injectable, OnModuleInit, OnModuleDestroy } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';

const DEFAULT_TRANSACTION_TIMEOUT_MS = 30_000;
const DEFAULT_TRANSACTION_MAX_WAIT_MS = 5_000;

function boundedMs(raw: string | undefined, fallback: number, min: number, max: number): number {
  const text = raw?.trim();
  if (!text || !/^\d{1,6}$/.test(text)) return fallback;
  const value = Number(text);
  return value >= min && value <= max ? value : fallback;
}

/**
 * Limites padrão das transações interativas (`prisma.$transaction(async tx => ...)`).
 *
 * O padrão do Prisma é 5s de duração e 2s de espera por conexão. Com o banco a ~130 ms por
 * instrução, uma transação legítima de 40 instruções (ex.: conciliar um parcelamento) já
 * estoura os 5s e falha com P2028, deixando o pagamento sem confirmar até uma nova tentativa
 * que falha do mesmo jeito. As transações que chamam o Asaas continuam definindo os próprios
 * limites no ponto de uso.
 *
 * Ajustáveis por PRISMA_TRANSACTION_TIMEOUT_MS (5000–120000) e
 * PRISMA_TRANSACTION_MAX_WAIT_MS (2000–30000); valores inválidos voltam ao padrão.
 */
export function prismaTransactionOptions(env: NodeJS.ProcessEnv = process.env) {
  return {
    timeout: boundedMs(env.PRISMA_TRANSACTION_TIMEOUT_MS, DEFAULT_TRANSACTION_TIMEOUT_MS, 5_000, 120_000),
    maxWait: boundedMs(env.PRISMA_TRANSACTION_MAX_WAIT_MS, DEFAULT_TRANSACTION_MAX_WAIT_MS, 2_000, 30_000),
  };
}

@Injectable()
export class PrismaService extends PrismaClient implements OnModuleInit, OnModuleDestroy {
  constructor() {
    super({ transactionOptions: prismaTransactionOptions() });
  }

  async onModuleInit() {
    await this.$connect();
  }

  async onModuleDestroy() {
    await this.$disconnect();
  }
}
