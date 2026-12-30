import {
  FulfillmentType,
  Prisma,
  ProductClassificationSource,
  ProductPriceCurrency,
  ProductSpectrum,
  ProductType,
  SubaccountType,
} from '@prisma/client';
import { ExchangeRateService } from '../common/exchange-rate/exchange-rate.service';
import { PrismaService } from '../common/prisma/prisma.service';
import {
  ListProductsDto,
  ProductAdminStatusDto,
  ProductSpectrumFilterDto,
} from '../modules/products/products.dto';
import { ProductsService } from '../modules/products/products.service';
import { createPrisma, createSubaccount, quietLogs, resetDatabase } from './harness';

/**
 * Paridade de leitura do catálogo contra PostgreSQL real.
 *
 * A leitura do catálogo foi reescrita para custar menos idas ao banco (resumo e filtros em uma
 * instrução; fornecedor e fitocanabinoides em duas consultas paralelas; ordenação por preço
 * sobre uma projeção leve). O contrato não pode mudar: `summary`, `facets`, `pagination` e
 * `data` precisam ser idênticos aos da implementação anterior.
 *
 * O oráculo é a implementação ANTERIOR (consultas Prisma com `include`, contagens separadas e
 * ordenação em memória da lista completa), reproduzida abaixo em `LegacyCatalogReference` sem
 * alteração de lógica. Os dois lados leem o mesmo banco e as respostas são comparadas por
 * igualdade profunda, num catálogo montado para exercitar todos os ramos da elegibilidade.
 */

const QUOTE = {
  pair: 'USD-BRL' as const,
  rate: new Prisma.Decimal('5.4321'),
  marketRate: new Prisma.Decimal('5.2739'),
  markup: new Prisma.Decimal('0.03'),
  quotedAt: new Date('2026-12-01T12:00:00Z'),
  source: 'TEST',
};

const PHYTOCANNABINOID_INCLUDE = {
  include: { phytocannabinoid: { select: { id: true, name: true, fullName: true } } },
} as const;

/** Implementação anterior das leituras do catálogo (referência de paridade). */
class LegacyCatalogReference {
  constructor(private readonly prisma: PrismaService, private readonly current: ProductsService) {}

  // Auxiliares que não mudaram na reescrita: filtro da listagem, decoração e cotação.
  private get helpers() {
    return this.current as unknown as {
      listWhere(query: ListProductsDto): Prisma.ProductWhereInput;
      eligibleWhere(): Prisma.ProductWhereInput;
      supplierSelect(): Prisma.SubaccountSelect;
      decorate(product: unknown, quote: unknown): Record<string, unknown>;
      quoteForProducts(products: unknown[]): Promise<typeof QUOTE | null>;
    };
  }

  async findAll(query: ListProductsDto) {
    const { page = 1, limit = 20 } = query;
    const skip = (page - 1) * limit;
    const where = this.helpers.listWhere(query);

    const direction = query.sortDirection === 'desc' ? 'desc' : 'asc';
    const priceSort = query.sortBy === 'price';
    const [data, total] = await Promise.all([
      this.prisma.product.findMany({
        where,
        ...(priceSort ? {} : { skip, take: limit }),
        orderBy: [
          (priceSort ? { name: 'asc' } : { [query.sortBy || 'name']: direction }) as Prisma.ProductOrderByWithRelationInput,
          { id: 'asc' },
        ],
        include: { supplier: { select: this.helpers.supplierSelect() }, phytocannabinoids: PHYTOCANNABINOID_INCLUDE },
      }),
      this.prisma.product.count({ where }),
    ]);
    const quote = await this.helpers.quoteForProducts(data);
    const sorted = priceSort ? [...data].sort((a, b) => {
      const price = (p: typeof a): Prisma.Decimal | null => p.priceCurrency === ProductPriceCurrency.BRL
        ? p.defaultPrice : quote ? p.defaultPrice.mul(quote.rate) : null;
      const x = price(a), y = price(b);
      if (!x || !y) return !x && !y ? a.id.localeCompare(b.id) : x ? -1 : 1;
      const comparison = x.comparedTo(y);
      return comparison === 0 ? a.id.localeCompare(b.id) : direction === 'desc' ? -comparison : comparison;
    }) : data;
    const pageRows = priceSort ? sorted.slice(skip, skip + limit) : sorted;

    return {
      data: pageRows.map(product => this.helpers.decorate(product, quote)),
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit),
    };
  }

  async catalogSummary(eligibleOnly = false) {
    const eligible = this.helpers.eligibleWhere();
    const visible: Prisma.ProductWhereInput = eligibleOnly ? { active: true, AND: [eligible] } : {};
    const [total, available, national, international, pending, inactive, withoutImage, withoutCoa, suppliers, recent] = await Promise.all([
      this.prisma.product.count({ where: visible }),
      this.prisma.product.count({ where: { AND: [visible, { active: true }, eligible] } }),
      this.prisma.product.count({ where: { AND: [visible, { supplier: { is: { fulfillmentType: FulfillmentType.NATIONAL } } }] } }),
      this.prisma.product.count({ where: { AND: [visible, { supplier: { is: { fulfillmentType: FulfillmentType.INTERNATIONAL } } }] } }),
      eligibleOnly ? Promise.resolve(0) : this.prisma.product.count({ where: { active: true, NOT: eligible } }),
      eligibleOnly ? Promise.resolve(0) : this.prisma.product.count({ where: { active: false } }),
      this.prisma.product.count({ where: { AND: [visible, { imageUrl: null }] } }),
      this.prisma.product.count({ where: { AND: [visible, { coaUrl: null }] } }),
      this.prisma.product.groupBy({ by: ['supplierSubaccountId'], where: { AND: [visible, { supplierSubaccountId: { not: null } }] } }),
      this.prisma.product.count({ where: { AND: [visible, { createdAt: { gte: new Date(Date.now() - 30 * 86400000) } }] } }),
    ]);
    return { total, available, national, international, pending, inactive, withoutImage, withoutCoa, suppliers: suppliers.length, recent };
  }

  async catalogFacets(eligibleOnly = false) {
    const where: Prisma.ProductWhereInput = eligibleOnly ? { active: true, AND: [this.helpers.eligibleWhere()] } : {};
    const [brands, suppliers, phytocannabinoids, spectra] = await Promise.all([
      this.prisma.product.findMany({
        where: { AND: [where, { brand: { not: null } }] }, distinct: ['brand'], select: { brand: true },
      }),
      this.prisma.product.findMany({
        where: { AND: [where, { supplierSubaccountId: { not: null } }] },
        distinct: ['supplierSubaccountId'],
        select: { supplier: { select: { id: true, name: true } } },
      }),
      this.prisma.phytocannabinoid.findMany({
        where: { products: { some: { product: where } } },
        select: { id: true, name: true, fullName: true, _count: { select: { products: { where: { product: where } } } } },
        orderBy: { name: 'asc' },
      }),
      this.prisma.product.groupBy({ by: ['spectrum'], where, _count: { _all: true } }),
    ]);
    const spectrumCount = new Map(spectra.map(row => [row.spectrum ?? ProductSpectrumFilterDto.UNKNOWN, row._count._all]));
    return {
      brands: brands.map(p => p.brand).filter((v): v is string => Boolean(v)).sort((a, b) => a.localeCompare(b, 'pt-BR')),
      suppliers: suppliers.flatMap(p => p.supplier ? [{ id: p.supplier.id, name: p.supplier.name }] : [])
        .sort((a, b) => a.name.localeCompare(b.name, 'pt-BR')),
      phytocannabinoids: phytocannabinoids
        .map(item => ({ id: item.id, name: item.name, fullName: item.fullName, count: item._count.products }))
        .sort((a, b) => a.name.localeCompare(b.name, 'pt-BR')),
      spectra: Object.values(ProductSpectrumFilterDto)
        .map(value => ({ value, count: spectrumCount.get(value) ?? 0 })),
    };
  }

  async findOneDecorated(id: string) {
    const product = await this.prisma.product.findUnique({
      where: { id },
      include: { supplier: { select: this.helpers.supplierSelect() }, phytocannabinoids: PHYTOCANNABINOID_INCLUDE },
    });
    if (!product) return null;
    return this.helpers.decorate(product, await this.helpers.quoteForProducts([product]));
  }
}

/** Decimal/Date viram texto: compara o que de fato sai no JSON da API. */
const wire = <T>(value: T): unknown => JSON.parse(JSON.stringify(value));

const listQuery = (query: Partial<ListProductsDto>) => Object.assign(new ListProductsDto(), query);

let prisma: PrismaService;
let service: ProductsService;
let legacy: LegacyCatalogReference;
let tryGetUsdBrlQuote: jest.Mock;
let phytoIds: string[];
let suppliers: Record<string, { id: string } | null>;
let productIds: string[];

beforeAll(async () => {
  quietLogs();
  prisma = createPrisma();
  await resetDatabase(prisma);

  tryGetUsdBrlQuote = jest.fn().mockResolvedValue(QUOTE);
  service = new ProductsService(prisma, { tryGetUsdBrlQuote } as unknown as ExchangeRateService);
  legacy = new LegacyCatalogReference(prisma, service);

  const phyto = await prisma.phytocannabinoid.findMany({ orderBy: { name: 'asc' }, take: 6, select: { id: true } });
  phytoIds = phyto.map(item => item.id);
  expect(phytoIds.length).toBeGreaterThanOrEqual(4);

  // Um fornecedor para cada ramo da regra de elegibilidade (e `null` = produto sem fornecedor).
  suppliers = {
    nationalOk: await createSubaccount(prisma, 'wal-nat-ok', {
      name: 'Érica Nacional', type: SubaccountType.SUPPLIER, fulfillmentType: FulfillmentType.NATIONAL,
    }),
    internationalOk: await createSubaccount(prisma, 'wal-int-ok', {
      name: 'alfa Importados', type: SubaccountType.SUPPLIER, fulfillmentType: FulfillmentType.INTERNATIONAL,
    }),
    inactive: await createSubaccount(prisma, 'wal-inactive', {
      name: 'Zeta Inativo', type: SubaccountType.SUPPLIER, fulfillmentType: FulfillmentType.NATIONAL, active: false,
    }),
    deleted: await createSubaccount(prisma, 'wal-deleted', {
      name: 'Beta Excluído', type: SubaccountType.SUPPLIER, fulfillmentType: FulfillmentType.INTERNATIONAL,
      deletedAt: new Date('2026-11-01T00:00:00Z'),
    }),
    noWallet: await createSubaccount(prisma, 'placeholder', {
      name: 'Gama Sem Wallet', type: SubaccountType.SUPPLIER, fulfillmentType: FulfillmentType.NATIONAL, walletId: null,
    }),
    noFulfillment: await createSubaccount(prisma, 'wal-no-fulfillment', {
      name: 'Delta Sem Modalidade', type: SubaccountType.SUPPLIER, fulfillmentType: null,
    }),
    doctor: await createSubaccount(prisma, 'wal-doctor', { name: 'Médico (não fornecedor)', type: SubaccountType.DOCTOR }),
    none: null,
  };

  const brands = ['Alma Lab', 'alma lab', 'Érica Botânica', 'Zen', null];
  const spectra = [ProductSpectrum.FULL_SPECTRUM, ProductSpectrum.BROAD_SPECTRUM, ProductSpectrum.ISOLATE, null];
  // Preços repetidos (inclusive entre moedas, após a conversão) forçam o desempate por id.
  const prices = ['10.00', '54.32', '10.00', '99.90', '1.00', '543.21'];
  const now = Date.now();
  productIds = [];
  let n = 0;
  for (const supplier of Object.values(suppliers)) {
    for (const priceCurrency of [ProductPriceCurrency.BRL, ProductPriceCurrency.USD]) {
      for (const productType of [ProductType.OIL, null]) {
        for (const active of [true, false]) {
          n += 1;
          const created = await prisma.product.create({
            data: {
              name: `Produto ${String(n % 7).padStart(2, '0')} ${n % 3 === 0 ? 'CBD' : 'óleo'} ${n}`,
              sku: n % 4 === 0 ? null : `PAR-${n}`,
              description: n % 5 === 0 ? null : `Descrição ${n}`,
              brand: brands[n % brands.length],
              imageUrl: n % 3 === 0 ? `https://example.test/img/${n}.png` : null,
              coaUrl: n % 4 === 1 ? `https://example.test/coa/${n}.pdf` : null,
              supplierSubaccountId: supplier?.id ?? null,
              defaultPrice: prices[n % prices.length],
              priceCurrency,
              productType,
              spectrum: spectra[n % spectra.length],
              active,
              createdAt: new Date(now - (n % 2 === 0 ? 5 : 45) * 86400000 - n * 1000),
            },
          });
          productIds.push(created.id);
          const links = phytoIds.filter((_id, index) => (n + index) % 3 === 0);
          if (links.length) {
            await prisma.productPhytocannabinoid.createMany({
              data: links.map((phytocannabinoidId, index) => ({
                productId: created.id,
                phytocannabinoidId,
                source: index % 2 === 0 ? ProductClassificationSource.AUTO : ProductClassificationSource.MANUAL,
              })),
            });
          }
        }
      }
    }
  }
});

afterAll(async () => {
  await resetDatabase(prisma);
  await prisma.$disconnect();
});

beforeEach(() => {
  tryGetUsdBrlQuote.mockReset().mockResolvedValue(QUOTE);
});

describe.each([[false], [true]])('resumo e filtros (eligibleOnly=%s)', eligibleOnly => {
  it('catalogOverview devolve exatamente o summary e as facets da implementação anterior', async () => {
    const [overview, summary, facets] = await Promise.all([
      service.catalogOverview(eligibleOnly),
      legacy.catalogSummary(eligibleOnly),
      legacy.catalogFacets(eligibleOnly),
    ]);
    expect(overview.summary).toEqual(summary);
    expect(overview.facets).toEqual(facets);
    // Os tipos também precisam ser os mesmos no JSON (números, não texto).
    for (const value of Object.values(overview.summary)) expect(typeof value).toBe('number');
    for (const item of overview.facets.phytocannabinoids) expect(typeof item.count).toBe('number');
  });

  it('catalogSummary e catalogFacets continuam disponíveis e coerentes com o overview', async () => {
    const overview = await service.catalogOverview(eligibleOnly);
    expect(await service.catalogSummary(eligibleOnly)).toEqual(overview.summary);
    expect(await service.catalogFacets(eligibleOnly)).toEqual(overview.facets);
  });
});

it('o catálogo de teste cobre todos os ramos (há produtos visíveis, pendentes e inativos)', async () => {
  const all = (await service.catalogOverview(false)).summary;
  const restricted = (await service.catalogOverview(true)).summary;
  expect(all.total).toBe(productIds.length);
  expect(restricted.total).toBeGreaterThan(0);
  expect(restricted.total).toBeLessThan(all.total);
  expect(all.pending).toBeGreaterThan(0);
  expect(all.inactive).toBeGreaterThan(0);
  expect(restricted.total).toBe(all.available);
  expect(restricted.pending).toBe(0);
  expect(restricted.inactive).toBe(0);
});

const sortings: Array<Partial<ListProductsDto>> = [
  {},
  { sortBy: 'name', sortDirection: 'desc' },
  { sortBy: 'createdAt', sortDirection: 'desc' },
  { sortBy: 'updatedAt', sortDirection: 'asc' },
  { sortBy: 'price', sortDirection: 'asc' },
  { sortBy: 'price', sortDirection: 'desc' },
];

const filters = (): Array<Partial<ListProductsDto>> => [
  {},
  { eligible: true, active: true },
  { eligible: true },
  { active: false },
  { status: ProductAdminStatusDto.ACTIVE },
  { status: ProductAdminStatusDto.INACTIVE },
  { status: ProductAdminStatusDto.PENDING },
  { search: 'cbd' },
  { search: 'PAR-1' },
  { search: 'érica' },
  { brand: 'Alma Lab' },
  { hasImage: true },
  { hasCoa: false },
  { productType: 'OIL' as ListProductsDto['productType'] },
  { fulfillmentType: 'INTERNATIONAL' as ListProductsDto['fulfillmentType'] },
  { supplierSubaccountId: suppliers.internationalOk!.id },
  { spectrum: ProductSpectrumFilterDto.UNKNOWN },
  { spectrum: ProductSpectrumFilterDto.FULL_SPECTRUM, eligible: true, active: true },
  { phytocannabinoidIds: [phytoIds[0]] },
  { phytocannabinoidIds: [phytoIds[0], phytoIds[3]], phytocannabinoidMode: 'all' },
  { phytocannabinoidIds: [phytoIds[1], phytoIds[2]], phytocannabinoidMode: 'any', eligible: true, active: true },
  { search: 'nenhum-produto-com-este-texto' },
];

describe.each([[true], [false]])('listagem (cotação disponível=%s)', quoteAvailable => {
  beforeEach(() => {
    tryGetUsdBrlQuote.mockReset().mockResolvedValue(quoteAvailable ? QUOTE : null);
  });

  it('findAll devolve as mesmas páginas, na mesma ordem, para todas as combinações', async () => {
    let compared = 0;
    for (const filter of filters()) {
      for (const sorting of sortings) {
        for (const limit of [7, 200]) {
          const first = await legacy.findAll(listQuery({ ...filter, ...sorting, page: 1, limit }));
          const lastPage = Math.max(1, first.totalPages);
          // Primeira, do meio, última e uma além do fim.
          const pages = [...new Set([1, Math.ceil(lastPage / 2), lastPage, lastPage + 1])];
          for (const page of pages) {
            const query = { ...filter, ...sorting, page, limit };
            const [actual, expected] = await Promise.all([
              service.findAll(listQuery(query)),
              legacy.findAll(listQuery(query)),
            ]);
            try {
              expect(wire(actual)).toEqual(wire(expected));
            } catch (error) {
              throw new Error(`Divergência em ${JSON.stringify(query)}: ${(error as Error).message}`);
            }
            compared += 1;
          }
        }
      }
    }
    expect(compared).toBeGreaterThan(400);
  });

  it('a ordenação por preço percorre o catálogo inteiro sem repetir nem omitir produto', async () => {
    for (const sortDirection of ['asc', 'desc'] as const) {
      const seen: string[] = [];
      const total = (await service.findAll(listQuery({ sortBy: 'price', sortDirection, limit: 9 }))).total;
      for (let page = 1; page <= Math.ceil(total / 9); page += 1) {
        const result = await service.findAll(listQuery({ sortBy: 'price', sortDirection, page, limit: 9 }));
        seen.push(...result.data.map(item => item.id));
      }
      expect(seen).toHaveLength(productIds.length);
      expect(new Set(seen).size).toBe(productIds.length);
      const reference = await legacy.findAll(listQuery({ sortBy: 'price', sortDirection, limit: 200 }));
      expect(seen).toEqual(reference.data.map(item => item.id as string));
    }
  });

  it('findOne devolve o mesmo produto decorado (fornecedor, fitocanabinoides, preço em BRL)', async () => {
    for (const id of productIds) {
      const { spectrumDetection, ...actual } = await service.findOne(id);
      expect(spectrumDetection).toEqual(expect.objectContaining({ status: expect.any(String) }));
      expect(wire(actual)).toEqual(wire(await legacy.findOneDecorated(id)));
    }
  });
});

it('produto inexistente continua respondendo 404', async () => {
  await expect(service.findOne('00000000-0000-4000-8000-00000000dead')).rejects.toThrow('Produto não encontrado');
});
