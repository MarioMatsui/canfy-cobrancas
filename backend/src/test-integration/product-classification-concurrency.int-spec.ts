import { FulfillmentType, PrismaClient, ProductClassificationSource, SubaccountType } from '@prisma/client';
import { runDb } from '../cli/classify-products';
import { ExchangeRateService } from '../common/exchange-rate/exchange-rate.service';
import { PrismaService } from '../common/prisma/prisma.service';
import { ProductsService } from '../modules/products/products.service';
import { createPrisma, createSubaccount, integrationDatabaseUrl, quietLogs, resetDatabase } from './harness';

/**
 * Concorrência da classificação contra PostgreSQL real: edições administrativas simultâneas e o
 * preenchimento em lote (CLI) disputando o mesmo produto.
 *
 * Técnica (não depende de como o código é escrito): uma transação auxiliar segura a linha do produto
 * (FOR UPDATE); cada operação é iniciada e só se passa à seguinte quando o PostgreSQL mostra mais uma
 * sessão esperando por bloqueio. Ao soltar a linha, as operações seguem na ordem de chegada. Código que
 * decide com dados lidos antes de obter o bloqueio grava, nesse ponto, uma classificação desatualizada.
 *
 * O resultado esperado de cada cenário é declarado no teste a partir do cadastro final do produto.
 */
const exchangeRates = { tryGetUsdBrlQuote: jest.fn().mockResolvedValue(null) } as unknown as ExchangeRateService;

const CBD = '00000000-0000-4000-8000-000000000001';
const THC = '00000000-0000-4000-8000-000000000002';

let prisma: PrismaService;
let holder: PrismaClient;
let service: ProductsService;
let supplier: { id: string };
let sequence = 0;

beforeAll(async () => {
  prisma = createPrisma();
  holder = new PrismaClient({ datasources: { db: { url: integrationDatabaseUrl() } } });
  quietLogs();
  await resetDatabase(prisma);
  service = new ProductsService(prisma, exchangeRates);
  supplier = await createSubaccount(prisma, 'bbbbbbbb-0000-4000-8000-000000000001', {
    type: SubaccountType.SUPPLIER, fulfillmentType: FulfillmentType.INTERNATIONAL, name: 'Fornecedor Concorrência',
  });
});
afterAll(async () => {
  await resetDatabase(prisma);
  await holder.$disconnect();
  await prisma.$disconnect();
  jest.restoreAllMocks();
});

async function createProduct(name: string, description?: string) {
  const product = await service.create({
    name, description, productType: 'OIL' as any, defaultPrice: 100, supplierSubaccountId: supplier.id,
    sku: `CONC-${++sequence}`,
  });
  return product.id as string;
}

/** Estado de um produto legado: cadastrado antes do recurso, sem classificação gravada. */
async function createLegacyProduct(name: string, description?: string) {
  const id = await createProduct(name, description);
  await prisma.productPhytocannabinoid.deleteMany({ where: { productId: id } });
  await prisma.$executeRaw`UPDATE "products" SET "spectrum" = NULL, "spectrum_source" = 'AUTO' WHERE "id" = ${id}`;
  return id;
}

async function stateOf(id: string) {
  const product = await prisma.product.findUniqueOrThrow({
    where: { id },
    select: {
      name: true, description: true, spectrum: true, spectrumSource: true,
      phytocannabinoids: { select: { source: true, phytocannabinoid: { select: { name: true } } } },
      phytocannabinoidSuppressions: { select: { phytocannabinoid: { select: { name: true } } } },
    },
  });
  return {
    name: product.name,
    description: product.description,
    spectrum: product.spectrum,
    spectrumSource: product.spectrumSource,
    links: product.phytocannabinoids.map((link) => `${link.phytocannabinoid.name}:${link.source}`).sort(),
    suppressed: product.phytocannabinoidSuppressions.map((item) => item.phytocannabinoid.name).sort(),
  };
}

async function lockWaiters(): Promise<number> {
  const [row] = await holder.$queryRaw<Array<{ count: bigint }>>`
    SELECT count(*) AS count FROM pg_stat_activity
    WHERE datname = current_database() AND wait_event_type = 'Lock' AND pid <> pg_backend_pid()`;
  return Number(row.count);
}

async function waitForWaiters(count: number, what: string) {
  const deadline = Date.now() + 4000;
  while (Date.now() < deadline) {
    if ((await lockWaiters()) >= count) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`${what} não chegou a esperar pela linha do produto (${await lockWaiters()} sessões aguardando).`);
}

type Outcome = { ok: true; value: unknown } | { ok: false; error: unknown };

/**
 * Inicia as operações uma a uma, cada qual já parada à espera da linha do produto antes da seguinte
 * começar, e então as libera: executam na ordem em que foram iniciadas.
 */
async function pileUp(productId: string, operations: Array<[string, () => Promise<unknown>]>): Promise<Outcome[]> {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let locked!: () => void;
  const ready = new Promise<void>((resolve) => { locked = resolve; });
  const holding = holder.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT "id" FROM "products" WHERE "id" = ${productId} FOR UPDATE`;
    locked();
    await gate;
  }, { timeout: 20_000, maxWait: 10_000 });
  await ready;

  const running: Array<Promise<Outcome>> = [];
  try {
    for (let index = 0; index < operations.length; index++) {
      const [label, run] = operations[index];
      running.push(run().then(
        (value): Outcome => ({ ok: true, value }),
        (error): Outcome => ({ ok: false, error }),
      ));
      await waitForWaiters(index + 1, label);
    }
  } finally {
    release();
    await holding;
  }
  return Promise.all(running);
}

const succeeded = (outcomes: Outcome[]) =>
  outcomes.map((outcome) => (outcome.ok ? 'ok' : String((outcome.error as Error)?.message ?? outcome.error)));

describe('edições administrativas simultâneas do mesmo produto', () => {
  it.each([
    ['nome antes da descrição', false],
    ['descrição antes do nome', true],
  ])('nome e descrição alterados ao mesmo tempo (%s): a classificação corresponde ao cadastro final', async (_label, reversed) => {
    const id = await createProduct('Óleo Neutro');
    const rename: [string, () => Promise<unknown>] = ['edição do nome', () => service.update(id, { name: 'Óleo 1000mg CBD' })];
    const describe_: [string, () => Promise<unknown>] = [
      'edição da descrição', () => service.update(id, { description: 'Espectro: Broad Spectrum. Contém CBN.' }),
    ];
    const outcomes = await pileUp(id, reversed ? [describe_, rename] : [rename, describe_]);
    expect(succeeded(outcomes)).toEqual(['ok', 'ok']);
    expect(await stateOf(id)).toEqual({
      name: 'Óleo 1000mg CBD',
      description: 'Espectro: Broad Spectrum. Contém CBN.',
      spectrum: 'BROAD_SPECTRUM',
      spectrumSource: 'AUTO',
      links: ['CBD:AUTO', 'CBN:AUTO'],
      suppressed: [],
    });
  });

  it.each([
    ['correção manual primeiro', false],
    ['edição do nome primeiro', true],
  ])('correção manual do espectro e edição do nome ao mesmo tempo (%s): a correção manual prevalece', async (_label, reversed) => {
    const id = await createProduct('Óleo Full Spectrum 500mg CBD');
    const manual: [string, () => Promise<unknown>] = ['correção manual', () => service.update(id, { spectrum: 'ISOLATE' as any })];
    const rename: [string, () => Promise<unknown>] = [
      'edição do nome', () => service.update(id, { name: 'Óleo Broad Spectrum 500mg CBD' }),
    ];
    const outcomes = await pileUp(id, reversed ? [rename, manual] : [manual, rename]);
    expect(succeeded(outcomes)).toEqual(['ok', 'ok']);
    expect(await stateOf(id)).toMatchObject({
      name: 'Óleo Broad Spectrum 500mg CBD', spectrum: 'ISOLATE', spectrumSource: 'MANUAL',
    });
  });

  it.each([
    ['remoção primeiro', false],
    ['edição primeiro', true],
  ])('remoção de um composto e edição da descrição ao mesmo tempo (%s): o composto retirado não volta', async (_label, reversed) => {
    const id = await createProduct('Óleo 500mg CBD + 10mg THC');
    expect((await stateOf(id)).links).toEqual(['CBD:AUTO', 'THC:AUTO']);
    const removeThc: [string, () => Promise<unknown>] = [
      'remoção do THC', () => service.update(id, { phytocannabinoids: [{ id: CBD }] }),
    ];
    const edit: [string, () => Promise<unknown>] = ['edição da descrição', () => service.update(id, { description: 'Uso noturno.' })];
    const outcomes = await pileUp(id, reversed ? [edit, removeThc] : [removeThc, edit]);
    expect(succeeded(outcomes)).toEqual(['ok', 'ok']);
    expect(await stateOf(id)).toMatchObject({ description: 'Uso noturno.', links: ['CBD:AUTO'], suppressed: ['THC'] });
  });

  it('dez edições simultâneas, sem ordem controlada: o resultado é sempre o do cadastro final', async () => {
    const id = await createProduct('Óleo Neutro');
    const names = ['Óleo Full Spectrum 100mg CBD', 'Óleo Broad Spectrum 100mg CBN', 'Óleo Isolate 100mg CBG', 'Óleo Neutro'];
    const descriptions = ['Contém THC.', 'Contém CBC.', '', 'Espectro: Full Spectrum'];
    for (let round = 0; round < 3; round++) {
      const results = await Promise.allSettled(Array.from({ length: 10 }, (_, index) =>
        index % 2 === 0
          ? service.update(id, { name: names[(index / 2 + round) % names.length] })
          : service.update(id, { description: descriptions[((index - 1) / 2 + round) % descriptions.length] })));
      expect(results.filter((result) => result.status === 'rejected')).toEqual([]);
      const state = await stateOf(id);
      // Oráculo: o que um salvamento isolado do mesmo cadastro grava.
      const reference = await createProduct(state.name, state.description ?? undefined);
      const expected = await stateOf(reference);
      expect([state.spectrum, state.spectrumSource, state.links]).toEqual([expected.spectrum, expected.spectrumSource, expected.links]);
      await service.remove(reference);
    }
  });
});

describe('preenchimento em lote (CLI) disputando o produto com o painel', () => {
  it('edição do nome entre a leitura e a gravação do lote: não grava classificação do texto antigo', async () => {
    const id = await createLegacyProduct('Óleo Full Spectrum 500mg CBD');
    const outcomes = await pileUp(id, [
      ['edição do nome', () => service.update(id, { name: 'Óleo Broad Spectrum 500mg CBN' })],
      ['lote', () => runDb(prisma, { apply: true })],
    ]);
    expect(succeeded(outcomes)).toEqual(['ok', 'ok']);
    expect(await stateOf(id)).toMatchObject({
      name: 'Óleo Broad Spectrum 500mg CBN', spectrum: 'BROAD_SPECTRUM', spectrumSource: 'AUTO', links: ['CBN:AUTO'],
    });
  });

  it('correção manual do espectro entre a leitura e a gravação do lote: não é sobrescrita', async () => {
    const id = await createLegacyProduct('Óleo Full Spectrum 500mg CBD');
    const outcomes = await pileUp(id, [
      ['correção manual', () => service.update(id, { spectrum: 'ISOLATE' as any })],
      ['lote', () => runDb(prisma, { apply: true })],
    ]);
    expect(succeeded(outcomes)).toEqual(['ok', 'ok']);
    expect(await stateOf(id)).toMatchObject({ spectrum: 'ISOLATE', spectrumSource: 'MANUAL' });
  });

  it('composto associado e logo retirado pelo administrador durante o lote: não é recriado', async () => {
    const id = await createLegacyProduct('Óleo Full Spectrum 500mg CBD + 10mg THC');
    const outcomes = await pileUp(id, [
      // O primeiro salvamento associa CBD e THC (automático); o segundo retira o THC, que fica suprimido.
      ['salvamento', () => service.update(id, { description: 'Uso noturno.' })],
      ['remoção do THC', () => service.update(id, { phytocannabinoids: [{ id: CBD }] })],
      ['lote', () => runDb(prisma, { apply: true })],
    ]);
    expect(succeeded(outcomes)).toEqual(['ok', 'ok', 'ok']);
    expect(await stateOf(id)).toMatchObject({ links: ['CBD:AUTO'], suppressed: ['THC'] });
    expect(await prisma.productPhytocannabinoid.count({ where: { productId: id, phytocannabinoidId: THC } })).toBe(0);
  });

  it('produto excluído durante o lote: a execução continua e os demais produtos são classificados', async () => {
    const doomed = await createLegacyProduct('Óleo Full Spectrum 500mg CBD (a excluir)');
    const other = await createLegacyProduct('Óleo Isolate 300mg CBG');
    const outcomes = await pileUp(doomed, [
      ['exclusão', () => service.remove(doomed)],
      ['lote', () => runDb(prisma, { apply: true })],
    ]);
    expect(succeeded(outcomes)).toEqual(['ok', 'ok']);
    expect(await prisma.product.count({ where: { id: doomed } })).toBe(0);
    expect(await stateOf(other)).toMatchObject({ spectrum: 'ISOLATE', spectrumSource: 'AUTO', links: ['CBG:AUTO'] });
  });

  it('dois lotes ao mesmo tempo: mesmo resultado de um só, sem erro nem duplicidade', async () => {
    const ids = [];
    for (let index = 0; index < 12; index++) ids.push(await createLegacyProduct(`Óleo Broad Spectrum ${100 + index}mg CBD + ${index + 1}mg CBN`));
    const results = await Promise.allSettled([runDb(prisma, { apply: true, batch: 5 }), runDb(prisma, { apply: true, batch: 7 })]);
    expect(results.map((result) => result.status)).toEqual(['fulfilled', 'fulfilled']);
    for (const id of ids) {
      expect(await stateOf(id)).toMatchObject({ spectrum: 'BROAD_SPECTRUM', spectrumSource: 'AUTO', links: ['CBD:AUTO', 'CBN:AUTO'] });
    }
    expect((await runDb(prisma, { apply: false })).report.summary).toMatchObject({
      spectrum: { wouldChange: 0 }, phytocannabinoids: { linksToAdd: 0, linksToRemove: 0 },
    });
  });

  it('o lote não altera produtos de origem manual nem o cadastro comercial', async () => {
    const id = await createLegacyProduct('Óleo Full Spectrum 500mg CBD');
    await service.update(id, { spectrum: null as any });
    const before = await prisma.product.findUniqueOrThrow({ where: { id } });
    await runDb(prisma, { apply: true });
    const after = await prisma.product.findUniqueOrThrow({ where: { id } });
    expect(after).toEqual(before);
    expect(after.spectrumSource).toBe(ProductClassificationSource.MANUAL);
  });
});
