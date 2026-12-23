import { Prisma } from '@prisma/client';

/**
 * Bloqueia a linha do produto até o fim da transação (SELECT ... FOR UPDATE).
 *
 * Toda gravação do cadastro e da classificação de um produto — o salvamento pelo painel e o
 * preenchimento em lote — começa por aqui e só então lê o produto, suas associações e supressões.
 * Assim duas operações sobre o mesmo produto nunca decidem com dados lidos antes da outra gravar:
 * a segunda espera e enxerga o que a primeira confirmou.
 *
 * Devolve false quando o produto não existe mais (foi excluído por outra operação).
 */
export async function lockProductRow(tx: Prisma.TransactionClient, productId: string): Promise<boolean> {
  const rows = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT "id" FROM "products" WHERE "id" = ${productId} FOR UPDATE`;
  return rows.length > 0;
}
