import {
  Body,
  Controller,
  Get,
  Header,
  Headers,
  HttpCode,
  HttpStatus,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiTags, ApiOperation, ApiBearerAuth } from '@nestjs/swagger';
import { SkipThrottle } from '@nestjs/throttler';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { WebhooksService, AsaasWebhookPayload } from './webhooks.service';

@ApiTags('Webhooks')
@Controller('webhooks')
export class WebhooksController {
  constructor(private webhooksService: WebhooksService) {}

  @Post('asaas')
  @SkipThrottle()
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: 'Endpoint para receber webhooks do Asaas' })
  handleWebhook(
    @Body() payload: AsaasWebhookPayload,
    @Headers('asaas-access-token') token: string | undefined,
  ) {
    return this.webhooksService.handleWebhook(payload, token);
  }

  @Get('logs')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard)
  @ApiOperation({ summary: 'Listar logs de webhooks' })
  getLogs(
    @Query('page') page?: string,
    @Query('limit') limit?: string,
    // Opcional: 'summary' omite o payload JSON bruto de cada evento (a tela de
    // logs não o exibe). Sem o parâmetro, a resposta completa é mantida.
    @Query('fields') fields?: string,
  ) {
    // Valores ausentes, não numéricos ou fora da faixa voltam ao padrão/limite: antes, um
    // `page=abc` virava NaN (erro 500) e `limit` não tinha teto (payloads JSON completos).
    const bounded = (raw: string | undefined, fallback: number, max: number) => {
      const value = raw && /^\d{1,9}$/.test(raw) ? parseInt(raw, 10) : fallback;
      return Math.min(Math.max(value, 1), max);
    };
    return this.webhooksService.getLogs(
      bounded(page, 1, 1_000_000),
      bounded(limit, 50, 200),
      fields === 'summary',
    );
  }
}
