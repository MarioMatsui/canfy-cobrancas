import { BadRequestException } from '@nestjs/common';
import {
  FulfillmentType,
  Prisma,
  ProductPriceCurrency,
  ProductType,
  SubaccountType,
} from '@prisma/client';
import { PrismaService } from '../../../common/prisma/prisma.service';
import { ExchangeRateService } from '../../../common/exchange-rate/exchange-rate.service';
import { ProductsService } from '../products.service';

describe('ProductsService', () => {
  let service: ProductsService;
  let prisma: any;
  // O serviço carrega fornecedor e fitocanabinoides em consultas próprias (não mais via
  // `include`). As fixtures registram aqui o que o banco devolveria nessas consultas.
  let suppliersById: Map<string, any>;
  let linksByProductId: Map<string, any[]>;

  const supplier = (overrides: Record<string, unknown> = {}) => ({
    id: '11111111-1111-4111-8111-111111111111',
    name: 'Fornecedor A',
    type: SubaccountType.SUPPLIER,
    active: true,
    deletedAt: null,
    walletId: 'wallet-1',
    fulfillmentType: FulfillmentType.INTERNATIONAL,
    ...overrides,
  });

  const product = (overrides: Record<string, unknown> = {}) => {
    const row = productRow(overrides) as any;
    if (row.supplier) suppliersById.set(row.supplier.id, row.supplier);
    linksByProductId.set(
      row.id,
      (row.phytocannabinoids ?? []).map((link: any) => ({
        productId: row.id,
        source: link.source ?? 'MANUAL',
        id: link.phytocannabinoid.id,
        name: link.phytocannabinoid.name,
        fullName: link.phytocannabinoid.fullName,
      })),
    );
    return row;
  };

  const productRow = (overrides: Record<string, unknown> = {}) => ({
    id: '22222222-2222-4222-8222-222222222222',
    name: 'Óleo CBD',
    sku: 'CBD-01',
    description: null,
    productType: ProductType.OIL,
    supplierSubaccountId: '11111111-1111-4111-8111-111111111111',
    defaultPrice: new Prisma.Decimal(99.9),
    priceCurrency: ProductPriceCurrency.USD,
    weightKg: null,
    heightCm: null,
    widthCm: null,
    lengthCm: null,
    fulfillmentType: FulfillmentType.NATIONAL,
    spectrum: null,
    spectrumSource: 'AUTO',
    active: true,
    createdAt: new Date(),
    updatedAt: new Date(),
    supplier: supplier(),
    ...overrides,
  });

  beforeEach(() => {
    suppliersById = new Map();
    linksByProductId = new Map();
    prisma = {
      product: {
        findMany: jest.fn(),
        count: jest.fn(),
        findUnique: jest.fn(),
        findFirst: jest.fn(),
        create: jest.fn(),
        update: jest.fn(),
        delete: jest.fn(),
      },
      subaccount: {
        findFirst: jest.fn(),
        findMany: jest.fn(async ({ where }: any) =>
          (where.id.in as string[]).flatMap(id => suppliersById.get(id) ?? [])),
      },
      phytocannabinoid: {
        findMany: jest.fn().mockResolvedValue([]),
        createMany: jest.fn(),
      },
      productPhytocannabinoid: {
        findMany: jest.fn().mockResolvedValue([]),
        deleteMany: jest.fn(),
        createMany: jest.fn(),
        updateMany: jest.fn(),
      },
      productPhytocannabinoidSuppression: {
        findMany: jest.fn().mockResolvedValue([]),
        deleteMany: jest.fn(),
        createMany: jest.fn(),
      },
      // Bloqueio da linha do produto (SELECT ... FOR UPDATE) no início de cada salvamento.
      // A outra consulta crua é a leitura das associações de fitocanabinoides (Prisma.sql).
      $queryRaw: jest.fn(async (query: any) => {
        if (Array.isArray(query)) return [{ id: 'product-1' }];
        expect(query.sql).toContain('FROM "product_phytocannabinoids"');
        return (query.values as string[]).flatMap(id => linksByProductId.get(id) ?? []);
      }),
      $transaction: jest.fn((fn: (tx: any) => Promise<any>) => fn(prisma)),
    };
    service = new ProductsService(
      prisma as PrismaService,
      {
        tryGetUsdBrlQuote: jest.fn().mockResolvedValue({
          pair: 'USD-BRL',
          rate: new Prisma.Decimal('5.30'),
          quotedAt: new Date('2026-10-02T03:00:00Z'),
          source: 'AWESOME_API',
        }),
        getUsdBrlQuote: jest.fn(),
      } as unknown as ExchangeRateService,
    );
  });

  it('lista catálogo com elegibilidade derivada pelo fornecedor atual', async () => {
    prisma.product.findMany.mockResolvedValue([product()]);
    prisma.product.count.mockResolvedValue(1);

    const result = await service.findAll({ page: 1, limit: 20 });

    expect(result.data[0]).toEqual(
      expect.objectContaining({
        eligible: true,
        eligibilityIssues: [],
      }),
    );
  });

  it('marca produto legado sem productType como configuração pendente', async () => {
    prisma.product.findMany.mockResolvedValue([product({ productType: null })]);
    prisma.product.count.mockResolvedValue(1);

    const result = await service.findAll({});

    expect(result.data[0].eligible).toBe(false);
    expect(result.data[0].eligibilityIssues).toContain('Tipo não configurado');
  });

  it('cria produto somente com fornecedor elegível e não usa Product.fulfillmentType como entrada', async () => {
    prisma.subaccount.findFirst.mockResolvedValue(supplier());
    prisma.product.findFirst.mockResolvedValue(null);
    prisma.product.create.mockResolvedValue(product());
    prisma.product.findUnique.mockResolvedValue(product());

    const result = await service.create({
      name: ' Óleo CBD ',
      sku: ' CBD-01 ',
      productType: 'OIL' as any,
      supplierSubaccountId: '11111111-1111-4111-8111-111111111111',
      defaultPrice: 399.9,
      active: true,
    });

    expect(prisma.product.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        name: 'Óleo CBD',
        sku: 'CBD-01',
        productType: ProductType.OIL,
        supplierSubaccountId: '11111111-1111-4111-8111-111111111111',
        priceCurrency: ProductPriceCurrency.USD,
      }),
    });
    expect(result.eligible).toBe(true);
  });

  it('converte o preço USD para BRL na resposta sem alterar o valor-base salvo', async () => {
    prisma.product.findMany.mockResolvedValue([product()]);
    prisma.product.count.mockResolvedValue(1);

    const result = await service.findAll({});

    expect(result.data[0].defaultPrice.toString()).toBe('99.9');
    expect(result.data[0].priceCurrency).toBe(ProductPriceCurrency.USD);
    expect(result.data[0].priceBrl).toBe('529.47');
    expect(result.data[0].exchangeRate).toBe('5.3');
  });

  it('mantém produto internacional legado em BRL como pendente até o preço ser informado em USD', async () => {
    prisma.product.findMany.mockResolvedValue([
      product({ priceCurrency: ProductPriceCurrency.BRL }),
    ]);
    prisma.product.count.mockResolvedValue(1);

    const result = await service.findAll({});

    expect(result.data[0].eligible).toBe(false);
    expect(result.data[0].eligibilityIssues).toContain(
      'Preço do produto importado precisa ser informado em USD',
    );
  });

  it.each([
    ['não SUPPLIER', { type: SubaccountType.DOCTOR }],
    ['inativo', { active: false }],
    ['excluído', { deletedAt: new Date() }],
    ['sem wallet', { walletId: null }],
    ['sem modalidade', { fulfillmentType: null }],
  ])('rejeita fornecedor %s', async (_label, overrides) => {
    prisma.subaccount.findFirst.mockResolvedValue(supplier(overrides));
    prisma.product.findFirst.mockResolvedValue(null);

    await expect(
      service.create({
        name: 'Óleo CBD',
        productType: 'OIL' as any,
        supplierSubaccountId: '11111111-1111-4111-8111-111111111111',
        defaultPrice: 399.9,
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('trata SKU duplicado com mensagem de domínio', async () => {
    prisma.subaccount.findFirst.mockResolvedValue(supplier());
    prisma.product.findFirst.mockResolvedValue({ id: 'other-product' });

    await expect(
      service.create({
        name: 'Óleo CBD',
        sku: 'CBD-01',
        productType: 'OIL' as any,
        supplierSubaccountId: '11111111-1111-4111-8111-111111111111',
        defaultPrice: 399.9,
      }),
    ).rejects.toThrow('Já existe um produto utilizando este SKU.');
  });

  it('não exclui produto com histórico em ChargeItem', async () => {
    prisma.product.findUnique.mockResolvedValue({
      id: '22222222-2222-4222-8222-222222222222',
      name: 'Óleo CBD',
      _count: { chargeItems: 1 },
    });

    await expect(
      service.remove('22222222-2222-4222-8222-222222222222'),
    ).rejects.toThrow('possui histórico de cobranças');

    expect(prisma.product.delete).not.toHaveBeenCalled();
  });

  it('filtro eligible exige productType e fornecedor operacional', async () => {
    prisma.product.findMany.mockResolvedValue([]);
    prisma.product.count.mockResolvedValue(0);

    await service.findAll({ eligible: true });

    const where = prisma.product.findMany.mock.calls[0][0].where;
    expect(where.AND).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          productType: { not: null },
          supplierSubaccountId: { not: null },
          supplier: {
            is: expect.objectContaining({
              type: SubaccountType.SUPPLIER,
              active: true,
              deletedAt: null,
              walletId: { not: null },
              fulfillmentType: { not: null },
            }),
          },
        }),
      ]),
    );
  });

  it('retorna opções globais ordenadas, incluindo busca por nome completo', async () => {
    prisma.phytocannabinoid.findMany.mockResolvedValue([{ id: 'cbd', name: 'CBD', fullName: 'Canabidiol' }]);
    const result = await service.listPhytocannabinoids('cana');
    expect(result[0].name).toBe('CBD');
    expect(prisma.phytocannabinoid.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { OR: [
          { name: { contains: 'cana', mode: 'insensitive' } },
          { fullName: { contains: 'cana', mode: 'insensitive' } },
        ] },
        orderBy: { name: 'asc' },
      }),
    );
  });

  it('cria produto com múltiplos fitocanabinoides dentro de transação', async () => {
    const ids = [
      '33333333-3333-4333-8333-333333333331',
      '33333333-3333-4333-8333-333333333332',
      '33333333-3333-4333-8333-333333333333',
    ];
    prisma.subaccount.findFirst.mockResolvedValue(supplier());
    prisma.phytocannabinoid.findMany.mockResolvedValue(ids.map(id => ({ id })));
    prisma.product.create.mockResolvedValue(product());
    prisma.product.findUnique.mockResolvedValue(product({
      phytocannabinoids: ids.map((id, i) => ({ phytocannabinoid: {
        id, name: ['CBD', 'CBG', 'CBN'][i], fullName: null,
      } })),
    }));

    const result = await service.create({
      name: 'Óleo com 3 componentes',
      productType: 'OIL' as any,
      supplierSubaccountId: supplier().id,
      defaultPrice: 55,
      phytocannabinoids: ids.map(id => ({ id })),
    });

    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(prisma.productPhytocannabinoid.createMany).toHaveBeenCalledWith({
      data: ids.map(phytocannabinoidId => ({ productId: product().id, phytocannabinoidId, source: 'MANUAL' })),
      skipDuplicates: true,
    });
    expect(result.phytocannabinoids.map((item: any) => item.name)).toEqual(['CBD', 'CBG', 'CBN']);
  });

  it('normaliza novo termo, cria de forma idempotente e o associa ao produto', async () => {
    const id = '44444444-4444-4444-8444-444444444444';
    prisma.subaccount.findFirst.mockResolvedValue(supplier());
    prisma.phytocannabinoid.findMany
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ id, normalizedName: 'cbl' }]);
    prisma.phytocannabinoid.createMany.mockResolvedValue({ count: 1 });
    prisma.product.create.mockResolvedValue(product());
    prisma.product.findUnique.mockResolvedValue(product());

    await service.create({
      name: 'Óleo novo',
      productType: 'OIL' as any,
      supplierSubaccountId: supplier().id,
      defaultPrice: 60,
      phytocannabinoids: [{ name: '  CBL   ' }],
    });

    expect(prisma.phytocannabinoid.createMany).toHaveBeenCalledWith({
      data: [{ normalizedName: 'cbl', name: 'CBL', isDefault: false }],
      skipDuplicates: true,
    });
    expect(prisma.productPhytocannabinoid.createMany).toHaveBeenCalledWith({
      data: [{ productId: product().id, phytocannabinoidId: id, source: 'MANUAL' }],
      skipDuplicates: true,
    });
  });

  it('reutiliza termo que corresponde ao nome completo oficial', async () => {
    const id = '33333333-3333-4333-8333-333333333331';
    prisma.subaccount.findFirst.mockResolvedValue(supplier());
    prisma.phytocannabinoid.findMany.mockResolvedValueOnce([
      { id, normalizedName: 'cbd', fullName: 'Canabidiol' },
    ]);
    prisma.product.create.mockResolvedValue(product());
    prisma.product.findUnique.mockResolvedValue(product());

    await service.create({
      name: 'Óleo',
      productType: 'OIL' as any,
      supplierSubaccountId: supplier().id,
      defaultPrice: 99,
      phytocannabinoids: [{ name: 'canabidiol' }],
    });

    expect(prisma.phytocannabinoid.createMany).not.toHaveBeenCalled();
    expect(prisma.productPhytocannabinoid.createMany).toHaveBeenCalledWith({
      data: [{ productId: product().id, phytocannabinoidId: id, source: 'MANUAL' }],
      skipDuplicates: true,
    });
  });

  it('PATCH sem fitocanabinoides não modifica relações existentes', async () => {
    prisma.product.findUnique.mockResolvedValue(product());
    prisma.subaccount.findFirst.mockResolvedValue(supplier());
    prisma.product.update.mockResolvedValue(product());
    prisma.productPhytocannabinoid.findMany.mockResolvedValue([
      { phytocannabinoidId: '33333333-3333-4333-8333-333333333331', source: 'MANUAL' },
    ]);

    await service.update(product().id, { brand: 'Nova marca' });

    expect(prisma.product.update.mock.calls[0][0].data).not.toHaveProperty('phytocannabinoids');
    expect(prisma.productPhytocannabinoid.deleteMany).not.toHaveBeenCalled();
    expect(prisma.productPhytocannabinoid.createMany).not.toHaveBeenCalled();
    expect(prisma.productPhytocannabinoidSuppression.createMany).not.toHaveBeenCalled();
  });

  it('PATCH com lista vazia remove as associações existentes', async () => {
    const id = '33333333-3333-4333-8333-333333333331';
    prisma.product.findUnique.mockResolvedValue(product());
    prisma.product.update.mockResolvedValue(product());
    prisma.productPhytocannabinoid.findMany.mockResolvedValue([{ phytocannabinoidId: id }]);

    await service.update(product().id, { phytocannabinoids: [] });

    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(prisma.productPhytocannabinoid.deleteMany).toHaveBeenCalledWith({
      where: { productId: product().id, phytocannabinoidId: { in: [id] } },
    });
    expect(prisma.productPhytocannabinoid.createMany).not.toHaveBeenCalled();
    // A retirada é deliberada: a identificação automática não associa de novo.
    expect(prisma.productPhytocannabinoidSuppression.createMany).toHaveBeenCalledWith({
      data: [{ productId: product().id, phytocannabinoidId: id }],
      skipDuplicates: true,
    });
  });

  it('rejeita UUID inexistente e tags repetidas sem persistir o produto', async () => {
    prisma.subaccount.findFirst.mockResolvedValue(supplier());
    prisma.phytocannabinoid.findMany.mockResolvedValue([]);
    await expect(service.create({
      name: 'Teste',
      productType: 'OIL' as any,
      supplierSubaccountId: supplier().id,
      defaultPrice: 50,
      phytocannabinoids: [{ id: '55555555-5555-4555-8555-555555555555' }],
    })).rejects.toThrow('não existem');
    expect(prisma.product.create).not.toHaveBeenCalled();

    await expect(service.create({
      name: 'Teste',
      productType: 'OIL' as any,
      supplierSubaccountId: supplier().id,
      defaultPrice: 50,
      phytocannabinoids: [{ name: 'CBD' }, { name: 'cbd' }],
    })).rejects.toBeInstanceOf(BadRequestException);
    expect(prisma.product.create).not.toHaveBeenCalled();
  });

  it('filtra por qualquer um e por todos no banco antes da paginação', async () => {
    prisma.product.findMany.mockResolvedValue([]);
    prisma.product.count.mockResolvedValue(0);
    const ids = [
      '33333333-3333-4333-8333-333333333331',
      '33333333-3333-4333-8333-333333333332',
    ];

    await service.findAll({ phytocannabinoidIds: ids, phytocannabinoidMode: 'any' });
    expect(prisma.product.findMany.mock.calls[0][0].where.AND).toContainEqual({
      phytocannabinoids: { some: { phytocannabinoidId: { in: ids } } },
    });
    await service.findAll({ phytocannabinoidIds: ids, phytocannabinoidMode: 'all' });
    expect(prisma.product.count.mock.calls[1][0].where.AND).toEqual(expect.arrayContaining(
      ids.map(phytocannabinoidId => ({
        phytocannabinoids: { some: { phytocannabinoidId } },
      })),
    ));
  });

  it('permite alterar apenas fitocanabinoides em produto legado sem tocar no fornecedor ou no preço', async () => {
    const legacy = product({ supplierSubaccountId: null, supplier: null, productType: null });
    prisma.product.findUnique.mockResolvedValue(legacy);
    prisma.product.update.mockResolvedValue(legacy);

    await service.update(legacy.id, { phytocannabinoids: [] });

    expect(prisma.subaccount.findFirst).not.toHaveBeenCalled();
    expect(prisma.product.update).toHaveBeenCalledTimes(1);
    const { where, data } = prisma.product.update.mock.calls[0][0];
    expect(where).toEqual({ id: legacy.id });
    // Só metadados de classificação: nada de fornecedor, tipo, preço ou moeda.
    expect(Object.keys(data).sort()).toEqual(['spectrum', 'spectrumSource', 'updatedAt']);
    expect(prisma.productPhytocannabinoid.findMany).toHaveBeenCalledWith({
      where: { productId: legacy.id },
      select: { phytocannabinoidId: true, source: true },
    });
  });

  it('na edição mantém associações iguais e sincroniza somente a diferença', async () => {
    const cbd = '33333333-3333-4333-8333-333333333331';
    const cbg = '33333333-3333-4333-8333-333333333332';
    const thc = '33333333-3333-4333-8333-333333333333';
    prisma.product.findUnique.mockResolvedValue(product());
    prisma.product.update.mockResolvedValue(product());
    prisma.phytocannabinoid.findMany.mockResolvedValue([{id:cbd},{id:thc}]);
    prisma.productPhytocannabinoid.findMany.mockResolvedValue([
      {phytocannabinoidId:cbd}, {phytocannabinoidId:cbg},
    ]);

    await service.update(product().id, { phytocannabinoids: [{id:cbd},{id:thc}] });

    expect(prisma.productPhytocannabinoid.deleteMany).toHaveBeenCalledWith({
      where: { productId: product().id, phytocannabinoidId: { in: [cbg] } },
    });
    expect(prisma.productPhytocannabinoid.createMany).toHaveBeenCalledWith({
      data: [{ productId: product().id, phytocannabinoidId: thc, source: 'MANUAL' }],
      skipDuplicates: true,
    });
  });

  it('o salvamento bloqueia a linha do produto antes de ler o cadastro, e lê dentro da transação', async () => {
    prisma.product.findUnique.mockResolvedValue(product());
    await service.update('product-1', { phytocannabinoids: [] });
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    const lockOrder = prisma.$queryRaw.mock.invocationCallOrder[0];
    expect(String(prisma.$queryRaw.mock.calls[0][0].join('?'))).toMatch(/FROM "products" WHERE "id" = \? FOR UPDATE/);
    expect(prisma.$queryRaw.mock.calls[0][1]).toBe('product-1');
    expect(prisma.$transaction.mock.invocationCallOrder[0]).toBeLessThan(lockOrder);
    expect(lockOrder).toBeLessThan(prisma.product.findUnique.mock.invocationCallOrder[0]);
    expect(lockOrder).toBeLessThan(prisma.product.update.mock.invocationCallOrder[0]);
  });

  it('produto excluído por outra operação antes do bloqueio: 404 sem gravar', async () => {
    prisma.$queryRaw.mockResolvedValue([]);
    await expect(service.update('product-1', { name: 'Novo nome' })).rejects.toThrow('Produto não encontrado');
    expect(prisma.product.findUnique).not.toHaveBeenCalled();
    expect(prisma.product.update).not.toHaveBeenCalled();
  });

  describe('classificação automática de espectro e fitocanabinoides', () => {
    const CBD = '00000000-0000-4000-8000-000000000001';
    const THC = '00000000-0000-4000-8000-000000000002';
    const CBN = '00000000-0000-4000-8000-000000000004';
    const catalog = [
      { id: CBD, name: 'CBD', normalizedName: 'cbd', fullName: 'Canabidiol' },
      { id: THC, name: 'THC', normalizedName: 'thc', fullName: 'Tetrahidrocanabinol' },
      { id: CBN, name: 'CBN', normalizedName: 'cbn', fullName: 'Canabinol' },
    ];
    const input = (overrides: Record<string, unknown> = {}) => ({
      name: 'Alma Lab Broad Spectrum Sleep Oil 750mg CBN + 750mg CBD/30ml',
      description: 'Espectro: Broad Spectrum\n1 gota = 1,25 mg CBD + 1,25 mg CBN + 0,05 mg melatonina',
      productType: 'OIL' as any,
      supplierSubaccountId: supplier().id,
      defaultPrice: 60,
      ...overrides,
    });

    beforeEach(() => {
      prisma.subaccount.findFirst.mockResolvedValue(supplier());
      prisma.phytocannabinoid.findMany.mockResolvedValue(catalog);
      prisma.product.create.mockImplementation(async ({ data }: any) => product(data));
      prisma.product.findUnique.mockResolvedValue(product());
      prisma.product.update.mockResolvedValue(product());
    });

    it('ao criar, grava o espectro detectado como AUTO e associa os compostos declarados, sem alterar o texto', async () => {
      await service.create(input());

      const { data } = prisma.product.create.mock.calls[0][0];
      expect(data).toMatchObject({ spectrum: 'BROAD_SPECTRUM', spectrumSource: 'AUTO' });
      expect(data.name).toBe(input().name);
      expect(data.description).toBe(input().description);
      expect(prisma.productPhytocannabinoid.createMany).toHaveBeenCalledWith({
        data: [
          { productId: product().id, phytocannabinoidId: CBD, source: 'AUTO' },
          { productId: product().id, phytocannabinoidId: CBN, source: 'AUTO' },
        ],
        skipDuplicates: true,
      });
    });

    it('sem evidência não inventa espectro nem compostos', async () => {
      await service.create(input({ name: 'Canna River Calm Tincture 7500mg/60ml', description: null }));

      expect(prisma.product.create.mock.calls[0][0].data).toMatchObject({ spectrum: null, spectrumSource: 'AUTO' });
      expect(prisma.productPhytocannabinoid.createMany).not.toHaveBeenCalled();
    });

    it('espectro enviado é correção manual e não é recalculado em salvamentos seguintes', async () => {
      await service.create(input({ spectrum: 'FULL_SPECTRUM' }));
      expect(prisma.product.create.mock.calls[0][0].data).toMatchObject({
        spectrum: 'FULL_SPECTRUM', spectrumSource: 'MANUAL',
      });

      prisma.product.findUnique.mockResolvedValue(product({ spectrum: 'FULL_SPECTRUM', spectrumSource: 'MANUAL' }));
      await service.update(product().id, { name: 'Broad Spectrum Oil' });
      const { data } = prisma.product.update.mock.calls[0][0];
      expect(data).not.toHaveProperty('spectrum');
      expect(data).not.toHaveProperty('spectrumSource');
    });

    it('null explícito registra "não informado" como decisão manual', async () => {
      await service.update(product().id, { spectrum: null });
      expect(prisma.product.update.mock.calls[0][0].data).toMatchObject({ spectrum: null, spectrumSource: 'MANUAL' });
    });

    it('origem AUTO acompanha a alteração do nome; spectrumSource AUTO devolve à automação', async () => {
      await service.update(product().id, { name: 'Óleo CBD Full Spectrum 3000 mg' });
      expect(prisma.product.update.mock.calls[0][0].data).toMatchObject({
        spectrum: 'FULL_SPECTRUM', spectrumSource: 'AUTO',
      });

      prisma.product.update.mockClear();
      prisma.product.findUnique.mockResolvedValue(product({
        name: 'CBD Isolate 1000mg', spectrum: 'FULL_SPECTRUM', spectrumSource: 'MANUAL',
      }));
      await service.update(product().id, { spectrumSource: 'AUTO' as any });
      expect(prisma.product.update.mock.calls[0][0].data).toMatchObject({
        spectrum: 'ISOLATE', spectrumSource: 'AUTO',
      });
    });

    it('rejeita espectro manual junto com spectrumSource AUTO', async () => {
      await expect(service.update(product().id, { spectrum: 'ISOLATE' as any, spectrumSource: 'AUTO' as any }))
        .rejects.toBeInstanceOf(BadRequestException);
      expect(prisma.product.update).not.toHaveBeenCalled();
    });

    it('associação AUTO sai quando o texto deixa de citar o composto; a MANUAL permanece', async () => {
      prisma.product.findUnique.mockResolvedValue(product({ name: 'Óleo CBD + CBN' }));
      prisma.productPhytocannabinoid.findMany.mockResolvedValue([
        { phytocannabinoidId: CBD, source: 'AUTO' },
        { phytocannabinoidId: CBN, source: 'AUTO' },
        { phytocannabinoidId: THC, source: 'MANUAL' },
      ]);

      await service.update(product().id, { name: 'Óleo CBD' });

      expect(prisma.productPhytocannabinoid.deleteMany).toHaveBeenCalledWith({
        where: { productId: product().id, phytocannabinoidId: { in: [CBN] } },
      });
      expect(prisma.productPhytocannabinoid.createMany).not.toHaveBeenCalled();
    });

    it('composto retirado pelo administrador não volta, ainda que o nome o cite', async () => {
      prisma.product.findUnique.mockResolvedValue(product({ name: 'Óleo CBD + CBN' }));
      prisma.productPhytocannabinoid.findMany.mockResolvedValue([{ phytocannabinoidId: CBD, source: 'AUTO' }]);
      prisma.productPhytocannabinoidSuppression.findMany.mockResolvedValue([{ phytocannabinoidId: CBN }]);

      await service.update(product().id, { brand: 'Marca' });

      expect(prisma.productPhytocannabinoid.createMany).not.toHaveBeenCalled();
      expect(prisma.productPhytocannabinoid.deleteMany).not.toHaveBeenCalled();
    });

    it('"THC Free" no nome não associa THC', async () => {
      await service.create(input({ name: 'Broad Spectrum CBD Oil THC Free 3000mg', description: null }));
      expect(prisma.productPhytocannabinoid.createMany).toHaveBeenCalledWith({
        data: [{ productId: product().id, phytocannabinoidId: CBD, source: 'AUTO' }],
        skipDuplicates: true,
      });
    });

    it('filtra por espectro no banco; UNKNOWN corresponde a espectro nulo', async () => {
      prisma.product.findMany.mockResolvedValue([]);
      prisma.product.count.mockResolvedValue(0);

      await service.findAll({ spectrum: 'BROAD_SPECTRUM' as any });
      expect(prisma.product.findMany.mock.calls[0][0].where.AND).toContainEqual({ spectrum: 'BROAD_SPECTRUM' });
      expect(prisma.product.count.mock.calls[0][0].where.AND).toContainEqual({ spectrum: 'BROAD_SPECTRUM' });

      await service.findAll({ spectrum: 'UNKNOWN' as any });
      expect(prisma.product.findMany.mock.calls[1][0].where.AND).toContainEqual({ spectrum: null });
    });

    it('sem os novos parâmetros a consulta é a mesma de antes', async () => {
      prisma.product.findMany.mockResolvedValue([]);
      prisma.product.count.mockResolvedValue(0);
      await service.findAll({});
      expect(prisma.product.findMany.mock.calls[0][0].where).toEqual({});
    });
  });

});
