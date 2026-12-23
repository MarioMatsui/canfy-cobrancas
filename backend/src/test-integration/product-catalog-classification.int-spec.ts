import { FulfillmentType, Prisma, ProductClassificationSource, SubaccountType } from '@prisma/client';
import { listRuns, runDb, runRevertRun } from '../cli/classify-products';
import { ExchangeRateService } from '../common/exchange-rate/exchange-rate.service';
import { PrismaService } from '../common/prisma/prisma.service';
import { IntegrationCatalogController } from '../modules/integrations/integration-catalog.controller';
import { ListProductsDto } from '../modules/products/products.dto';
import { ProductsService } from '../modules/products/products.service';
import { createPrisma, createSubaccount, quietLogs, resetDatabase } from './harness';

/**
 * Catálogo contra PostgreSQL real: classificação automática ao criar/editar,
 * filtros de espectro e fitocanabinoides aplicados ANTES da paginação (totais
 * exatos em qualquer página, ordenação e combinação de filtros), facets
 * restritas ao conjunto visível e o procedimento de preenchimento (dry-run,
 * aplicação idempotente, preservação do que é manual e reversão).
 *
 * O oráculo de cada produto é declarado no próprio teste (não é calculado
 * pelas regras), então uma classificação errada também reprova a suíte.
 */
const RATE = new Prisma.Decimal('5.00');
const exchangeRates = {
  tryGetUsdBrlQuote: jest.fn().mockResolvedValue({
    pair: 'USD-BRL', rate: RATE, marketRate: new Prisma.Decimal('4.97'), markup: new Prisma.Decimal('0.03'),
    quotedAt: new Date('2026-12-01T12:00:00Z'), source: 'TEST',
  }),
} as unknown as ExchangeRateService;

const PHYTO = {
  CBD: '00000000-0000-4000-8000-000000000001',
  THC: '00000000-0000-4000-8000-000000000002',
  CBG: '00000000-0000-4000-8000-000000000003',
  CBN: '00000000-0000-4000-8000-000000000004',
  CBC: '00000000-0000-4000-8000-000000000005',
  THCV: '00000000-0000-4000-8000-000000000006',
  CBDV: '00000000-0000-4000-8000-000000000007',
} as const;
type Compound = keyof typeof PHYTO;
type Spectrum = 'FULL_SPECTRUM' | 'BROAD_SPECTRUM' | 'ISOLATE' | null;

interface Expected {
  name: string;
  brand: string;
  type: 'OIL' | 'GUMMY' | 'CAPSULE';
  national: boolean;
  hasCoa: boolean;
  price: number;
  spectrum: Spectrum;
  compounds: Compound[];
  /** Visível para agentes e médicos (ativo e elegível). */
  visible: boolean;
}

const SPECTRA: Array<{ tag: string; expected: Spectrum }> = [
  { tag: 'Full Spectrum', expected: 'FULL_SPECTRUM' },
  { tag: 'Broad Spectrum', expected: 'BROAD_SPECTRUM' },
  { tag: 'Isolate', expected: 'ISOLATE' },
  { tag: '', expected: null },
];
const COMBOS: Compound[][] = [['CBD'], ['CBD', 'CBN'], ['CBD', 'THC'], ['CBG'], [], ['CBD', 'CBG', 'CBN']];
const BRANDS = ['Alma Lab', 'Canna River', 'Verde Vida'];
const TYPES = ['OIL', 'GUMMY', 'CAPSULE'] as const;

let prisma: PrismaService;
let service: ProductsService;
let controller: IntegrationCatalogController;
let national: { id: string };
let international: { id: string };
let expected: Expected[];

const catalogQuery = (query: Partial<ListProductsDto>) => Object.assign(new ListProductsDto(), query);

/** Percorre TODAS as páginas com um limite pequeno e confere o total declarado. */
async function listAll(query: Partial<ListProductsDto>, limit = 7) {
  const names: string[] = [];
  let total = -1;
  for (let page = 1; page <= 50; page++) {
    const result = await service.findAll(catalogQuery({ ...query, page, limit }));
    if (total === -1) total = result.total;
    expect(result.total).toBe(total);
    expect(result.totalPages).toBe(Math.ceil(total / limit));
    names.push(...result.data.map((product) => product.name));
    if (page >= result.totalPages) break;
    expect(result.data).toHaveLength(limit);
  }
  expect(names).toHaveLength(total);
  expect(new Set(names).size).toBe(names.length);
  return { names, total };
}

const namesOf = (rows: Expected[]) => rows.map((row) => row.name).sort();
const hasAll = (row: Expected, compounds: Compound[]) => compounds.every((item) => row.compounds.includes(item));
const hasAny = (row: Expected, compounds: Compound[]) => compounds.some((item) => row.compounds.includes(item));

async function seedCatalog() {
  national = await createSubaccount(prisma, 'aaaaaaaa-0000-4000-8000-000000000001', {
    type: SubaccountType.SUPPLIER, fulfillmentType: FulfillmentType.NATIONAL, name: 'Fornecedor Nacional',
  });
  international = await createSubaccount(prisma, 'aaaaaaaa-0000-4000-8000-000000000002', {
    type: SubaccountType.SUPPLIER, fulfillmentType: FulfillmentType.INTERNATIONAL, name: 'Fornecedor Internacional',
  });
  const closing = await createSubaccount(prisma, 'aaaaaaaa-0000-4000-8000-000000000003', {
    type: SubaccountType.SUPPLIER, fulfillmentType: FulfillmentType.INTERNATIONAL, name: 'Fornecedor Encerrado',
  });

  const rows: Expected[] = [];
  for (let index = 0; index < 60; index++) {
    const spectrum = SPECTRA[index % 4];
    const compounds = COMBOS[index % 6];
    const brand = BRANDS[index % 3];
    const type = TYPES[Math.floor(index / 3) % 3];
    const isNational = index % 5 === 0;
    const hasCoa = index % 2 === 0;
    const price = 20 + index * 3;
    const strengths = compounds.map((compound) => `${100 + index}mg ${compound}`).join(' + ');
    const name = [brand, spectrum.tag, type === 'OIL' ? 'Oil' : type === 'GUMMY' ? 'Gummies' : 'Capsules', strengths, `N${index}`]
      .filter(Boolean).join(' ');
    await service.create({
      name, brand, productType: type as any, defaultPrice: price,
      supplierSubaccountId: isNational ? national.id : international.id,
      sku: `SKU-${String(index).padStart(3, '0')}`,
      coaUrl: hasCoa ? `https://example.test/coa-${index}.pdf` : undefined,
    });
    rows.push({
      name, brand, type, national: isNational, hasCoa, price,
      spectrum: spectrum.expected, compounds, visible: true,
    });
  }

  // Fora do alcance de agentes e médicos: um produto inativo e um de fornecedor inelegível,
  // cada qual com um composto que nenhum produto visível tem.
  const inactive = 'Reserva Full Spectrum Oil 50mg CBDV Inativo';
  await service.create({
    name: inactive, brand: 'Reserva', productType: 'OIL' as any, defaultPrice: 500,
    supplierSubaccountId: international.id, active: false,
  });
  rows.push({ name: inactive, brand: 'Reserva', type: 'OIL', national: false, hasCoa: false, price: 500,
    spectrum: 'FULL_SPECTRUM', compounds: ['CBDV'], visible: false });
  const pending = 'Reserva Isolate Capsules 30mg THCV Pendente';
  await service.create({
    name: pending, brand: 'Reserva', productType: 'CAPSULE' as any, defaultPrice: 600,
    supplierSubaccountId: closing.id,
  });
  await prisma.subaccount.update({ where: { id: closing.id }, data: { active: false } });
  rows.push({ name: pending, brand: 'Reserva', type: 'CAPSULE', national: false, hasCoa: false, price: 600,
    spectrum: 'ISOLATE', compounds: ['THCV'], visible: false });
  return rows;
}

beforeAll(async () => {
  prisma = createPrisma();
  quietLogs();
  await resetDatabase(prisma);
  service = new ProductsService(prisma, exchangeRates);
  controller = new IntegrationCatalogController(service);
  expected = await seedCatalog();
});
afterAll(async () => {
  await resetDatabase(prisma);
  await prisma.$disconnect();
  jest.restoreAllMocks();
});

describe('classificação automática ao cadastrar', () => {
  it('grava espectro e compostos de cada produto conforme o próprio cadastro', async () => {
    const stored = await prisma.product.findMany({
      select: {
        name: true, spectrum: true, spectrumSource: true,
        phytocannabinoids: { select: { source: true, phytocannabinoid: { select: { name: true } } } },
      },
    });
    expect(stored).toHaveLength(expected.length);
    for (const row of expected) {
      const product = stored.find((item) => item.name === row.name)!;
      expect([row.name, product.spectrum]).toEqual([row.name, row.spectrum]);
      expect(product.spectrumSource).toBe(ProductClassificationSource.AUTO);
      expect([row.name, product.phytocannabinoids.map((link) => link.phytocannabinoid.name).sort()])
        .toEqual([row.name, [...row.compounds].sort()]);
      expect(product.phytocannabinoids.every((link) => link.source === ProductClassificationSource.AUTO)).toBe(true);
    }
  });
});

describe('filtros aplicados no banco, antes da paginação', () => {
  it('sem os novos parâmetros o catálogo é o mesmo de antes', async () => {
    const { names, total } = await listAll({});
    expect(total).toBe(expected.length);
    expect(names.sort()).toEqual(namesOf(expected));
  });

  it.each([
    ['FULL_SPECTRUM', 'FULL_SPECTRUM'], ['BROAD_SPECTRUM', 'BROAD_SPECTRUM'], ['ISOLATE', 'ISOLATE'], ['UNKNOWN', null],
  ] as const)('espectro %s: todas as páginas e total exato', async (filter, value) => {
    const { names, total } = await listAll({ spectrum: filter as any });
    const rows = expected.filter((row) => row.spectrum === value);
    expect(rows.length).toBeGreaterThan(7); // mais de uma página
    expect(total).toBe(rows.length);
    expect(names.sort()).toEqual(namesOf(rows));
  });

  it('um fitocanabinoide', async () => {
    for (const compound of ['CBD', 'THC', 'CBG', 'CBN'] as const) {
      const { names } = await listAll({ phytocannabinoidIds: [PHYTO[compound]], phytocannabinoidMode: 'all' });
      expect(names.sort()).toEqual(namesOf(expected.filter((row) => row.compounds.includes(compound))));
    }
  });

  it('vários fitocanabinoides: "all" exige todos, "any" aceita qualquer um', async () => {
    const pair: Compound[] = ['CBD', 'CBN'];
    const ids = pair.map((compound) => PHYTO[compound]);
    const all = await listAll({ phytocannabinoidIds: ids, phytocannabinoidMode: 'all' });
    const any = await listAll({ phytocannabinoidIds: ids, phytocannabinoidMode: 'any' });
    expect(all.names.sort()).toEqual(namesOf(expected.filter((row) => hasAll(row, pair))));
    expect(any.names.sort()).toEqual(namesOf(expected.filter((row) => hasAny(row, pair))));
    expect(any.total).toBeGreaterThan(all.total);

    const triple: Compound[] = ['CBD', 'CBG', 'CBN'];
    const allThree = await listAll({ phytocannabinoidIds: triple.map((item) => PHYTO[item]), phytocannabinoidMode: 'all' });
    expect(allThree.names.sort()).toEqual(namesOf(expected.filter((row) => hasAll(row, triple))));

    const alternatives: Compound[] = ['THC', 'CBG'];
    const either = await listAll({ phytocannabinoidIds: alternatives.map((item) => PHYTO[item]), phytocannabinoidMode: 'any' });
    expect(either.names.sort()).toEqual(namesOf(expected.filter((row) => hasAny(row, alternatives))));
  });

  it('sem modo informado o padrão da API continua sendo "any"', async () => {
    const ids = [PHYTO.CBD, PHYTO.CBN];
    const implicit = await listAll({ phytocannabinoidIds: ids });
    const any = await listAll({ phytocannabinoidIds: ids, phytocannabinoidMode: 'any' });
    expect(implicit.names.sort()).toEqual(any.names.sort());
  });

  it('IDs repetidos, inexistentes e lista vazia', async () => {
    const once = await listAll({ phytocannabinoidIds: [PHYTO.CBN], phytocannabinoidMode: 'all' });
    const twice = await listAll({ phytocannabinoidIds: [PHYTO.CBN, PHYTO.CBN], phytocannabinoidMode: 'all' });
    expect(twice.names.sort()).toEqual(once.names.sort());

    const missing = '99999999-9999-4999-8999-999999999999';
    expect((await listAll({ phytocannabinoidIds: [missing], phytocannabinoidMode: 'any' })).total).toBe(0);
    expect((await listAll({ phytocannabinoidIds: [PHYTO.CBD, missing], phytocannabinoidMode: 'all' })).total).toBe(0);
    const anyWithMissing = await listAll({ phytocannabinoidIds: [PHYTO.CBN, missing], phytocannabinoidMode: 'any' });
    expect(anyWithMissing.names.sort()).toEqual(once.names.sort());

    expect((await listAll({ phytocannabinoidIds: [] })).total).toBe(expected.length);
  });

  it('espectro combinado com fitocanabinoides, marca, fornecedor, tipo, modalidade, COA e busca', async () => {
    const cases: Array<{ query: Partial<ListProductsDto>; match: (row: Expected) => boolean }> = [
      {
        query: { spectrum: 'BROAD_SPECTRUM' as any, phytocannabinoidIds: [PHYTO.CBD, PHYTO.CBN], phytocannabinoidMode: 'all' },
        match: (row) => row.spectrum === 'BROAD_SPECTRUM' && hasAll(row, ['CBD', 'CBN']),
      },
      {
        query: { spectrum: 'BROAD_SPECTRUM' as any, brand: 'Canna River' },
        match: (row) => row.spectrum === 'BROAD_SPECTRUM' && row.brand === 'Canna River',
      },
      {
        query: { spectrum: 'ISOLATE' as any, phytocannabinoidIds: [PHYTO.CBD], phytocannabinoidMode: 'all' },
        match: (row) => row.spectrum === 'ISOLATE' && row.compounds.includes('CBD'),
      },
      {
        // "Óleos internacionais Broad Spectrum com CBD e CBN e com COA".
        query: {
          spectrum: 'BROAD_SPECTRUM' as any, productType: 'OIL' as any, fulfillmentType: 'INTERNATIONAL' as any,
          hasCoa: true, phytocannabinoidIds: [PHYTO.CBD, PHYTO.CBN], phytocannabinoidMode: 'all',
        },
        match: (row) => row.spectrum === 'BROAD_SPECTRUM' && row.type === 'OIL' && !row.national && row.hasCoa &&
          hasAll(row, ['CBD', 'CBN']),
      },
      {
        query: { spectrum: 'FULL_SPECTRUM' as any, supplierSubaccountId: 'NATIONAL' },
        match: (row) => row.spectrum === 'FULL_SPECTRUM' && row.national,
      },
      {
        query: { spectrum: 'UNKNOWN' as any, search: 'verde', phytocannabinoidIds: [PHYTO.THC, PHYTO.CBG], phytocannabinoidMode: 'any' },
        match: (row) => row.spectrum === null && row.brand === 'Verde Vida' && hasAny(row, ['THC', 'CBG']),
      },
      {
        query: { spectrum: 'FULL_SPECTRUM' as any, hasCoa: false, productType: 'GUMMY' as any },
        match: (row) => row.spectrum === 'FULL_SPECTRUM' && !row.hasCoa && row.type === 'GUMMY',
      },
      {
        query: { eligible: true, active: true, spectrum: 'ISOLATE' as any },
        match: (row) => row.visible && row.spectrum === 'ISOLATE',
      },
    ];
    for (const { query, match } of cases) {
      const resolved = query.supplierSubaccountId === 'NATIONAL' ? { ...query, supplierSubaccountId: national.id } : query;
      const rows = expected.filter(match);
      const { names, total } = await listAll(resolved, 4);
      expect([JSON.stringify(query), total]).toEqual([JSON.stringify(query), rows.length]);
      expect(names.sort()).toEqual(namesOf(rows));
    }
    // O exemplo composto tem resultado (o teste não passa por vazio).
    expect(expected.filter((row) => row.spectrum === 'BROAD_SPECTRUM' && hasAll(row, ['CBD', 'CBN'])).length).toBeGreaterThan(0);
  });

  it('combinação sem resultados devolve total zero', async () => {
    const result = await service.findAll(catalogQuery({
      spectrum: 'ISOLATE' as any, brand: 'Marca Inexistente', phytocannabinoidIds: [PHYTO.CBD], phytocannabinoidMode: 'all',
    }));
    expect(result).toMatchObject({ data: [], total: 0, totalPages: 0 });
  });

  it('ordenação por preço (BRL e USD convertido) e por nome sobre o conjunto filtrado inteiro', async () => {
    const rows = expected.filter((row) => row.spectrum === 'BROAD_SPECTRUM');
    const brl = (row: Expected) => (row.national ? row.price : row.price * Number(RATE));

    for (const direction of ['asc', 'desc'] as const) {
      const byPrice = await listAll({ spectrum: 'BROAD_SPECTRUM' as any, sortBy: 'price', sortDirection: direction }, 4);
      const sorted = [...rows].sort((a, b) => (direction === 'asc' ? brl(a) - brl(b) : brl(b) - brl(a)));
      expect(byPrice.names.map((name) => brl(rows.find((row) => row.name === name)!)))
        .toEqual(sorted.map(brl));
    }
    const byName = await listAll({ spectrum: 'BROAD_SPECTRUM' as any, sortBy: 'name', sortDirection: 'desc' }, 4);
    expect(byName.names).toEqual([...byName.names].sort((a, b) => (a < b ? 1 : a > b ? -1 : 0)));
    expect(byName.names.sort()).toEqual(namesOf(rows));
  });
});

describe('contrato do catálogo de integração', () => {
  it('devolve espectro e fitocanabinoides sem a origem administrativa', async () => {
    const response = await controller.list(catalogQuery({ spectrum: 'BROAD_SPECTRUM' as any, limit: 200 }) as any);
    expect(response.pagination.total).toBe(expected.filter((row) => row.spectrum === 'BROAD_SPECTRUM').length);
    for (const product of response.data) {
      expect(product.spectrum).toBe('BROAD_SPECTRUM');
      for (const item of product.phytocannabinoids) {
        expect(Object.keys(item).sort()).toEqual(['fullName', 'id', 'name']);
      }
    }
  });

  it('compatibilidade: todos os campos que a API de produção devolve hoje continuam presentes; só há acréscimos', async () => {
    // Nomes de campos observados na resposta real de produção (auditoria somente leitura, antes deste recurso).
    const production = {
      envelope: ['data', 'facets', 'pagination', 'summary'],
      product: ['active', 'appliedRate', 'brand', 'coaAnalyzedAt', 'coaBatch', 'coaUrl', 'coaValidUntil', 'createdAt',
        'defaultPrice', 'description', 'eligibilityIssues', 'eligible', 'exchangeRate', 'exchangeRateMarkup',
        'exchangeRateQuotedAt', 'id', 'imageUrl', 'marketRate', 'name', 'phytocannabinoids', 'priceBrl', 'priceCurrency',
        'productType', 'sku', 'supplier', 'updatedAt'],
      phytocannabinoid: ['fullName', 'id', 'name'],
      supplier: ['fulfillmentType', 'id', 'name'],
      pagination: ['limit', 'page', 'total', 'totalPages'],
      summary: ['available', 'inactive', 'international', 'national', 'pending', 'recent', 'suppliers', 'total', 'withoutCoa', 'withoutImage'],
      facets: ['brands', 'suppliers'],
    };
    const response = await controller.list(catalogQuery({ limit: 200 }) as any);
    const keys = (value: object) => Object.keys(value).sort();
    expect(keys(response)).toEqual(production.envelope);
    expect(keys(response.pagination)).toEqual(production.pagination);
    expect(keys(response.summary)).toEqual(production.summary);
    expect(keys(response.facets)).toEqual([...production.facets, 'phytocannabinoids', 'spectra'].sort());
    for (const product of response.data) {
      expect(keys(product)).toEqual([...production.product, 'spectrum'].sort());
      expect(keys(product.supplier!)).toEqual(production.supplier);
      for (const item of product.phytocannabinoids) expect(keys(item)).toEqual(production.phytocannabinoid);
    }
    const detail = await controller.detail(response.data[0].id);
    expect(keys(detail)).toEqual([...production.product, 'spectrum'].sort());
  });

  it('sem os parâmetros novos a listagem é a mesma de antes: ordem por nome e paginação íntegra', async () => {
    const { names, total } = await listAll({});
    expect(total).toBe(expected.length);
    const byName = await prisma.product.findMany({ orderBy: [{ name: 'asc' }, { id: 'asc' }], select: { name: true } });
    expect(names).toEqual(byName.map((row) => row.name));
  });

  it('valores de ordenação repetidos não fazem produto repetir nem faltar entre páginas', async () => {
    const stamp = new Date('2026-01-01T00:00:00.000Z');
    const twins = await Promise.all(Array.from({ length: 9 }, () => prisma.product.create({
      data: {
        name: 'Gêmeo de ordenação', productType: 'OIL', defaultPrice: new Prisma.Decimal('10.00'), priceCurrency: 'USD',
        supplierSubaccountId: international.id, createdAt: stamp, updatedAt: stamp,
      },
    })));
    try {
      const ids = twins.map((row) => row.id).sort();
      for (const sortBy of ['name', 'createdAt', 'updatedAt', 'price'] as const) {
        for (const sortDirection of ['asc', 'desc'] as const) {
          const seen: string[] = [];
          for (let page = 1; page <= 5; page++) {
            const result = await service.findAll(catalogQuery({ search: 'Gêmeo de ordenação', sortBy, sortDirection, page, limit: 2 }));
            expect(result.total).toBe(9);
            seen.push(...result.data.map((product) => product.id));
          }
          // Todos uma única vez e, entre iguais, sempre na mesma ordem (por id).
          expect(seen).toEqual(ids);
        }
      }
    } finally {
      await prisma.product.deleteMany({ where: { id: { in: twins.map((row) => row.id) } } });
    }
  });

  it('os indicadores gerais não mudam com os filtros', async () => {
    const plain = await controller.list(catalogQuery({}) as any);
    const filtered = await controller.list(catalogQuery({
      spectrum: 'ISOLATE' as any, phytocannabinoidIds: [PHYTO.CBD], phytocannabinoidMode: 'all',
    }) as any);
    expect(filtered.summary).toEqual(plain.summary);
    expect(filtered.facets).toEqual(plain.facets);
    expect(filtered.pagination.total).toBeLessThan(plain.pagination.total);
  });

  it('visão administrativa: facets com todos os compostos e espectros do catálogo', async () => {
    const response = await controller.list(catalogQuery({}) as any);
    expect(response.facets.phytocannabinoids.map((item) => item.name)).toEqual(['CBD', 'CBDV', 'CBG', 'CBN', 'THC', 'THCV']);
    const count = (compound: Compound) => expected.filter((row) => row.compounds.includes(compound)).length;
    for (const item of response.facets.phytocannabinoids) {
      expect([item.name, item.count]).toEqual([item.name, count(item.name as Compound)]);
    }
    expect(response.facets.spectra).toEqual([
      { value: 'FULL_SPECTRUM', count: expected.filter((row) => row.spectrum === 'FULL_SPECTRUM').length },
      { value: 'BROAD_SPECTRUM', count: expected.filter((row) => row.spectrum === 'BROAD_SPECTRUM').length },
      { value: 'ISOLATE', count: expected.filter((row) => row.spectrum === 'ISOLATE').length },
      { value: 'UNKNOWN', count: expected.filter((row) => row.spectrum === null).length },
    ]);
  });

  it('visão restrita (eligible=true): facets e contagens só do que o perfil pode ver', async () => {
    const visible = expected.filter((row) => row.visible);
    const response = await controller.list(catalogQuery({ eligible: true, active: true, limit: 200 }) as any);
    expect(response.pagination.total).toBe(visible.length);
    expect(response.summary.total).toBe(visible.length);
    // CBDV e THCV existem apenas em produtos inacessíveis ao perfil: não aparecem.
    expect(response.facets.phytocannabinoids.map((item) => item.name)).toEqual(['CBD', 'CBG', 'CBN', 'THC']);
    for (const item of response.facets.phytocannabinoids) {
      expect(item.count).toBe(visible.filter((row) => row.compounds.includes(item.name as Compound)).length);
    }
    expect(response.facets.spectra.find((item) => item.value === 'ISOLATE')!.count)
      .toBe(visible.filter((row) => row.spectrum === 'ISOLATE').length);
    expect(response.facets.brands).not.toContain('Reserva');

    // Filtrar pelo composto de um produto inacessível não o revela.
    const hidden = await controller.list(catalogQuery({
      eligible: true, active: true, phytocannabinoidIds: [PHYTO.CBDV, PHYTO.THCV], phytocannabinoidMode: 'any',
    }) as any);
    expect(hidden.pagination.total).toBe(0);
    expect(hidden.data).toEqual([]);
  });
});

describe('produtos atualizados', () => {
  const create = (name: string, extra: Record<string, unknown> = {}) => service.create({
    name, productType: 'OIL' as any, defaultPrice: 10, supplierSubaccountId: international.id, ...extra,
  } as any);
  const linksOf = async (id: string) => (await prisma.productPhytocannabinoid.findMany({
    where: { productId: id }, select: { source: true, phytocannabinoid: { select: { name: true } } },
    orderBy: { phytocannabinoid: { name: 'asc' } },
  })).map((link) => `${link.phytocannabinoid.name}:${link.source}`);
  const created: string[] = [];
  afterAll(async () => { await prisma.product.deleteMany({ where: { id: { in: created } } }); });

  it('renomear ou corrigir a descrição reclassifica; a correção manual é preservada', async () => {
    const product = await create('Edit Broad Spectrum Oil 100mg CBD + 100mg CBN');
    created.push(product.id);
    expect(product).toMatchObject({ spectrum: 'BROAD_SPECTRUM', spectrumSource: 'AUTO' });
    expect(await linksOf(product.id)).toEqual(['CBD:AUTO', 'CBN:AUTO']);

    const renamed = await service.update(product.id, { name: 'Edit Full Spectrum Oil 100mg CBD' });
    expect(renamed).toMatchObject({ spectrum: 'FULL_SPECTRUM', spectrumSource: 'AUTO' });
    expect(await linksOf(product.id)).toEqual(['CBD:AUTO']);

    const described = await service.update(product.id, { description: 'Contém CBD e CBG. THC Free.' });
    expect(await linksOf(product.id)).toEqual(['CBD:AUTO', 'CBG:AUTO']);
    expect(described.description).toBe('Contém CBD e CBG. THC Free.');

    const manual = await service.update(product.id, { spectrum: 'ISOLATE' as any });
    expect(manual).toMatchObject({ spectrum: 'ISOLATE', spectrumSource: 'MANUAL' });
    const afterRename = await service.update(product.id, { name: 'Edit Broad Spectrum Oil 100mg CBD' });
    expect(afterRename).toMatchObject({ spectrum: 'ISOLATE', spectrumSource: 'MANUAL' });
    expect(afterRename.spectrumDetection).toMatchObject({ spectrum: 'BROAD_SPECTRUM', status: 'CLASSIFIED' });

    const backToAuto = await service.update(product.id, { spectrumSource: 'AUTO' as any });
    expect(backToAuto).toMatchObject({ spectrum: 'BROAD_SPECTRUM', spectrumSource: 'AUTO' });
  });

  it('seleção manual convive com a automática; o que o administrador retira não volta', async () => {
    const product = await create('Manual Oil 100mg CBD + 100mg CBN', { phytocannabinoids: [{ id: PHYTO.THC }] });
    created.push(product.id);
    expect(await linksOf(product.id)).toEqual(['CBD:AUTO', 'CBN:AUTO', 'THC:MANUAL']);

    // O administrador retira o CBN (envia a seleção sem ele).
    await service.update(product.id, { phytocannabinoids: [{ id: PHYTO.CBD }, { id: PHYTO.THC }] });
    expect(await linksOf(product.id)).toEqual(['CBD:AUTO', 'THC:MANUAL']);
    // Qualquer salvamento posterior, com ou sem seleção, não o associa de novo.
    await service.update(product.id, { brand: 'Marca' });
    await service.update(product.id, { phytocannabinoids: [{ id: PHYTO.CBD }, { id: PHYTO.THC }] });
    expect(await linksOf(product.id)).toEqual(['CBD:AUTO', 'THC:MANUAL']);

    // A associação manual sobrevive a uma mudança de nome que não a cita.
    await service.update(product.id, { name: 'Manual Oil 100mg CBG' });
    expect(await linksOf(product.id)).toEqual(['CBG:AUTO', 'THC:MANUAL']);

    // O administrador recoloca o CBN: volta como MANUAL.
    await service.update(product.id, { phytocannabinoids: [{ id: PHYTO.CBG }, { id: PHYTO.THC }, { id: PHYTO.CBN }] });
    expect(await linksOf(product.id)).toEqual(['CBG:AUTO', 'CBN:MANUAL', 'THC:MANUAL']);
  });
});

describe('preenchimento dos produtos legados (classify-products db)', () => {
  let legacyIds: string[];
  const snapshot = async () => prisma.product.findMany({
    where: { id: { in: legacyIds } }, orderBy: { name: 'asc' },
    select: {
      name: true, description: true, sku: true, spectrum: true, spectrumSource: true, updatedAt: true, defaultPrice: true,
      phytocannabinoids: { select: { phytocannabinoidId: true, source: true }, orderBy: { phytocannabinoidId: 'asc' } },
    },
  });

  beforeAll(async () => {
    // Estado anterior ao recurso: produtos sem espectro, com ou sem associações manuais.
    const base = { productType: 'OIL' as const, defaultPrice: new Prisma.Decimal('99.90'), supplierSubaccountId: international.id, priceCurrency: 'USD' as const };
    const rows = await Promise.all([
      prisma.product.create({ data: { ...base, name: 'Legado Alma Lab Broad Spectrum Sleep Oil 750mg CBN + 750mg CBD/30ml',
        description: 'Espectro: Broad Spectrum\n1 gota = 1,25 mg CBD + 1,25 mg CBN + 0,05 mg melatonina' } }),
      prisma.product.create({ data: { ...base, name: 'Legado Canna River Broad Spectrum Calm Tincture – 7500mg/60ml' } }),
      prisma.product.create({ data: { ...base, name: 'Legado Óleo 3000mg', description: 'Frasco de 30 ml.' } }),
      prisma.product.create({ data: { ...base, name: 'Legado Broad Spectrum Oil', description: 'Espectro: Full Spectrum' } }),
      prisma.product.create({ data: { ...base, name: 'Legado CBD Oil THC Free 1000mg',
        phytocannabinoids: { create: [{ phytocannabinoidId: PHYTO.CBD }, { phytocannabinoidId: PHYTO.THC }] } } }),
      prisma.product.create({ data: { ...base, name: 'Legado Full Spectrum Oil 500mg CBG', spectrum: 'ISOLATE', spectrumSource: 'MANUAL',
        phytocannabinoidSuppressions: { create: [{ phytocannabinoidId: PHYTO.CBG }] } } }),
    ]);
    legacyIds = rows.map((row) => row.id);
  });
  afterAll(async () => { await prisma.product.deleteMany({ where: { id: { in: legacyIds } } }); });

  it('dry-run relata as alterações e não grava nada', async () => {
    const before = await snapshot();
    const { report, applied, runId } = await runDb(prisma, { apply: false, batch: 7 });
    expect(runId).toBeNull();
    expect(applied).toEqual({ spectrumUpdated: 0, linksCreated: 0, linksRemoved: 0, productsTouched: 0, productsGone: 0 });
    expect(await prisma.productClassificationRun.count()).toBe(0);
    expect(await snapshot()).toEqual(before);

    const byName = (fragment: string) => report.products.find((item) => item.name.includes(fragment))!;
    expect(byName('Legado Alma Lab')).toMatchObject({
      spectrum: { current: null, detected: 'BROAD_SPECTRUM', status: 'CLASSIFIED', decidedBy: 'DESCRIPTION_FIELD', wouldChange: true },
      phytocannabinoids: { current: [], wouldAdd: ['CBD', 'CBN'], wouldRemove: [], conflicts: [] },
    });
    expect(byName('Legado Canna River')).toMatchObject({
      spectrum: { detected: 'BROAD_SPECTRUM', decidedBy: 'NAME', wouldChange: true },
      phytocannabinoids: { wouldAdd: [] },
    });
    expect(byName('Legado Óleo 3000mg')).toMatchObject({ spectrum: { detected: null, status: 'UNKNOWN', wouldChange: false } });
    expect(byName('Legado Broad Spectrum Oil')).toMatchObject({ spectrum: { detected: null, status: 'CONFLICT', wouldChange: false } });
    // Associação manual que o texto declara ausente: conflito relatado, nada é removido.
    expect(byName('Legado CBD Oil THC Free')).toMatchObject({
      phytocannabinoids: {
        current: ['CBD', 'THC'], wouldAdd: [], wouldRemove: [],
        conflicts: [{ name: 'THC', reason: 'TEXT_DECLARES_ABSENT_BUT_LINKED' }],
      },
    });
    // Correção manual e supressão: a automação não propõe mudança.
    expect(byName('Legado Full Spectrum Oil 500mg CBG')).toMatchObject({
      spectrum: { current: 'ISOLATE', currentSource: 'MANUAL', detected: 'FULL_SPECTRUM', wouldChange: false, manualDiffers: true },
      phytocannabinoids: { wouldAdd: [] },
    });
    expect(report.summary.products).toBe(expected.length + legacyIds.length);
    expect(report.summary.spectrum.conflicts).toBe(1);
    expect(report.summary.spectrum.manualDiffers).toBe(1);
    expect(report.summary.phytocannabinoids.productsWithConflicts).toBe(1);
  });

  it('--apply grava só o que é automático, é idempotente e não toca no cadastro comercial', async () => {
    const before = await snapshot();
    const first = await runDb(prisma, { apply: true, batch: 7 });
    expect(first.applied).toEqual({ spectrumUpdated: 2, linksCreated: 2, linksRemoved: 0, productsTouched: 2, productsGone: 0 });
    // Cada alteração gravada está no diário da execução.
    expect(first.runId).toEqual(expect.any(String));
    const journal = await prisma.productClassificationChange.findMany({
      where: { runId: first.runId! }, orderBy: { id: 'asc' },
      select: { kind: true, previousSpectrum: true, newSpectrum: true, phytocannabinoidId: true, product: { select: { name: true } } },
    });
    expect(journal.map((entry) => [entry.product.name.split(' ').slice(0, 3).join(' '), entry.kind, entry.newSpectrum ?? entry.phytocannabinoidId]).sort())
      .toEqual([
        ['Legado Alma Lab', 'LINK_ADDED', PHYTO.CBD], ['Legado Alma Lab', 'LINK_ADDED', PHYTO.CBN],
        ['Legado Alma Lab', 'SPECTRUM', 'BROAD_SPECTRUM'], ['Legado Canna River', 'SPECTRUM', 'BROAD_SPECTRUM'],
      ].sort());

    const after = await snapshot();
    const row = (list: typeof after, fragment: string) => list.find((item) => item.name.includes(fragment))!;
    expect(row(after, 'Legado Alma Lab')).toMatchObject({
      spectrum: 'BROAD_SPECTRUM', spectrumSource: 'AUTO',
      phytocannabinoids: [
        { phytocannabinoidId: PHYTO.CBD, source: 'AUTO' }, { phytocannabinoidId: PHYTO.CBN, source: 'AUTO' },
      ],
    });
    expect(row(after, 'Legado Canna River')).toMatchObject({ spectrum: 'BROAD_SPECTRUM', phytocannabinoids: [] });
    expect(row(after, 'Legado Óleo 3000mg')).toMatchObject({ spectrum: null, phytocannabinoids: [] });
    expect(row(after, 'Legado Broad Spectrum Oil')).toMatchObject({ spectrum: null });
    expect(row(after, 'Legado CBD Oil THC Free').phytocannabinoids).toEqual([
      { phytocannabinoidId: PHYTO.CBD, source: 'MANUAL' }, { phytocannabinoidId: PHYTO.THC, source: 'MANUAL' },
    ]);
    expect(row(after, 'Legado Full Spectrum Oil 500mg CBG')).toMatchObject({
      spectrum: 'ISOLATE', spectrumSource: 'MANUAL', phytocannabinoids: [],
    });
    // Nome, descrição, SKU, preço e updated_at intactos em todos.
    const commercial = (list: typeof after) => list.map(({ name, description, sku, updatedAt, defaultPrice }) =>
      ({ name, description, sku, updatedAt: updatedAt.toISOString(), defaultPrice: defaultPrice.toString() }));
    expect(commercial(after)).toEqual(commercial(before));

    const second = await runDb(prisma, { apply: true, batch: 3 });
    expect(second.applied).toEqual({ spectrumUpdated: 0, linksCreated: 0, linksRemoved: 0, productsTouched: 0, productsGone: 0 });
    expect(second.runId).toBeNull();
    expect(await prisma.productClassificationRun.count()).toBe(1);
    expect(await snapshot()).toEqual(after);
    expect(second.report.summary.spectrum.wouldChange).toBe(0);
    expect(second.report.summary.phytocannabinoids.linksToAdd).toBe(0);
  });

});

describe('reversão de uma execução do preenchimento (revert-run)', () => {
  const base = { productType: 'OIL' as const, defaultPrice: new Prisma.Decimal('10.00'), priceCurrency: 'USD' as const };
  const ids: Record<string, string> = {};
  let runId: string;
  let createdAfterRun: string;

  const state = async (id: string) => {
    const product = await prisma.product.findUnique({
      where: { id },
      select: {
        name: true, spectrum: true, spectrumSource: true, updatedAt: true,
        phytocannabinoids: { select: { source: true, phytocannabinoid: { select: { name: true } } } },
      },
    });
    return product && {
      spectrum: product.spectrum, spectrumSource: product.spectrumSource,
      links: product.phytocannabinoids.map((link) => `${link.phytocannabinoid.name}:${link.source}`).sort(),
    };
  };

  beforeAll(async () => {
    await prisma.productClassificationRun.deleteMany();
    const legacy = async (key: string, name: string, extra: Prisma.ProductUncheckedCreateInput | object = {}) => {
      ids[key] = (await prisma.product.create({
        data: { ...base, supplierSubaccountId: international.id, name, ...extra },
      })).id;
    };
    await legacy('intocado', 'Reversão A Full Spectrum 100mg CBD');
    await legacy('salvoDepois', 'Reversão B Full Spectrum 100mg CBD');
    await legacy('corrigidoDepois', 'Reversão C Full Spectrum 100mg CBD');
    await legacy('outraExecucao', 'Reversão D Full Spectrum 100mg CBD');
    await legacy('excluido', 'Reversão E Full Spectrum 100mg CBD');
    await legacy('comManual', 'Reversão F Full Spectrum 100mg CBD + 5mg CBN', {
      phytocannabinoids: { create: [{ phytocannabinoidId: PHYTO.CBD }] },
    });
    await legacy('promovido', 'Reversão G Full Spectrum 100mg CBD');

    const run = await runDb(prisma, { apply: true });
    runId = run.runId!;
    expect(run.applied).toEqual({ spectrumUpdated: 7, linksCreated: 7, linksRemoved: 0, productsTouched: 7, productsGone: 0 });

    // Operações legítimas posteriores à execução:
    await service.update(ids.salvoDepois, { name: 'Reversão B Broad Spectrum 100mg CBN' });
    await service.update(ids.corrigidoDepois, { spectrum: 'ISOLATE' as any });
    await service.remove(ids.excluido);
    createdAfterRun = (await service.create({
      name: 'Reversão H Full Spectrum 100mg CBG (cadastrado depois)', productType: 'OIL' as any, defaultPrice: 10,
      supplierSubaccountId: international.id,
    })).id as string;
    // Uma associação criada pela execução e assumida por um administrador (passa a MANUAL), sem novo salvamento.
    await prisma.productPhytocannabinoid.updateMany({ where: { productId: ids.promovido }, data: { source: 'MANUAL' } });
  });
  afterAll(async () => {
    await prisma.product.deleteMany({ where: { id: { in: [...Object.values(ids), createdAfterRun].filter(Boolean) } } });
    await prisma.productClassificationRun.deleteMany();
  });

  it('a simulação relata o que seria desfeito e o que seria preservado, sem gravar', async () => {
    const before = await Promise.all(Object.values(ids).map(state));
    const preview = await runRevertRun(prisma, { runId, apply: false });
    expect(preview).toMatchObject({
      applied: false,
      reverted: { spectrum: 4, linksAdded: 3, linksRemoved: 0, products: 4 },
      kept: { productSavedAfterRun: 4, stateChangedAfterRun: 1, alreadyReverted: 0 },
    });
    expect(preview.keptProducts.map((item) => [item.name.slice(0, 10), item.reason]).sort()).toEqual([
      ['Reversão B', 'PRODUCT_SAVED_AFTER_RUN'], ['Reversão C', 'PRODUCT_SAVED_AFTER_RUN'], ['Reversão G', 'STATE_CHANGED_AFTER_RUN'],
    ]);
    expect(await Promise.all(Object.values(ids).map(state))).toEqual(before);
    expect(await prisma.productClassificationChange.count({ where: { runId, revertedAt: { not: null } } })).toBe(0);
  });

  it('desfaz somente o que a execução gravou e que continua vigente', async () => {
    const others = await prisma.product.findMany({
      where: { id: { notIn: Object.values(ids) } }, orderBy: { id: 'asc' },
      select: { id: true, spectrum: true, spectrumSource: true, updatedAt: true, phytocannabinoids: { select: { phytocannabinoidId: true, source: true }, orderBy: { phytocannabinoidId: 'asc' } } },
    });
    const result = await runRevertRun(prisma, { runId, apply: true });
    expect(result).toMatchObject({
      applied: true,
      reverted: { spectrum: 4, linksAdded: 3, linksRemoved: 0, products: 4 },
      kept: { productSavedAfterRun: 4, stateChangedAfterRun: 1 },
    });

    // Sem operação posterior: volta exatamente ao estado anterior à execução.
    expect(await state(ids.intocado)).toEqual({ spectrum: null, spectrumSource: 'AUTO', links: [] });
    expect(await state(ids.outraExecucao)).toEqual({ spectrum: null, spectrumSource: 'AUTO', links: [] });
    // A associação manual anterior à execução fica; só a criada pela execução sai.
    expect(await state(ids.comManual)).toEqual({ spectrum: null, spectrumSource: 'AUTO', links: ['CBD:MANUAL'] });
    // Salvo pelo painel depois: a classificação daquele salvamento é preservada por inteiro.
    expect(await state(ids.salvoDepois)).toEqual({ spectrum: 'BROAD_SPECTRUM', spectrumSource: 'AUTO', links: ['CBN:AUTO'] });
    // Correção manual depois: preservada.
    expect(await state(ids.corrigidoDepois)).toEqual({ spectrum: 'ISOLATE', spectrumSource: 'MANUAL', links: ['CBD:AUTO'] });
    // Associação assumida como manual: fica; o espectro (ainda o da execução) é desfeito.
    expect(await state(ids.promovido)).toEqual({ spectrum: null, spectrumSource: 'AUTO', links: ['CBD:MANUAL'] });
    // Excluído depois: nada a fazer, sem erro.
    expect(await state(ids.excluido)).toBeNull();
    // Cadastrado depois da execução: intocado (o antigo revert-auto apagaria esta classificação).
    expect(await state(createdAfterRun)).toEqual({ spectrum: 'FULL_SPECTRUM', spectrumSource: 'AUTO', links: ['CBG:AUTO'] });
    // Nenhum outro produto do catálogo foi alterado.
    expect(await prisma.product.findMany({
      where: { id: { notIn: Object.values(ids) } }, orderBy: { id: 'asc' },
      select: { id: true, spectrum: true, spectrumSource: true, updatedAt: true, phytocannabinoids: { select: { phytocannabinoidId: true, source: true }, orderBy: { phytocannabinoidId: 'asc' } } },
    })).toEqual(others);
  });

  it('reexecutar a reversão não altera nada, e a execução aparece como revertida', async () => {
    const before = await Promise.all(Object.values(ids).map(state));
    const again = await runRevertRun(prisma, { runId, apply: true });
    expect(again.reverted).toEqual({ spectrum: 0, linksAdded: 0, linksRemoved: 0, products: 0 });
    expect(again.kept).toEqual({ productSavedAfterRun: 4, stateChangedAfterRun: 1, alreadyReverted: 7 });
    expect(await Promise.all(Object.values(ids).map(state))).toEqual(before);

    const [listed] = await listRuns(prisma);
    expect(listed).toMatchObject({ id: runId, changes: { SPECTRUM: 6, LINK_ADDED: 6 }, notReverted: 5 });
    expect(listed.finishedAt).toBeInstanceOf(Date);
    expect(listed.revertedAt).toBeInstanceOf(Date);
    await expect(runRevertRun(prisma, { runId: '00000000-0000-4000-8000-00000000dead', apply: true }))
      .rejects.toThrow('não encontrada');
  });

  it('duas execuções: cada reversão desfaz só a sua, inclusive associações que a segunda removeu', async () => {
    // Execução 2 reclassifica o produto (como após uma correção direta no cadastro, sem salvamento pelo painel).
    const id = ids.outraExecucao;
    const first = await runDb(prisma, { apply: true });
    expect(await state(id)).toEqual({ spectrum: 'FULL_SPECTRUM', spectrumSource: 'AUTO', links: ['CBD:AUTO'] });
    await prisma.$executeRaw`UPDATE "products" SET "name" = 'Reversão D Broad Spectrum 100mg CBN' WHERE "id" = ${id}`;
    const second = await runDb(prisma, { apply: true });
    expect(second.applied).toMatchObject({ spectrumUpdated: 1, linksCreated: 1, linksRemoved: 1 });
    expect(await state(id)).toEqual({ spectrum: 'BROAD_SPECTRUM', spectrumSource: 'AUTO', links: ['CBN:AUTO'] });

    // Reverter a primeira não mexe no que a segunda gravou neste produto.
    const revertFirst = await runRevertRun(prisma, { runId: first.runId!, apply: true });
    expect(revertFirst.keptProducts).toContainEqual({ productId: id, name: 'Reversão D Broad Spectrum 100mg CBN', reason: 'STATE_CHANGED_AFTER_RUN' });
    expect(await state(id)).toEqual({ spectrum: 'BROAD_SPECTRUM', spectrumSource: 'AUTO', links: ['CBN:AUTO'] });
    expect(await state(ids.intocado)).toEqual({ spectrum: null, spectrumSource: 'AUTO', links: [] });

    // Reverter a segunda devolve o produto ao estado em que a segunda o encontrou.
    const revertSecond = await runRevertRun(prisma, { runId: second.runId!, apply: true });
    expect(revertSecond.reverted).toEqual({ spectrum: 1, linksAdded: 1, linksRemoved: 1, products: 1 });
    expect(await state(id)).toEqual({ spectrum: 'FULL_SPECTRUM', spectrumSource: 'AUTO', links: ['CBD:AUTO'] });
  });

  it('o lote e a reversão nunca alteram updated_at, nome, descrição, SKU ou preço', async () => {
    const commercial = async () => (await prisma.product.findMany({
      orderBy: { id: 'asc' }, select: { id: true, name: true, description: true, sku: true, defaultPrice: true, updatedAt: true, active: true },
    })).map((row) => ({ ...row, defaultPrice: row.defaultPrice.toString(), updatedAt: row.updatedAt.toISOString() }));
    const before = await commercial();
    const run = await runDb(prisma, { apply: true });
    expect(run.applied.productsTouched).toBeGreaterThan(0);
    expect(await commercial()).toEqual(before);
    await runRevertRun(prisma, { runId: run.runId!, apply: true });
    expect(await commercial()).toEqual(before);
  });
});
