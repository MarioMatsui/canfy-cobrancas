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
    return this.webhooksService.getLogs(
      page ? parseInt(page, 10) : 1,
      limit ? parseInt(limit, 10) : 50,
      fields === 'summary',
    );
  }
}
