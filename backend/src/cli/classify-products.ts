/* eslint-disable no-console */
/**
 * Classificação do catálogo (espectro e fitocanabinoides) — dry-run por padrão.
 *
 *   node scripts/classify-products.cjs api  --url https://host/api [--injected-key] [--report arquivo.json]
 *   node scripts/classify-products.cjs db   [--apply] [--batch 100] [--report arquivo.json]
 *   node scripts/classify-products.cjs runs
 *   node scripts/classify-products.cjs revert-run --run <id> [--apply] [--report arquivo.json]
 *
 * Regras:
 * - `api` é auditoria somente leitura: percorre TODAS as páginas de
 *   GET /integrations/v1/catalog/products (escopo catalog:read) e aplica as regras em memória.
 *   A chave vem da variável CANFY_CATALOG_AUDIT_KEY ou, com --injected-key, é acrescentada fora do
 *   processo pelo ambiente (o CLI não a recebe). Só HTTPS, um único caminho, sem seguir
 *   redirecionamentos; a chave nunca é impressa nem gravada. Nada é gravado em lugar nenhum.
 * - `db` lê o banco de DATABASE_URL. Sem --apply nada é gravado. Com --apply grava, em lotes e em
 *   transação por produto, somente: products.spectrum quando a origem é AUTO, e associações de
 *   fitocanabinoides de origem AUTO. Associações MANUAL, supressões e espectros MANUAL nunca mudam.
 *   Reexecutar não altera nada (idempotente). Nome, descrição, preço e demais campos não são tocados
 *   (nem `updated_at`).
 * - Cada `db --apply` que altera algo é uma execução com identificador próprio; todas as alterações
 *   ficam em um diário (product_classification_changes). `revert-run` desfaz somente as alterações
 *   daquela execução que ainda são o estado vigente: produtos salvos depois, correções manuais e
 *   execuções posteriores são preservados. `runs` lista as execuções.
 * - Concorrência: cada produto é gravado em transação própria, com a linha bloqueada e os dados
 *   relidos depois do bloqueio (o painel faz o mesmo ao salvar).
 * - O relatório JSON traz, por produto, as evidências usadas, os casos ambíguos e os conflitos.
 * - Não inicia o servidor, filas nem rotinas agendadas.
 */
import { Prisma, PrismaClient, ProductClassificationSource } from '@prisma/client';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve as resolvePath } from 'node:path';
import {
  CatalogReport,
  ReportProduct,
  buildCatalogReport,
} from '../modules/products/classification/classification-report';
import { PhytocannabinoidRef, detectPhytocannabinoids, detectedPresentIds } from '../modules/products/classification/phytocannabinoid-detector';
import { planPhytocannabinoidLinks } from '../modules/products/classification/phytocannabinoid-links';
import { lockProductRow } from '../modules/products/classification/product-lock';
import { classifySpectrum } from '../modules/products/classification/spectrum-classifier';

type Flags = Map<string, string | true>;

export function parseArgs(argv: string[]): { command: string; flags: Flags } {
  const [command = 'help', ...rest] = argv;
  const flags: Flags = new Map();
  for (let index = 0; index < rest.length; index++) {
    const token = rest[index];
    if (!token.startsWith('--')) continue;
    const [name, inline] = token.slice(2).split('=', 2);
    if (inline !== undefined) flags.set(name, inline);
    else if (rest[index + 1] && !rest[index + 1].startsWith('--')) flags.set(name, rest[++index]);
    else flags.set(name, true);
  }
  return { command, flags };
}

const HELP = `Uso:
  classify-products api --url <base da API, ex.: https://host/api> [--injected-key] [--report arquivo.json]
  classify-products db [--apply] [--batch 100] [--report arquivo.json]
  classify-products runs
  classify-products revert-run --run <id> [--apply] [--report arquivo.json]
Sem --apply nada é gravado.`;

function printSummary(report: CatalogReport, log: (line: string) => void) {
  log(JSON.stringify(report.summary, null, 2));
}

// ─── api: auditoria somente leitura pela API de integração ───────────────────────────────────

interface ApiProduct {
  id: string;
  name: string;
  sku?: string | null;
  description?: string | null;
  spectrum?: ReportProduct['spectrum'];
  phytocannabinoids?: Array<{ id: string; name: string; fullName?: string | null }>;
}

/** Catálogo padrão (mesmos IDs e nomes do seed da migration de fitocanabinoides). */
export const DEFAULT_PHYTOCANNABINOIDS: PhytocannabinoidRef[] = [
  ['CBD', 'Canabidiol'], ['THC', 'Tetrahidrocanabinol'], ['CBG', 'Canabigerol'], ['CBN', 'Canabinol'],
  ['CBC', 'Canabicromeno'], ['THCV', 'Tetrahidrocanabivarina'], ['CBDV', 'Canabidivarina'],
  ['CBDA', 'Ácido canabidiólico'], ['THCA', 'Ácido tetrahidrocanabinólico'],
  ['CBGA', 'Ácido canabigerólico'], ['CBCA', 'Ácido canabicromênico'],
].map(([name, fullName], index) => ({
  id: `00000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`,
  name, normalizedName: name.toLowerCase(), fullName,
}));

const CATALOG_PATH = '/integrations/v1/catalog/products';
const KEY_HEADER = 'X-Canfy-Integration-Key';
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * Único destino que a auditoria consulta: `<base>/integrations/v1/catalog/products`.
 * A base precisa ser HTTPS (HTTP só para localhost, em testes), sem usuário/senha, sem query e sem
 * fragmento — nada que o operador digite muda o caminho consultado nem leva a chave a outro lugar.
 */
export function resolveCatalogEndpoint(baseUrl: string): URL {
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    throw new Error('--url inválida: informe a base da API, por exemplo https://host/api.');
  }
  const local = LOCAL_HOSTS.has(url.hostname);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) {
    throw new Error('--url precisa ser HTTPS (HTTP é aceito apenas para localhost).');
  }
  if (url.username || url.password) throw new Error('--url não pode conter usuário ou senha.');
  if (url.search || url.hash) throw new Error('--url não pode conter parâmetros nem fragmento.');
  const base = url.pathname.replace(/\/+$/, '').replace(/\/integrations\/v1(\/catalog(\/products)?)?$/, '');
  return new URL(`${url.origin}${base}${CATALOG_PATH}`);
}

export interface CatalogWalk {
  products: ApiProduct[];
  pagination: {
    /** Total informado pela API (igual em todas as páginas de todas as passagens). */
    reportedTotal: number;
    uniqueProducts: number;
    /** Passagens completas pelo catálogo (a segunda em ordem inversa, se a primeira ficou incompleta). */
    walks: number;
    pagesRequested: number;
    /** Produtos devolvidos em mais de uma página da mesma passagem (ordenação instável na API). */
    duplicatedAcrossPages: number;
    /** Produtos que faltaram na primeira passagem e só apareceram na inversa. */
    recoveredByReverseWalk: number;
    consistent: boolean;
  };
}

const PAGE_SIZE = 200;
const MAX_PAGES = 500;
const REQUEST_TIMEOUT_MS = 30_000;

/**
 * Lê o catálogo inteiro pela API de integração (somente GET).
 *
 * - `apiKey` nulo: nenhum cabeçalho de chave é enviado — a credencial é injetada fora do processo
 *   (proxy de saída do ambiente). A chave nunca é impressa, gravada em relatório nem posta em mensagens de erro.
 * - Redirecionamentos não são seguidos: a chave só vai ao destino validado em `resolveCatalogEndpoint`.
 * - Confere a paginação: o total informado tem de ser o mesmo em todas as páginas e igual à quantidade
 *   de produtos únicos recebidos. Se uma passagem vier com repetidos/faltantes (ordenação sem desempate
 *   na API), percorre de novo em ordem inversa e une os resultados; se ainda assim não fechar, falha.
 */
export async function fetchApiCatalog(
  baseUrl: string,
  apiKey: string | null,
  fetchImpl: typeof fetch = fetch,
): Promise<CatalogWalk> {
  const endpoint = resolveCatalogEndpoint(baseUrl);
  const unique = new Map<string, ApiProduct>();
  let reportedTotal: number | null = null;
  let pagesRequested = 0;
  let duplicatedAcrossPages = 0;
  let firstWalkUnique = 0;
  let walks = 0;

  for (const direction of ['asc', 'desc'] as const) {
    walks++;
    const seenInWalk = new Set<string>();
    for (let page = 1; page <= MAX_PAGES; page++) {
      const url = new URL(endpoint);
      url.search = new URLSearchParams({
        page: String(page), limit: String(PAGE_SIZE), sortBy: 'name', sortDirection: direction,
      }).toString();
      const response = await fetchImpl(url, {
        method: 'GET',
        redirect: 'manual',
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        headers: { Accept: 'application/json', ...(apiKey ? { [KEY_HEADER]: apiKey } : {}) },
      });
      pagesRequested++;
      if (response.status >= 300 && response.status < 400) {
        throw new Error(`Catálogo respondeu com redirecionamento (HTTP ${response.status}) na página ${page}; redirecionamentos não são seguidos.`);
      }
      if (!response.ok) throw new Error(`Catálogo respondeu HTTP ${response.status} na página ${page}.`);
      const body = (await response.json()) as {
        data?: ApiProduct[]; pagination?: { total?: number; totalPages?: number };
      };
      const total = body.pagination?.total;
      const totalPages = body.pagination?.totalPages;
      if (!Array.isArray(body.data) || !Number.isInteger(total) || !Number.isInteger(totalPages)) {
        throw new Error(`Resposta inesperada do catálogo na página ${page} (sem data/pagination).`);
      }
      if (reportedTotal !== null && total !== reportedTotal) {
        throw new Error(`O total do catálogo mudou durante a leitura (${reportedTotal} → ${total}); repita a auditoria.`);
      }
      reportedTotal = total as number;
      for (const product of body.data) {
        if (typeof product?.id !== 'string' || typeof product?.name !== 'string') {
          throw new Error(`Produto sem id ou nome na página ${page}.`);
        }
        if (seenInWalk.has(product.id)) duplicatedAcrossPages++;
        seenInWalk.add(product.id);
        if (!unique.has(product.id)) unique.set(product.id, product);
      }
      if (page >= (totalPages as number) || !body.data.length) break;
      if (page === MAX_PAGES) throw new Error(`Catálogo com mais de ${MAX_PAGES} páginas: leitura interrompida.`);
    }
    if (walks === 1) firstWalkUnique = unique.size;
    if (unique.size === reportedTotal) break;
  }

  const pagination = {
    reportedTotal: reportedTotal ?? 0,
    uniqueProducts: unique.size,
    walks,
    pagesRequested,
    duplicatedAcrossPages,
    recoveredByReverseWalk: unique.size - firstWalkUnique,
    consistent: unique.size === reportedTotal,
  };
  if (!pagination.consistent) {
    throw new Error(`Paginação inconsistente: a API informa ${pagination.reportedTotal} produtos e foram recebidos ` +
      `${pagination.uniqueProducts} únicos em ${walks} passagens (${duplicatedAcrossPages} repetições entre páginas).`);
  }
  const products = [...unique.values()].sort((a, b) => a.name.localeCompare(b.name, 'pt-BR') || a.id.localeCompare(b.id));
  return { products, pagination };
}

export function reportFromApiProducts(products: ApiProduct[]): CatalogReport {
  // Vocabulário: o padrão global mais qualquer fitocanabinoide que a API devolva associado a produtos.
  const catalog = new Map(DEFAULT_PHYTOCANNABINOIDS.map((entry) => [entry.id, entry]));
  for (const product of products) {
    for (const item of product.phytocannabinoids ?? []) {
      if (!catalog.has(item.id)) {
        catalog.set(item.id, {
          id: item.id, name: item.name, normalizedName: item.name.toLowerCase(), fullName: item.fullName ?? null,
        });
      }
    }
  }
  return buildCatalogReport(
    products.map((product) => ({
      id: product.id, name: product.name, sku: product.sku, description: product.description,
      spectrum: product.spectrum ?? null,
      phytocannabinoids: (product.phytocannabinoids ?? []).map((item) => ({ id: item.id })),
    })),
    [...catalog.values()],
  );
}

// ─── db: preenchimento controlado ────────────────────────────────────────────────────────────

export interface DbRunResult {
  /** Identificador da execução gravada (nulo na simulação). Use-o em `revert-run`. */
  runId: string | null;
  /** Estado do catálogo ANTES desta execução e o que ela propõe. */
  report: CatalogReport;
  applied: {
    spectrumUpdated: number; linksCreated: number; linksRemoved: number; productsTouched: number;
    /** Produtos excluídos por outra operação entre a leitura do lote e a gravação. */
    productsGone: number;
  };
}

const CLASSIFICATION_SELECT = {
  id: true, name: true, sku: true, description: true, spectrum: true, spectrumSource: true, updatedAt: true,
  phytocannabinoids: { select: { phytocannabinoidId: true, source: true } },
  phytocannabinoidSuppressions: { select: { phytocannabinoidId: true } },
} as const;

/**
 * Classifica um produto dentro de uma transação que começa bloqueando a sua linha: o nome, a descrição,
 * a origem do espectro, as associações e as supressões usados para decidir são relidos depois do
 * bloqueio. Uma edição feita pelo painel entre a leitura do lote e este ponto é, portanto, respeitada.
 * Cada alteração gravada entra no diário da execução, na mesma transação.
 */
async function applyToProduct(
  prisma: PrismaClient,
  runId: string,
  productId: string,
  catalog: PhytocannabinoidRef[],
  applied: DbRunResult['applied'],
) {
  await prisma.$transaction(async (tx) => {
    if (!(await lockProductRow(tx, productId))) {
      applied.productsGone++;
      return;
    }
    const row = await tx.product.findUniqueOrThrow({ where: { id: productId }, select: CLASSIFICATION_SELECT });
    const spectrum = classifySpectrum(row).spectrum;
    const plan = planPhytocannabinoidLinks({
      current: row.phytocannabinoids,
      suppressedIds: row.phytocannabinoidSuppressions.map((item) => item.phytocannabinoidId),
      detectedIds: detectedPresentIds(detectPhytocannabinoids(row, catalog)),
    });
    const spectrumChanges = row.spectrumSource === ProductClassificationSource.AUTO && row.spectrum !== spectrum;
    if (!spectrumChanges && !plan.create.length && !plan.remove.length) return;

    const journal: Prisma.ProductClassificationChangeCreateManyInput[] = [];
    const entry = { runId, productId, productUpdatedAt: row.updatedAt };
    if (spectrumChanges) {
      // SQL direto preserva `updated_at`: o cadastro comercial não mudou.
      await tx.$executeRaw`UPDATE "products" SET "spectrum" = ${spectrum}::"ProductSpectrum" WHERE "id" = ${productId}`;
      journal.push({ ...entry, kind: 'SPECTRUM', previousSpectrum: row.spectrum, newSpectrum: spectrum });
      applied.spectrumUpdated++;
    }
    if (plan.remove.length) {
      await tx.productPhytocannabinoid.deleteMany({
        where: { productId, phytocannabinoidId: { in: plan.remove }, source: ProductClassificationSource.AUTO },
      });
      for (const phytocannabinoidId of plan.remove) journal.push({ ...entry, kind: 'LINK_REMOVED', phytocannabinoidId });
      applied.linksRemoved += plan.remove.length;
    }
    if (plan.create.length) {
      await tx.productPhytocannabinoid.createMany({
        data: plan.create.map((link) => ({
          productId, phytocannabinoidId: link.phytocannabinoidId, source: ProductClassificationSource.AUTO,
        })),
      });
      for (const link of plan.create) {
        journal.push({ ...entry, kind: 'LINK_ADDED', phytocannabinoidId: link.phytocannabinoidId });
      }
      applied.linksCreated += plan.create.length;
    }
    await tx.productClassificationChange.createMany({ data: journal });
    applied.productsTouched++;
  });
}

export async function runDb(
  prisma: PrismaClient,
  options: { apply: boolean; batch?: number },
): Promise<DbRunResult> {
  const batch = Math.min(Math.max(options.batch ?? 100, 1), 500);
  const catalog = await prisma.phytocannabinoid.findMany({
    select: { id: true, name: true, normalizedName: true, fullName: true },
    orderBy: { name: 'asc' },
  });
  const all: ReportProduct[] = [];
  const applied = { spectrumUpdated: 0, linksCreated: 0, linksRemoved: 0, productsTouched: 0, productsGone: 0 };
  let runId: string | null = null;

  let cursor: string | undefined;
  for (;;) {
    const rows = await prisma.product.findMany({
      take: batch,
      ...(cursor ? { skip: 1, cursor: { id: cursor } } : {}),
      orderBy: { id: 'asc' },
      select: CLASSIFICATION_SELECT,
    });
    if (!rows.length) break;
    cursor = rows[rows.length - 1].id;

    for (const row of rows) {
      all.push({
        id: row.id, name: row.name, sku: row.sku, description: row.description,
        spectrum: row.spectrum, spectrumSource: row.spectrumSource,
        phytocannabinoids: row.phytocannabinoids.map((link) => ({ id: link.phytocannabinoidId, source: link.source })),
        suppressedPhytocannabinoidIds: row.phytocannabinoidSuppressions.map((item) => item.phytocannabinoidId),
      });
      if (!options.apply) continue;

      // Esta leitura serve só para o relatório e para não abrir transação em quem já está em dia.
      // A decisão do que gravar é refeita em applyToProduct, com a linha bloqueada.
      const plan = planPhytocannabinoidLinks({
        current: row.phytocannabinoids,
        suppressedIds: row.phytocannabinoidSuppressions.map((item) => item.phytocannabinoidId),
        detectedIds: detectedPresentIds(detectPhytocannabinoids(row, catalog)),
      });
      const spectrumChanges =
        row.spectrumSource === ProductClassificationSource.AUTO && row.spectrum !== classifySpectrum(row).spectrum;
      if (!spectrumChanges && !plan.create.length && !plan.remove.length) continue;

      runId ??= (await prisma.productClassificationRun.create({ data: {}, select: { id: true } })).id;
      await applyToProduct(prisma, runId, row.id, catalog, applied);
    }
    if (rows.length < batch) break;
  }
  if (runId) await prisma.productClassificationRun.update({ where: { id: runId }, data: { finishedAt: new Date() } });
  return { runId, report: buildCatalogReport(all, catalog), applied };
}

// ─── runs / revert-run: reversão de UMA execução ─────────────────────────────────────────────

export async function listRuns(prisma: PrismaClient) {
  const runs = await prisma.productClassificationRun.findMany({
    orderBy: { startedAt: 'desc' },
    select: { id: true, startedAt: true, finishedAt: true, revertedAt: true },
  });
  const counts = await prisma.productClassificationChange.groupBy({
    by: ['runId', 'kind'], _count: { _all: true },
  });
  const pending = await prisma.productClassificationChange.groupBy({
    by: ['runId'], where: { revertedAt: null }, _count: { _all: true },
  });
  return runs.map((run) => ({
    ...run,
    changes: Object.fromEntries(counts.filter((row) => row.runId === run.id).map((row) => [row.kind, row._count._all])),
    notReverted: pending.find((row) => row.runId === run.id)?._count._all ?? 0,
  }));
}

export interface RevertRunResult {
  runId: string;
  applied: boolean;
  /** Alterações da execução que podem ser (ou foram) desfeitas. */
  reverted: { spectrum: number; linksAdded: number; linksRemoved: number; products: number };
  /** Alterações preservadas, por motivo. Nenhuma delas é modificada. */
  kept: {
    /** O produto foi salvo pelo painel depois da execução: a classificação atual é desse salvamento. */
    productSavedAfterRun: number;
    /** O valor atual já não é o que a execução gravou (correção manual, outra execução, supressão). */
    stateChangedAfterRun: number;
    alreadyReverted: number;
  };
  keptProducts: Array<{ productId: string; name: string; reason: 'PRODUCT_SAVED_AFTER_RUN' | 'STATE_CHANGED_AFTER_RUN' }>;
}

/**
 * Desfaz somente o que UMA execução do preenchimento gravou, e somente onde isso ainda é o estado
 * vigente. Por produto, em transação com a linha bloqueada:
 *   - se o produto foi salvo depois da execução (`updated_at` diferente do registrado), nada é
 *     desfeito: aquele salvamento reclassificou o produto e é uma operação legítima posterior;
 *   - o espectro só volta ao valor anterior se ainda for o gravado pela execução e de origem AUTO;
 *   - uma associação criada só é removida se ainda existir como AUTO (as promovidas a MANUAL ficam);
 *   - uma associação removida só é recriada (AUTO) se não existir e não estiver suprimida.
 * Sem `apply` apenas relata. Reexecutar não tem efeito (cada alteração é desfeita uma única vez).
 */
export async function runRevertRun(
  prisma: PrismaClient,
  options: { runId: string; apply: boolean },
): Promise<RevertRunResult> {
  const run = await prisma.productClassificationRun.findUnique({ where: { id: options.runId }, select: { id: true } });
  if (!run) throw new Error(`Execução ${options.runId} não encontrada. Use o comando runs para listar.`);
  const result: RevertRunResult = {
    runId: run.id, applied: options.apply,
    reverted: { spectrum: 0, linksAdded: 0, linksRemoved: 0, products: 0 },
    kept: { productSavedAfterRun: 0, stateChangedAfterRun: 0, alreadyReverted: 0 },
    keptProducts: [],
  };
  result.kept.alreadyReverted = await prisma.productClassificationChange.count({
    where: { runId: run.id, revertedAt: { not: null } },
  });
  const products = await prisma.productClassificationChange.findMany({
    where: { runId: run.id, revertedAt: null }, distinct: ['productId'], select: { productId: true }, orderBy: { productId: 'asc' },
  });

  for (const { productId } of products) {
    // A simulação lê dentro de uma transação que nada grava; a aplicação bloqueia a linha do produto.
    await prisma.$transaction(async (tx) => {
      if (options.apply && !(await lockProductRow(tx, productId))) return;
      const product = await tx.product.findUnique({ where: { id: productId }, select: CLASSIFICATION_SELECT });
      if (!product) return;
      const changes = await tx.productClassificationChange.findMany({
        where: { runId: run.id, productId, revertedAt: null }, orderBy: { id: 'asc' },
      });
      if (!changes.length) return;
      const keep = (reason: RevertRunResult['keptProducts'][number]['reason'], count: number) => {
        if (reason === 'PRODUCT_SAVED_AFTER_RUN') result.kept.productSavedAfterRun += count;
        else result.kept.stateChangedAfterRun += count;
        if (!result.keptProducts.some((item) => item.productId === productId)) {
          result.keptProducts.push({ productId, name: product.name, reason });
        }
      };
      if (changes.some((change) => change.productUpdatedAt.getTime() !== product.updatedAt.getTime())) {
        keep('PRODUCT_SAVED_AFTER_RUN', changes.length);
        return;
      }

      const links = new Map(product.phytocannabinoids.map((link) => [link.phytocannabinoidId, link.source]));
      const suppressed = new Set(product.phytocannabinoidSuppressions.map((item) => item.phytocannabinoidId));
      const undone: number[] = [];
      for (const change of changes) {
        if (change.kind === 'SPECTRUM') {
          if (product.spectrumSource !== ProductClassificationSource.AUTO || product.spectrum !== change.newSpectrum) {
            keep('STATE_CHANGED_AFTER_RUN', 1);
            continue;
          }
          if (options.apply) {
            await tx.$executeRaw`
              UPDATE "products" SET "spectrum" = ${change.previousSpectrum}::"ProductSpectrum" WHERE "id" = ${productId}`;
          }
          result.reverted.spectrum++;
        } else if (change.kind === 'LINK_ADDED') {
          if (links.get(change.phytocannabinoidId!) !== ProductClassificationSource.AUTO) {
            keep('STATE_CHANGED_AFTER_RUN', 1);
            continue;
          }
          if (options.apply) {
            await tx.productPhytocannabinoid.deleteMany({
              where: { productId, phytocannabinoidId: change.phytocannabinoidId!, source: ProductClassificationSource.AUTO },
            });
          }
          result.reverted.linksAdded++;
        } else {
          if (links.has(change.phytocannabinoidId!) || suppressed.has(change.phytocannabinoidId!)) {
            keep('STATE_CHANGED_AFTER_RUN', 1);
            continue;
          }
          if (options.apply) {
            await tx.productPhytocannabinoid.create({
              data: { productId, phytocannabinoidId: change.phytocannabinoidId!, source: ProductClassificationSource.AUTO },
            });
          }
          result.reverted.linksRemoved++;
        }
        undone.push(change.id);
      }
      if (undone.length) result.reverted.products++;
      if (options.apply && undone.length) {
        await tx.productClassificationChange.updateMany({ where: { id: { in: undone } }, data: { revertedAt: new Date() } });
      }
    });
  }
  if (options.apply) {
    await prisma.productClassificationRun.update({ where: { id: run.id }, data: { revertedAt: new Date() } });
  }
  return result;
}

/**
 * Endereço do banco para os comandos `db`, `runs` e `revert-run`: a variável DATABASE_URL já exportada
 * tem precedência (como no `prisma migrate deploy`); sem ela, lê SOMENTE essa chave do `.env` do
 * diretório atual (backend/.env no servidor). As demais variáveis do arquivo não são carregadas neste
 * processo, e o endereço nunca é exibido.
 */
export function resolveDatabaseUrl(
  env: NodeJS.ProcessEnv = process.env,
  envFile: string = resolvePath(process.cwd(), '.env'),
): string | null {
  if (env.DATABASE_URL) return env.DATABASE_URL;
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const parsed = require('dotenv').parse(readFileSync(envFile)) as Record<string, string>;
    return parsed.DATABASE_URL || null;
  } catch {
    return null;
  }
}

export async function main(argv: string[], log: (line: string) => void = console.log): Promise<number> {
  const { command, flags } = parseArgs(argv);
  const reportPath = typeof flags.get('report') === 'string' ? (flags.get('report') as string) : null;
  const apply = flags.get('apply') === true;

  if (command === 'api') {
    const url = flags.get('url');
    // --injected-key: o processo não recebe a chave; o proxy de saída do ambiente acrescenta o cabeçalho.
    const injected = flags.get('injected-key') === true;
    const key = injected ? null : process.env.CANFY_CATALOG_AUDIT_KEY || null;
    if (typeof url !== 'string' || (!injected && !key)) {
      log('Informe --url e a chave de leitura (escopo catalog:read): variável CANFY_CATALOG_AUDIT_KEY, ' +
        'ou --injected-key quando o cabeçalho é injetado pelo ambiente.');
      return 2;
    }
    const walk = await fetchApiCatalog(url, key);
    const report = reportFromApiProducts(walk.products);
    log(JSON.stringify({ pagination: walk.pagination }, null, 2));
    printSummary(report, log);
    if (reportPath) writeFileSync(reportPath, JSON.stringify({ pagination: walk.pagination, ...report }, null, 2));
    log('Auditoria somente leitura: nada foi gravado.');
    return 0;
  }

  if (command === 'db' || command === 'runs' || command === 'revert-run') {
    const runId = flags.get('run');
    if (command === 'revert-run' && typeof runId !== 'string') {
      log('Informe --run <id da execução> (o comando runs lista as execuções).');
      return 2;
    }
    const databaseUrl = resolveDatabaseUrl();
    if (!databaseUrl) {
      log('DATABASE_URL não encontrada: exporte a variável ou execute a partir de backend/ (lê backend/.env).');
      return 2;
    }
    const prisma = new PrismaClient({ datasources: { db: { url: databaseUrl } } });
    try {
      if (command === 'runs') {
        log(JSON.stringify(await listRuns(prisma), null, 2));
        return 0;
      }
      if (command === 'revert-run') {
        const result = await runRevertRun(prisma, { runId: runId as string, apply });
        log(JSON.stringify(result, null, 2));
        if (reportPath) writeFileSync(reportPath, JSON.stringify(result, null, 2));
        log(apply ? 'Reversão aplicada.' : 'Dry-run: nada foi gravado. Use --apply para gravar.');
        return 0;
      }
      const batch = Number(flags.get('batch'));
      const result = await runDb(prisma, { apply, batch: Number.isInteger(batch) ? batch : undefined });
      printSummary(result.report, log);
      if (reportPath) writeFileSync(reportPath, JSON.stringify(result, null, 2));
      log(apply
        ? `Aplicado: ${JSON.stringify(result.applied)}\nExecução: ${result.runId ?? 'nenhuma alteração, nada gravado'}`
        : 'Dry-run: nada foi gravado. Use --apply para gravar.');
      return 0;
    } finally {
      await prisma.$disconnect();
    }
  }

  log(HELP);
  return command === 'help' ? 0 : 2;
}

if (require.main === module) {
  main(process.argv.slice(2)).then(
    (code) => { process.exitCode = code; },
    (error) => { console.error(error instanceof Error ? error.message : error); process.exitCode = 1; },
  );
}
