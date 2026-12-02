import { Controller, Get, HttpCode, HttpStatus, Res, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { AsaasService } from '../../asaas/asaas.service';
import { PrismaService } from '../../common/prisma/prisma.service';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { Roles, RolesGuard } from '../auth/roles.guard';
import { SyncService } from '../sync/sync.service';
import { WebhookInboxService } from '../webhooks/webhook-inbox.service';
import { WebhookRegistrationService } from '../webhooks/webhook-registration.service';
import { OpsAlertsService } from './ops-alerts.service';

/** Prontidão: banco obrigatório; Redis apenas reportado (webhooks não dependem dele para responder). */
@ApiTags('Saúde')
@Controller('health')
export class HealthReadyController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly inbox: WebhookInboxService,
  ) {}

  @Get('ready')
  @HttpCode(HttpStatus.OK)
  async ready(@Res({ passthrough: true }) res: Response) {
    let database = false;
    try {
      await this.prisma.$queryRaw`SELECT 1`;
      database = true;
    } catch {
      database = false;
    }
    const redis = this.inbox.redisReady();
    if (!database) res.status(HttpStatus.SERVICE_UNAVAILABLE);
    return {
      status: database ? (redis ? 'ok' : 'degraded') : 'unavailable',
      database: database ? 'up' : 'down',
      redis: redis ? 'up' : 'down',
      timestamp: new Date().toISOString(),
    };
  }
}

@ApiTags('Operação')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles('ADMIN')
@Controller('ops')
export class OpsController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly asaas: AsaasService,
    private readonly inbox: WebhookInboxService,
    private readonly registration: WebhookRegistrationService,
    private readonly sync: SyncService,
    private readonly alerts: OpsAlertsService,
  ) {}

  @Get('status')
  @ApiOperation({ summary: 'Estado operacional da integração com o Asaas (sem dados pessoais)' })
  async status() {
    const [inbox, restrictions, pendingSplits] = await Promise.all([
      this.inbox.stats(),
      this.prisma.subaccount.findMany({
        where: { splitRestrictionCode: { not: null } },
        select: {
          id: true,
          type: true,
          splitRestrictionCode: true,
          splitRestrictionDetectedAt: true,
          splitRestrictionLastSeenAt: true,
        },
        orderBy: { splitRestrictionLastSeenAt: 'desc' },
        take: 100,
      }),
      this.prisma.splitResult.groupBy({ by: ['status'], _count: { _all: true } }),
    ]);
    return {
      generatedAt: new Date().toISOString(),
      alerts: this.alerts.list(),
      asaas: this.asaas.opsSnapshot(),
      webhookInbox: inbox,
      webhookRegistration: this.registration.status(),
      sync: this.sync.status(),
      splitResultsByStatus: Object.fromEntries(pendingSplits.map((row) => [row.status, row._count._all])),
      splitRestrictions: restrictions,
    };
  }
}
