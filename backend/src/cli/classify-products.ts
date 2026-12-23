/* eslint-disable no-console */
/**
 * Classificação do catálogo (espectro e fitocanabinoides) — dry-run por padrão.
 *
 *   node scripts/classify-products.cjs api  --url https://host/api [--report arquivo.json]
 *   node scripts/classify-products.cjs db   [--apply] [--batch 100] [--report arquivo.json]
 *   node scripts/classify-products.cjs revert-auto [--apply]
 *
 * Regras:
 * - `api` é auditoria somente leitura: percorre TODAS as páginas de
 *   GET /integrations/v1/catalog/products (escopo catalog:read) e aplica as regras em memória.
 *   A chave vem da variável CANFY_CATALOG_AUDIT_KEY; nada é gravado em lugar nenhum.
 * - `db` lê o banco de DATABASE_URL. Sem --apply nada é gravado. Com --apply grava, em lotes e em
 *   transação por produto, somente: products.spectrum quando a origem é AUTO, e associações de
 *   fitocanabinoides de origem AUTO. Associações MANUAL, supressões e espectros MANUAL nunca mudam.
 *   Reexecutar não altera nada (idempotente). Nome, descrição, preço e demais campos não são tocados
 *   (nem `updated_at`).
 * - `revert-auto` desfaz tudo o que a automação gravou: zera o espectro de origem AUTO e remove as
 *   associações AUTO. Dados manuais permanecem.
 * - O relatório JSON traz, por produto, as evidências usadas, os casos ambíguos e os conflitos.
 * - Não inicia o servidor, filas nem rotinas agendadas.
 */
import { PrismaClient, ProductClassificationSource } from '@prisma/client';
import { writeFileSync } from 'node:fs';
import {
  CatalogReport,
  ReportProduct,
  buildCatalogReport,
} from '../modules/products/classification/classification-report';
import { PhytocannabinoidRef, detectPhytocannabinoids, detectedPresentIds } from '../modules/products/classification/phytocannabinoid-detector';
import { planPhytocannabinoidLinks } from '../modules/products/classification/phytocannabinoid-links';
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
  classify-products api --url <base da API, ex.: https://host/api> [--report arquivo.json]
  classify-products db [--apply] [--batch 100] [--report arquivo.json]
  classify-products revert-auto [--apply]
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

export async function fetchApiCatalog(
  baseUrl: string,
  apiKey: string,
  fetchImpl: typeof fetch = fetch,
): Promise<ApiProduct[]> {
  const root = baseUrl.replace(/\/+$/, '').replace(/\/integrations\/v1$/, '');
  const products: ApiProduct[] = [];
  for (let page = 1; page <= 500; page++) {
    const response = await fetchImpl(`${root}/integrations/v1/catalog/products?page=${page}&limit=200`, {
      headers: { 'X-Canfy-Integration-Key': apiKey, Accept: 'application/json' },
    });
    if (!response.ok) throw new Error(`Catálogo respondeu HTTP ${response.status} na página ${page}.`);
    const body = (await response.json()) as { data: ApiProduct[]; pagination: { totalPages: number } };
    products.push(...body.data);
    if (page >= body.pagination.totalPages || !body.data.length) break;
  }
  const unique = new Map(products.map((product) => [product.id, product]));
  return [...unique.values()];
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
  report: CatalogReport;
  applied: { spectrumUpdated: number; linksCreated: number; linksRemoved: number; productsTouched: number };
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
  const applied = { spectrumUpdated: 0, linksCreated: 0, linksRemoved: 0, productsTouched: 0 };

  let cursor: string | undefined;
  for (;;) {
    const rows = await prisma.product.findMany({
      take: batch,
      ...(cursor ? { skip: 1, cursor: { id: cursor } } : {}),
      orderBy: { id: 'asc' },
      select: {
        id: true, name: true, sku: true, description: true, spectrum: true, spectrumSource: true,
        phytocannabinoids: { select: { phytocannabinoidId: true, source: true } },
        phytocannabinoidSuppressions: { select: { phytocannabinoidId: true } },
      },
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

      const spectrum = classifySpectrum(row).spectrum;
      const plan = planPhytocannabinoidLinks({
        current: row.phytocannabinoids,
        suppressedIds: row.phytocannabinoidSuppressions.map((item) => item.phytocannabinoidId),
        detectedIds: detectedPresentIds(detectPhytocannabinoids(row, catalog)),
      });
      const spectrumChanges = row.spectrumSource === ProductClassificationSource.AUTO && row.spectrum !== spectrum;
      if (!spectrumChanges && !plan.create.length && !plan.remove.length) continue;

      await prisma.$transaction(async (tx) => {
        if (spectrumChanges) {
          // updateMany com guarda: não sobrescreve um espectro que virou MANUAL nesse intervalo,
          // e SQL direto preserva `updated_at` (o cadastro comercial não mudou).
          applied.spectrumUpdated += await tx.$executeRaw`
            UPDATE "products" SET "spectrum" = ${spectrum}::"ProductSpectrum"
            WHERE "id" = ${row.id} AND "spectrum_source" = 'AUTO'`;
        }
        if (plan.remove.length) {
          const removed = await tx.productPhytocannabinoid.deleteMany({
            where: {
              productId: row.id, phytocannabinoidId: { in: plan.remove },
              source: ProductClassificationSource.AUTO,
            },
          });
          applied.linksRemoved += removed.count;
        }
        if (plan.create.length) {
          const created = await tx.productPhytocannabinoid.createMany({
            data: plan.create.map((link) => ({
              productId: row.id, phytocannabinoidId: link.phytocannabinoidId,
              source: ProductClassificationSource.AUTO,
            })),
            skipDuplicates: true,
          });
          applied.linksCreated += created.count;
        }
      });
      applied.productsTouched++;
    }
    if (rows.length < batch) break;
  }
  return { report: buildCatalogReport(all, catalog), applied };
}

export async function runRevertAuto(prisma: PrismaClient, options: { apply: boolean }) {
  const [spectra, links] = await Promise.all([
    prisma.product.count({ where: { spectrumSource: ProductClassificationSource.AUTO, spectrum: { not: null } } }),
    prisma.productPhytocannabinoid.count({ where: { source: ProductClassificationSource.AUTO } }),
  ]);
  if (options.apply) {
    await prisma.$transaction([
      prisma.$executeRaw`UPDATE "products" SET "spectrum" = NULL WHERE "spectrum_source" = 'AUTO' AND "spectrum" IS NOT NULL`,
      prisma.productPhytocannabinoid.deleteMany({ where: { source: ProductClassificationSource.AUTO } }),
    ]);
  }
  return { autoSpectraToClear: spectra, autoLinksToRemove: links, applied: options.apply };
}

export async function main(argv: string[], log: (line: string) => void = console.log): Promise<number> {
  const { command, flags } = parseArgs(argv);
  const reportPath = typeof flags.get('report') === 'string' ? (flags.get('report') as string) : null;
  const apply = flags.get('apply') === true;

  if (command === 'api') {
    const url = flags.get('url');
    const key = process.env.CANFY_CATALOG_AUDIT_KEY;
    if (typeof url !== 'string' || !key) {
      log('Informe --url e a variável CANFY_CATALOG_AUDIT_KEY (chave com escopo catalog:read).');
      return 2;
    }
    const report = reportFromApiProducts(await fetchApiCatalog(url, key));
    printSummary(report, log);
    if (reportPath) writeFileSync(reportPath, JSON.stringify(report, null, 2));
    log('Auditoria somente leitura: nada foi gravado.');
    return 0;
  }

  if (command === 'db' || command === 'revert-auto') {
    const prisma = new PrismaClient();
    try {
      if (command === 'revert-auto') {
        log(JSON.stringify(await runRevertAuto(prisma, { apply }), null, 2));
        log(apply ? 'Classificações automáticas removidas.' : 'Dry-run: nada foi gravado. Use --apply para gravar.');
        return 0;
      }
      const batch = Number(flags.get('batch'));
      const result = await runDb(prisma, { apply, batch: Number.isInteger(batch) ? batch : undefined });
      printSummary(result.report, log);
      if (reportPath) writeFileSync(reportPath, JSON.stringify(result, null, 2));
      log(apply
        ? `Aplicado: ${JSON.stringify(result.applied)}`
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
