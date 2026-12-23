import { DEFAULT_PHYTOCANNABINOIDS, fetchApiCatalog, main, parseArgs, reportFromApiProducts } from '../classify-products';

const CBD = DEFAULT_PHYTOCANNABINOIDS[0];
const THC = DEFAULT_PHYTOCANNABINOIDS[1];

function fakeCatalog(pages: Array<Array<Record<string, unknown>>>) {
  const calls: Array<{ url: string; headers: Record<string, string> }> = [];
  const fetchImpl = (async (url: string, init: { headers: Record<string, string> }) => {
    calls.push({ url, headers: init.headers });
    const page = Number(new URL(url).searchParams.get('page'));
    return {
      ok: true, status: 200,
      json: async () => ({ data: pages[page - 1] ?? [], pagination: { totalPages: pages.length } }),
    };
  }) as unknown as typeof fetch;
  return { fetchImpl, calls };
}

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
});

describe('classify-products api — auditoria somente leitura', () => {
  it('percorre todas as páginas com a chave no cabeçalho e sem repetir produtos', async () => {
    const { fetchImpl, calls } = fakeCatalog([
      [{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }],
      [{ id: 'b', name: 'B' }, { id: 'c', name: 'C' }],
      [{ id: 'd', name: 'D' }],
    ]);
    const products = await fetchApiCatalog('https://example.test/api/', 'chave-de-teste', fetchImpl);
    expect(products.map((product) => product.id)).toEqual(['a', 'b', 'c', 'd']);
    expect(calls.map((call) => call.url)).toEqual([1, 2, 3].map((page) =>
      `https://example.test/api/integrations/v1/catalog/products?page=${page}&limit=200`));
    expect(calls.every((call) => call.headers['X-Canfy-Integration-Key'] === 'chave-de-teste')).toBe(true);
  });

  it('aceita a URL já com o prefixo da integração e falha com o status em caso de erro', async () => {
    const { fetchImpl, calls } = fakeCatalog([[{ id: 'a', name: 'A' }]]);
    await fetchApiCatalog('https://example.test/api/integrations/v1', 'k', fetchImpl);
    expect(calls[0].url).toBe('https://example.test/api/integrations/v1/catalog/products?page=1&limit=200');

    const denied = (async () => ({ ok: false, status: 401, json: async () => ({}) })) as unknown as typeof fetch;
    await expect(fetchApiCatalog('https://example.test/api', 'k', denied)).rejects.toThrow('HTTP 401');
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
