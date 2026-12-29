import { Controller, Get, Post, Delete, Body, Param, UseGuards } from '@nestjs/common';
import { ApiTags, ApiOperation, ApiBearerAuth } from '@nestjs/swagger';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { Roles, RolesGuard } from '../auth/roles.guard';
import { SettingsService } from './settings.service';
import { UpsertSettingDto } from './settings.dto';

@ApiTags('Configurações')
@ApiBearerAuth()
// Leitura: qualquer usuário autenticado (o formulário de cobrança usa os percentuais sugeridos).
// Escrita: somente ADMIN — estas chaves definem percentuais de repasse, limites de parcelas e a
// URL base dos links de pagamento enviados aos pacientes.
@UseGuards(JwtAuthGuard, RolesGuard)
@Controller('settings')
export class SettingsController {
  constructor(private settingsService: SettingsService) {}

  @Get()
  @ApiOperation({ summary: 'Listar todas as configurações' })
  getAll() {
    return this.settingsService.getAll();
  }

  @Get(':key')
  @ApiOperation({ summary: 'Buscar configuração por chave' })
  get(@Param('key') key: string) {
    return this.settingsService.get(key);
  }

  @Post()
  @Roles('ADMIN')
  @ApiOperation({ summary: 'Criar ou atualizar configuração' })
  upsert(@Body() dto: UpsertSettingDto) {
    return this.settingsService.upsert(dto);
  }

  @Delete(':key')
  @Roles('ADMIN')
  @ApiOperation({ summary: 'Remover configuração' })
  delete(@Param('key') key: string) {
    return this.settingsService.delete(key);
  }

  @Post('seed')
  @Roles('ADMIN')
  @ApiOperation({ summary: 'Criar configurações padrão' })
  seed() {
    return this.settingsService.seedDefaults();
  }
}
