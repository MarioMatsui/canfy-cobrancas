import { PrismaClient } from '@prisma/client';
import { PrismaService } from '../common/prisma/prisma.service';
import { createPrisma, integrationDatabaseUrl } from './harness';

/**
 * Transações interativas contra PostgreSQL real.
 *
 * Com o limite padrão do Prisma (5s), uma transação legítima porém lenta — por exemplo a
 * conciliação de um parcelamento quando cada instrução custa ~130 ms de rede — é abortada
 * com P2028 e o pagamento fica sem confirmar. O cliente da aplicação usa limites próprios
 * (prismaTransactionOptions); este teste garante que eles continuam em vigor.
 */
let prisma: PrismaService;
let prismaDefaults: PrismaClient;

beforeAll(() => {
  prisma = createPrisma();
  prismaDefaults = new PrismaClient({ datasources: { db: { url: integrationDatabaseUrl() } } });
});

afterAll(async () => {
  await prisma.$disconnect();
  await prismaDefaults.$disconnect();
});

const slowTransaction = (client: PrismaClient) =>
  client.$transaction(async tx => {
    await tx.$queryRaw`SELECT pg_sleep(5.5)::text`;
    const [row] = await tx.$queryRaw<Array<{ ok: number }>>`SELECT 1 AS ok`;
    return row.ok;
  });

it('controle: com os limites padrão do Prisma a mesma transação falha com P2028', async () => {
  await expect(slowTransaction(prismaDefaults)).rejects.toMatchObject({ code: 'P2028' });
});

it('a aplicação conclui uma transação que dura mais de 5s', async () => {
  await expect(slowTransaction(prisma)).resolves.toBe(1);
});
