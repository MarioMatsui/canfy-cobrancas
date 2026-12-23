import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DEFAULT_PHYTOCANNABINOIDS, fetchApiCatalog, main, parseArgs, reportFromApiProducts, resolveCatalogEndpoint,
  resolveDatabaseUrl,
} from '../classify-products';

const CBD = DEFAULT_PHYTOCANNABINOIDS[0];
const THC = DEFAULT_PHYTOCANNABINOIDS[1];

type Row = Record<string, unknown> & { id: string; name: string };

/** API falsa: `pages(direction)` devolve as páginas de uma passagem; `total` é o que a API informa. */
function fakeCatalog(pages: Row[][] | ((direction: string) => Row[][]), total?: number) {
  const calls: Array<{ url: string; headers: Record<string, string>; redirect?: string; method?: string }> = [];
  const fetchImpl = (async (url: URL | string, init: { headers: Record<string, string>; redirect?: string; method?: string }) => {
    calls.push({ url: String(url), headers: init.headers, redirect: init.redirect, method: init.method });
    const query = new URL(String(url)).searchParams;
    const list = typeof pages === 'function' ? pages(query.get('sortDirection') ?? 'asc') : pages;
    return {
      ok: true, status: 200,
      json: async () => ({
        data: list[Number(query.get('page')) - 1] ?? [],
        pagination: { total: total ?? new Set(list.flat().map((row) => row.id)).size, totalPages: list.length },
      }),
    };
  }) as unknown as typeof fetch;
  return { fetchImpl, calls };
}
const row = (id: string): Row => ({ id, name: id.toUpperCase() });

describe('classify-products — argumentos', () => {
  it('lê comando, flags com valor e flags booleanas', () => {
    const { command, flags } = parseArgs(['db', '--apply', '--batch', '50', '--report=saida.json']);
    expect(command).toBe('db');
    expect(flags.get('apply')).toBe(true);
    expect(flags.get('batch')).toBe('50');
    expect(flags.get('report')).toBe('saida.json');
  });

  it('sem --apply a execução é simulação', () => {
    expect(parseArgs(['db']).flags.get('apply')).toBeUndefined();
    expect(parseArgs([]).command).toBe('help');
  });

  it('comando desconhecido e auditoria sem chave não executam nada', async () => {
    const lines: string[] = [];
    expect(await main(['qualquer'], (line) => lines.push(line))).toBe(2);
    const previous = process.env.CANFY_CATALOG_AUDIT_KEY;
    delete process.env.CANFY_CATALOG_AUDIT_KEY;
    try {
      expect(await main(['api', '--url', 'https://example.test/api'], (line) => lines.push(line))).toBe(2);
    } finally {
      if (previous !== undefined) process.env.CANFY_CATALOG_AUDIT_KEY = previous;
    }
    expect(lines.join('\n')).toContain('CANFY_CATALOG_AUDIT_KEY');
  });

  it('endereço do banco: variável exportada tem precedência; do .env só DATABASE_URL é lida', () => {
    const dir = mkdtempSync(join(tmpdir(), 'classify-env-'));
    const file = join(dir, '.env');
    writeFileSync(file, 'ASAAS_API_KEY=nao-deve-ser-carregada\nDATABASE_URL="postgresql://u:p@db.test:5432/app?schema=public"\n');
    try {
      const before = process.env.ASAAS_API_KEY;
      expect(resolveDatabaseUrl({}, file)).toBe('postgresql://u:p@db.test:5432/app?schema=public');
      expect(process.env.ASAAS_API_KEY).toBe(before);
      expect(resolveDatabaseUrl({ DATABASE_URL: 'postgresql://exportada/db' }, file)).toBe('postgresql://exportada/db');
      expect(resolveDatabaseUrl({}, join(dir, 'inexistente'))).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a reversão exige o identificador da execução; o antigo revert-auto (apagava tudo) não existe mais', async () => {
    const lines: string[] = [];
    expect(await main(['revert-run', '--apply'], (line) => lines.push(line))).toBe(2);
    expect(lines.join('\n')).toContain('--run');
    lines.length = 0;
    expect(await main(['revert-auto', '--apply'], (line) => lines.push(line))).toBe(2);
    expect(lines.join('\n')).toContain('revert-run --run');
    expect(lines.join('\n')).not.toContain('revert-auto');
  });
});

describe('classify-products api — auditoria somente leitura', () => {
  it('percorre todas as páginas, com a chave só no cabeçalho, e confere o total informado', async () => {
    const { fetchImpl, calls } = fakeCatalog([[row('a'), row('b')], [row('c'), row('d')], [row('e')]]);
    const walk = await fetchApiCatalog('https://example.test/api/', 'chave-de-teste', fetchImpl);
    expect(walk.products.map((product) => product.id)).toEqual(['a', 'b', 'c', 'd', 'e']);
    expect(walk.pagination).toEqual({
      reportedTotal: 5, uniqueProducts: 5, walks: 1, pagesRequested: 3,
      duplicatedAcrossPages: 0, recoveredByReverseWalk: 0, consistent: true,
    });
    expect(calls.map((call) => call.url)).toEqual([1, 2, 3].map((page) =>
      `https://example.test/api/integrations/v1/catalog/products?page=${page}&limit=200&sortBy=name&sortDirection=asc`));
    expect(calls.every((call) => call.headers['X-Canfy-Integration-Key'] === 'chave-de-teste')).toBe(true);
    expect(calls.every((call) => call.method === 'GET' && call.redirect === 'manual')).toBe(true);
    expect(calls.every((call) => !call.url.includes('chave-de-teste'))).toBe(true);
  });

  it('com a chave injetada pelo ambiente, o processo não envia cabeçalho de chave', async () => {
    const { fetchImpl, calls } = fakeCatalog([[row('a')]]);
    await fetchApiCatalog('https://example.test/api', null, fetchImpl);
    expect(Object.keys(calls[0].headers)).toEqual(['Accept']);
  });

  it('aceita a base já com o prefixo da integração: o caminho consultado é sempre o do catálogo', async () => {
    for (const base of ['https://example.test/api/integrations/v1', 'https://example.test/api/integrations/v1/catalog/products/']) {
      const { fetchImpl, calls } = fakeCatalog([[row('a')]]);
      await fetchApiCatalog(base, 'k', fetchImpl);
      expect(new URL(calls[0].url).pathname).toBe('/api/integrations/v1/catalog/products');
    }
    expect(String(resolveCatalogEndpoint('http://localhost:3001/api'))).toBe('http://localhost:3001/api/integrations/v1/catalog/products');
  });

  it('recusa destinos inseguros antes de qualquer requisição', async () => {
    const { fetchImpl, calls } = fakeCatalog([[row('a')]]);
    for (const [base, message] of [
      ['http://example.test/api', 'HTTPS'],
      ['ftp://example.test/api', 'HTTPS'],
      ['https://usuario:senha@example.test/api', 'usuário ou senha'],
      ['https://example.test/api?next=https://outro.test', 'parâmetros'],
      ['https://example.test/api#x', 'parâmetros'],
      ['example.test/api', 'inválida'],
    ]) {
      await expect(fetchApiCatalog(base, 'chave-secreta', fetchImpl)).rejects.toThrow(message);
    }
    expect(calls).toHaveLength(0);
  });

  it('não segue redirecionamentos e não revela a chave nas mensagens de erro', async () => {
    const calls: string[] = [];
    const redirecting = (async (url: URL) => {
      calls.push(String(url));
      return { ok: false, status: 302, headers: new Headers({ location: 'https://outro.test/roubo' }), json: async () => ({}) };
    }) as unknown as typeof fetch;
    const error = await fetchApiCatalog('https://example.test/api', 'chave-secreta', redirecting).catch((e: Error) => e);
    expect((error as Error).message).toContain('redirecionamento (HTTP 302)');
    expect((error as Error).message).not.toContain('chave-secreta');
    expect((error as Error).message).not.toContain('outro.test');
    expect(calls).toHaveLength(1);

    const denied = (async () => ({ ok: false, status: 401, json: async () => ({}) })) as unknown as typeof fetch;
    const refused = await fetchApiCatalog('https://example.test/api', 'chave-secreta', denied).catch((e: Error) => e);
    expect((refused as Error).message).toBe('Catálogo respondeu HTTP 401 na página 1.');
  });

  it('página repetida/faltante por ordenação instável: refaz em ordem inversa e só aceita se fechar com o total', async () => {
    // Na ida, "b" aparece nas duas páginas e "c" some; na volta "c" aparece.
    const { fetchImpl, calls } = fakeCatalog(
      (direction) => (direction === 'asc' ? [[row('a'), row('b')], [row('b'), row('d')]] : [[row('d'), row('c')], [row('b'), row('a')]]),
      4,
    );
    const walk = await fetchApiCatalog('https://example.test/api', 'k', fetchImpl);
    expect(walk.products.map((product) => product.id)).toEqual(['a', 'b', 'c', 'd']);
    expect(walk.pagination).toMatchObject({
      reportedTotal: 4, uniqueProducts: 4, walks: 2, pagesRequested: 4,
      duplicatedAcrossPages: 1, recoveredByReverseWalk: 1, consistent: true,
    });
    expect(calls.map((call) => new URL(call.url).searchParams.get('sortDirection'))).toEqual(['asc', 'asc', 'desc', 'desc']);
  });

  it('falha quando os produtos únicos não correspondem ao total informado, ou quando o total muda no meio', async () => {
    const missing = fakeCatalog([[row('a'), row('b')], [row('b')]], 3);
    await expect(fetchApiCatalog('https://example.test/api', 'k', missing.fetchImpl))
      .rejects.toThrow('Paginação inconsistente: a API informa 3 produtos e foram recebidos 2 únicos em 2 passagens');

    let request = 0;
    const moving = (async () => ({
      ok: true, status: 200,
      json: async () => ({ data: [row(`p${++request}`)], pagination: { total: request === 1 ? 2 : 3, totalPages: 2 } }),
    })) as unknown as typeof fetch;
    await expect(fetchApiCatalog('https://example.test/api', 'k', moving)).rejects.toThrow('O total do catálogo mudou durante a leitura (2 → 3)');

    const broken = (async () => ({ ok: true, status: 200, json: async () => ({ items: [] }) })) as unknown as typeof fetch;
    await expect(fetchApiCatalog('https://example.test/api', 'k', broken)).rejects.toThrow('Resposta inesperada');
  });

  it('o relatório responde às perguntas da auditoria com os dados reais de cada produto', () => {
    const report = reportFromApiProducts([
      { id: '1', name: 'Alma Lab Broad Spectrum Sleep Oil 750mg CBN + 750mg CBD/30ml',
        description: 'Espectro: Broad Spectrum', phytocannabinoids: [] },
      { id: '2', name: 'Canna River Broad Spectrum Calm Tincture – 7500mg/60ml', phytocannabinoids: [] },
      { id: '3', name: 'CBD Isolate Oil 1000mg', phytocannabinoids: [{ id: CBD.id, name: 'CBD' }] },
      { id: '4', name: 'Óleo 3000mg', description: null, phytocannabinoids: [] },
      { id: '5', name: 'Full Spectrum Oil', description: 'Espectro: Isolado', phytocannabinoids: [] },
      { id: '6', name: 'CBD Oil THC Free', phytocannabinoids: [{ id: CBD.id, name: 'CBD' }, { id: THC.id, name: 'THC' }] },
    ]);
    expect(report.summary.products).toBe(6);
    expect(report.summary.coverage).toEqual({
      phytocannabinoids: { before: 2, after: 3, beforePercent: 33.3, afterPercent: 50 },
      spectrum: { before: 0, after: 3, beforePercent: 0, afterPercent: 50 },
    });
    expect(report.summary.phytocannabinoids).toMatchObject({
      productsWithStructured: 2, productsWithoutStructured: 4,
      productsThatWouldGainLinks: 1, productsWithoutStructuredThatWouldGainLinks: 1,
      productsStillWithoutAny: 3, linksToAdd: 2, linksToRemove: 0, productsWithConflicts: 1,
    });
    expect(report.summary.phytocannabinoids.byCompound.CBD).toEqual({ structured: 2, detected: 3, toAdd: 1 });
    expect(report.summary.phytocannabinoids.byCompound.CBN).toEqual({ structured: 0, detected: 1, toAdd: 1 });
    expect(report.summary.spectrum).toMatchObject({
      classified: { FULL_SPECTRUM: 0, BROAD_SPECTRUM: 2, ISOLATE: 1 }, classifiedTotal: 3,
      conflicts: 1, unknown: 2, wouldChange: 3,
    });
    const conflict = report.products.find((product) => product.id === '5')!;
    expect(conflict.spectrum).toMatchObject({ detected: null, status: 'CONFLICT', wouldChange: false });
    expect(conflict.spectrum.evidence.filter((item) => !item.discarded).map((item) => item.source).sort())
      .toEqual(['DESCRIPTION_FIELD', 'NAME']);
    // A associação existente que o texto nega é apontada, nunca removida.
    expect(report.products.find((product) => product.id === '6')!.phytocannabinoids).toMatchObject({
      wouldRemove: [], conflicts: [{ name: 'THC', reason: 'TEXT_DECLARES_ABSENT_BUT_LINKED' }],
    });
  });

  it('inclui no vocabulário fitocanabinoides cadastrados fora do padrão', () => {
    const custom = { id: '11111111-1111-4111-8111-111111111111', name: 'CBT', fullName: 'Canabitriol' };
    const report = reportFromApiProducts([
      { id: '1', name: 'Oil 100mg CBT', phytocannabinoids: [] },
      { id: '2', name: 'Outro', phytocannabinoids: [custom] },
    ]);
    expect(report.products[0].phytocannabinoids.wouldAdd).toEqual(['CBT']);
  });
});
