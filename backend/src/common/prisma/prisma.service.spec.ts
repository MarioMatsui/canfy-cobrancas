import { prismaTransactionOptions } from './prisma.service';

describe('prismaTransactionOptions', () => {
  it('padrão: 30s de duração e 5s de espera por conexão', () => {
    expect(prismaTransactionOptions({})).toEqual({ timeout: 30_000, maxWait: 5_000 });
  });

  it('aceita valores dentro dos limites', () => {
    expect(
      prismaTransactionOptions({ PRISMA_TRANSACTION_TIMEOUT_MS: '60000', PRISMA_TRANSACTION_MAX_WAIT_MS: ' 10000 ' }),
    ).toEqual({ timeout: 60_000, maxWait: 10_000 });
  });

  it.each(['0', '4999', '120001', '-1', 'abc', '1e4', '30000ms', ''])(
    'duração inválida ou fora dos limites (%s) volta ao padrão',
    value => {
      expect(prismaTransactionOptions({ PRISMA_TRANSACTION_TIMEOUT_MS: value }).timeout).toBe(30_000);
    },
  );

  it.each(['0', '1999', '30001', '-1', 'abc', ''])(
    'espera inválida ou fora dos limites (%s) volta ao padrão',
    value => {
      expect(prismaTransactionOptions({ PRISMA_TRANSACTION_MAX_WAIT_MS: value }).maxWait).toBe(5_000);
    },
  );
});
