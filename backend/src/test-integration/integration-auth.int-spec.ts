import { randomUUID } from 'node:crypto';
import { PrismaService } from '../common/prisma/prisma.service';
import { IntegrationsService } from '../modules/integrations/integrations.service';
import { createPrisma, quietLogs } from './harness';

/**
 * Autenticação de chaves de integração contra PostgreSQL real.
 *
 * authenticate() valida e registra o uso em uma única instrução
 * (UPDATE ... WHERE ... RETURNING). Estes testes fixam as garantias que a
 * versão anterior (leitura + atualização condicional) oferecia:
 * revogação e rotação efetivas, inclusive concorrentes, escopos atuais,
 * organização vinculada, erro genérico e rastreabilidade de uso.
 */
describe('Autenticação da API de integração (PostgreSQL real)', () => {
  let prisma: PrismaService;
  let service: IntegrationsService;
  const created: string[] = [];

  const INVALID = 'Credencial de integração inválida';

  beforeAll(async () => {
    quietLogs();
    prisma = createPrisma();
    await prisma.$connect();
    service = new IntegrationsService(prisma);
  });

  afterAll(async () => {
    if (created.length) {
      await prisma.integrationApiKey.deleteMany({ where: { id: { in: created } } });
    }
    await prisma.$disconnect();
  });

  async function newKey(scopes = ['catalog:read'], doctorOrganizationId?: string) {
    const integration = await service.create(
      { name: 'int-auth-' + randomUUID().slice(0, 8), scopes: scopes as never, doctorOrganizationId },
      null as never,
    );
    created.push(integration.id);
    return integration;
  }

  it('aceita a chave válida, devolve escopos e organização atuais e registra o uso', async () => {
    const organizationId = randomUUID();
    const key = await newKey(['doctors:admin:read', 'catalog:read'], organizationId);
    const before = await prisma.integrationApiKey.findUniqueOrThrow({ where: { id: key.id } });
    expect(before.lastUsedAt).toBeNull();

    const authenticated = await service.authenticate(key.secretKey);

    expect(authenticated).toEqual({
      id: key.id,
      name: key.name,
      scopes: ['catalog:read', 'doctors:admin:read'],
      doctorOrganizationId: organizationId,
    });
    const after = await prisma.integrationApiKey.findUniqueOrThrow({ where: { id: key.id } });
    expect(after.lastUsedAt).toBeInstanceOf(Date);
    expect(after.keyHash).toBe(before.keyHash);
    expect(after.status).toBe('ACTIVE');
  });

  it('usa os escopos gravados no momento da requisição (concessão posterior aparece)', async () => {
    const key = await newKey(['products:read']);
    await expect(service.authenticate(key.secretKey)).resolves.toMatchObject({ scopes: ['products:read'] });
    await service.enableCatalogRead(key.id);
    const authenticated = await service.authenticate(key.secretKey);
    expect([...authenticated.scopes].sort()).toEqual(['catalog:read', 'products:read']);
  });

  it('recusa segredo errado com prefixo existente, sem registrar uso', async () => {
    const key = await newKey();
    const last = key.secretKey.slice(-1) === 'A' ? 'B' : 'A';
    await expect(service.authenticate(key.secretKey.slice(0, -1) + last)).rejects.toThrow(INVALID);
    const row = await prisma.integrationApiKey.findUniqueOrThrow({ where: { id: key.id } });
    expect(row.lastUsedAt).toBeNull();
  });

  it('recusa formato inválido, prefixo inexistente e chave de outra integração', async () => {
    const a = await newKey();
    const b = await newKey();
    await expect(service.authenticate('qualquer-coisa')).rejects.toThrow(INVALID);
    await expect(service.authenticate("canfy_sk_' OR 1=1 --")).rejects.toThrow(INVALID);
    // Prefixo de A com o segredo de B.
    const mixed = a.secretKey.slice(0, 'canfy_sk_'.length + 11) + b.secretKey.slice('canfy_sk_'.length + 11);
    await expect(service.authenticate(mixed)).rejects.toThrow(INVALID);
    await expect(service.authenticate(a.secretKey)).resolves.toMatchObject({ id: a.id });
    await expect(service.authenticate(b.secretKey)).resolves.toMatchObject({ id: b.id });
  });

  it('chave revogada deixa de autenticar imediatamente', async () => {
    const key = await newKey();
    await service.authenticate(key.secretKey);
    await service.revoke(key.id);
    await expect(service.authenticate(key.secretKey)).rejects.toThrow(INVALID);
  });

  it('rotação invalida a chave anterior e aceita somente a nova', async () => {
    const key = await newKey();
    const rotated = await service.rotate(key.id);
    await expect(service.authenticate(key.secretKey)).rejects.toThrow(INVALID);
    await expect(service.authenticate(rotated.secretKey)).resolves.toMatchObject({ id: key.id });
  });

  it('requisições simultâneas com a mesma chave autenticam todas (sem bloqueio mútuo)', async () => {
    const key = await newKey();
    const results = await Promise.all(Array.from({ length: 25 }, () => service.authenticate(key.secretKey)));
    expect(results.every((r) => r.id === key.id)).toBe(true);
  });

  it('revogação concorrente: nenhuma autenticação iniciada após a confirmação da revogação é aceita', async () => {
    const key = await newKey();
    let revoked = false;
    const outcomes: Array<{ startedAfterRevoke: boolean; ok: boolean }> = [];

    const attempt = async () => {
      const startedAfterRevoke = revoked;
      try {
        await service.authenticate(key.secretKey);
        outcomes.push({ startedAfterRevoke, ok: true });
      } catch {
        outcomes.push({ startedAfterRevoke, ok: false });
      }
    };

    const burst = Array.from({ length: 20 }, attempt);
    const revocation = service.revoke(key.id).then(() => { revoked = true; });
    const burst2 = Array.from({ length: 20 }, attempt);
    await Promise.all([...burst, revocation, ...burst2]);
    await Promise.all(Array.from({ length: 10 }, attempt));

    expect(outcomes.filter((o) => o.startedAfterRevoke).length).toBeGreaterThanOrEqual(10);
    expect(outcomes.filter((o) => o.startedAfterRevoke && o.ok)).toEqual([]);
    const row = await prisma.integrationApiKey.findUniqueOrThrow({ where: { id: key.id } });
    expect(row.status).toBe('REVOKED');
  });

  it('revogação que confirma enquanto a autenticação aguarda o bloqueio da linha é respeitada', async () => {
    const key = await newKey();
    // Uma transação revoga a chave e mantém a linha bloqueada; a autenticação
    // concorrente espera o bloqueio e, ao reavaliar o WHERE, deve recusar.
    let release!: () => void;
    const hold = new Promise<void>((resolve) => { release = resolve; });
    const revoking = prisma.$transaction(async (tx) => {
      await tx.integrationApiKey.update({
        where: { id: key.id },
        data: { status: 'REVOKED', revokedAt: new Date() },
      });
      await hold;
    }, { timeout: 15_000 });

    await new Promise((resolve) => setTimeout(resolve, 150));
    const pending = service.authenticate(key.secretKey).then(() => 'accepted', () => 'rejected');
    await new Promise((resolve) => setTimeout(resolve, 150));
    release();
    await revoking;

    await expect(pending).resolves.toBe('rejected');
  });

  it('rotação que confirma enquanto a autenticação aguarda o bloqueio invalida a chave antiga', async () => {
    const key = await newKey();
    let release!: () => void;
    const hold = new Promise<void>((resolve) => { release = resolve; });
    const rotating = prisma.$transaction(async (tx) => {
      await tx.integrationApiKey.update({
        where: { id: key.id },
        data: { keyHash: 'f'.repeat(64) },
      });
      await hold;
    }, { timeout: 15_000 });

    await new Promise((resolve) => setTimeout(resolve, 150));
    const pending = service.authenticate(key.secretKey).then(() => 'accepted', () => 'rejected');
    await new Promise((resolve) => setTimeout(resolve, 150));
    release();
    await rotating;

    await expect(pending).resolves.toBe('rejected');
  });
});
