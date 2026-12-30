import {
  BadRequestException,
  Injectable,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { IntegrationApiKey, Prisma } from '@prisma/client';
import * as crypto from 'crypto';
import { PrismaService } from '../../common/prisma/prisma.service';
import { CreateIntegrationDto } from './integrations.dto';
import { IntegrationScope } from './integration-scopes';

const KEY_PREFIX = 'canfy_sk_';
const KEY_ID_BYTES = 8;
const KEY_SECRET_BYTES = 32;
const KEY_PATTERN = /^canfy_sk_([A-Za-z0-9_-]{11})_([A-Za-z0-9_-]{43})$/;

export interface AuthenticatedIntegration {
  id: string;
  name: string;
  scopes: IntegrationScope[];
  doctorOrganizationId: string | null;
}

interface AuthenticatedKeyRow {
  id: string;
  name: string;
  scopes: string[];
  doctorOrganizationId: string | null;
  keyHash: string;
}

@Injectable()
export class IntegrationsService {
  constructor(private readonly prisma: PrismaService) {}

  async findAll() {
    const integrations = await this.prisma.integrationApiKey.findMany({
      select: {
        id: true,
        name: true,
        keyPrefix: true,
        status: true,
        scopes: true,
        doctorOrganizationId: true,
        createdAt: true,
        lastUsedAt: true,
        revokedAt: true,
        createdByUserId: true,
      },
      orderBy: { createdAt: 'desc' },
    });

    return integrations.map((integration) => ({
      ...integration,
      maskedKey: this.maskKey(integration.keyPrefix),
    }));
  }

  async create(dto: CreateIntegrationDto, createdByUserId: string) {
    if (dto.scopes.some(scope => scope === 'doctors:admin:read' || scope === 'doctors:admin:write')
        && !dto.doctorOrganizationId) {
      throw new BadRequestException('Integração médica administrativa exige organização vinculada');
    }
    const credential = this.generateCredential();
    const integration = await this.prisma.integrationApiKey.create({
      data: {
        name: dto.name.trim(),
        keyPrefix: credential.keyPrefix,
        keyHash: credential.keyHash,
        scopes: this.normalizeScopes(dto.scopes),
        doctorOrganizationId: dto.doctorOrganizationId ?? null,
        createdByUserId,
      },
    });

    return {
      ...this.toPublicView(integration),
      secretKey: credential.secretKey,
    };
  }

  /**
   * Habilita a leitura do catálogo completo na chave existente.
   * Não rotaciona o segredo nem remove outras permissões.
   */
  async enableCatalogRead(id: string) {
    const current = await this.prisma.integrationApiKey.findUnique({ where: { id } });
    if (!current) throw new NotFoundException('Integração não encontrada');
    if (current.status === 'REVOKED' || current.revokedAt) {
      throw new BadRequestException('Integrações revogadas não podem receber permissões');
    }

    if (current.scopes.includes('catalog:read')) {
      return this.toPublicView(current);
    }

    // Adição atômica: não perde permissões existentes e evita duplicação em requisições paralelas.
    await this.prisma.integrationApiKey.updateMany({
      where: {
        id,
        status: 'ACTIVE',
        revokedAt: null,
        NOT: { scopes: { has: 'catalog:read' } },
      },
      data: { scopes: { push: 'catalog:read' } },
    });

    const updated = await this.prisma.integrationApiKey.findUnique({ where: { id } });
    if (!updated) throw new NotFoundException('Integração não encontrada');
    if (updated.status === 'REVOKED' || updated.revokedAt) {
      throw new BadRequestException('Integração revogada durante a atualização');
    }
    if (!updated.scopes.includes('catalog:read')) {
      throw new BadRequestException('Não foi possível habilitar o catálogo');
    }

    return this.toPublicView(updated);
  }

  async revoke(id: string) {
    const integration = await this.prisma.integrationApiKey.findUnique({ where: { id } });
    if (!integration) throw new NotFoundException('Integração não encontrada');

    if (integration.status === 'REVOKED') {
      return this.toPublicView(integration);
    }

    const revoked = await this.prisma.integrationApiKey.update({
      where: { id },
      data: {
        status: 'REVOKED',
        revokedAt: new Date(),
      },
    });

    return this.toPublicView(revoked);
  }

  async rotate(id: string) {
    const current = await this.prisma.integrationApiKey.findUnique({ where: { id } });
    if (!current) throw new NotFoundException('Integração não encontrada');
    if (current.status === 'REVOKED' || current.revokedAt) {
      throw new BadRequestException('Integrações revogadas não podem ter a chave rotacionada');
    }

    const credential = this.generateCredential();
    const rotated = await this.prisma.integrationApiKey.update({
      where: { id },
      data: {
        keyPrefix: credential.keyPrefix,
        keyHash: credential.keyHash,
      },
    });

    return {
      ...this.toPublicView(rotated),
      secretKey: credential.secretKey,
    };
  }

  /**
   * Valida a credencial e registra o uso em UMA única instrução SQL.
   *
   * O `UPDATE ... WHERE ... RETURNING` só encontra a linha quando prefixo, hash,
   * status e revogação conferem no instante em que a linha é bloqueada. Uma
   * revogação ou rotação concorrente que confirme antes faz o PostgreSQL
   * reavaliar o WHERE e devolver zero linhas (401); não existe janela entre
   * "validar" e "registrar o uso", que antes era fechada por um segundo comando.
   * Escopos e organização devolvidos são os gravados nessa mesma linha.
   *
   * Antes: SELECT + BEGIN + UPDATE + COMMIT (4 idas ao banco por requisição).
   */
  async authenticate(rawKey: string): Promise<AuthenticatedIntegration> {
    const keyPrefix = this.extractKeyPrefix(rawKey);
    if (!keyPrefix) throw this.invalidCredential();

    const presentedHash = this.hashKey(rawKey);
    const rows = await this.prisma.$queryRaw<AuthenticatedKeyRow[]>(Prisma.sql`
      UPDATE "integration_api_keys"
         SET "last_used_at" = NOW(), "updated_at" = NOW()
       WHERE "key_prefix" = ${keyPrefix}
         AND "key_hash" = ${presentedHash}
         AND "status" = 'ACTIVE'::"IntegrationApiKeyStatus"
         AND "revoked_at" IS NULL
   RETURNING "id", "name", "scopes", "doctor_organization_id"::text AS "doctorOrganizationId",
             "key_hash" AS "keyHash"
    `);

    const integration = rows.length === 1 ? rows[0] : undefined;
    if (!integration) throw this.invalidCredential();

    // Defesa em profundidade: a igualdade já foi exigida pelo banco; a comparação
    // em tempo constante continua sendo a última palavra antes de aceitar a chave.
    const expected = Buffer.from(integration.keyHash, 'hex');
    const presented = Buffer.from(presentedHash, 'hex');
    if (expected.length !== presented.length || !crypto.timingSafeEqual(expected, presented)) {
      throw this.invalidCredential();
    }

    return {
      id: integration.id,
      name: integration.name,
      scopes: integration.scopes as IntegrationScope[],
      doctorOrganizationId: integration.doctorOrganizationId,
    };
  }

  private generateCredential() {
    const idPart = crypto.randomBytes(KEY_ID_BYTES).toString('base64url');
    const secretPart = crypto.randomBytes(KEY_SECRET_BYTES).toString('base64url');
    const keyPrefix = `${KEY_PREFIX}${idPart}`;
    const secretKey = `${keyPrefix}_${secretPart}`;

    return {
      keyPrefix,
      secretKey,
      keyHash: this.hashKey(secretKey),
    };
  }

  private extractKeyPrefix(rawKey: string): string | null {
    const match = KEY_PATTERN.exec(rawKey);
    return match ? `${KEY_PREFIX}${match[1]}` : null;
  }

  private hashKey(rawKey: string): string {
    return crypto.createHash('sha256').update(rawKey, 'utf8').digest('hex');
  }

  private normalizeScopes(scopes: IntegrationScope[]): string[] {
    return [...new Set(scopes)].sort();
  }

  private maskKey(keyPrefix: string): string {
    return `${keyPrefix}_••••••••••••`;
  }

  private toPublicView(integration: IntegrationApiKey) {
    return {
      id: integration.id,
      name: integration.name,
      keyPrefix: integration.keyPrefix,
      maskedKey: this.maskKey(integration.keyPrefix),
      status: integration.status,
      scopes: integration.scopes,
      doctorOrganizationId: integration.doctorOrganizationId,
      createdAt: integration.createdAt,
      lastUsedAt: integration.lastUsedAt,
      createdByUserId: integration.createdByUserId,
      revokedAt: integration.revokedAt,
    };
  }

  private invalidCredential() {
    return new UnauthorizedException('Credencial de integração inválida');
  }
}
