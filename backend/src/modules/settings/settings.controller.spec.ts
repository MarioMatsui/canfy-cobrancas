import { BadRequestException, ExecutionContext } from '@nestjs/common';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { Reflector } from '@nestjs/core';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { ROLES_KEY, RolesGuard } from '../auth/roles.guard';
import { PrismaService } from '../../common/prisma/prisma.service';
import { SettingsController } from './settings.controller';
import { SettingsService } from './settings.service';

const contextFor = (handler: keyof SettingsController, role?: string) =>
  ({
    getHandler: () => SettingsController.prototype[handler],
    getClass: () => SettingsController,
    switchToHttp: () => ({ getRequest: () => ({ user: role ? { role } : undefined }) }),
  }) as unknown as ExecutionContext;

describe('SettingsController — autorização', () => {
  const guard = new RolesGuard(new Reflector());

  it('exige autenticação e avaliação de papel em todas as rotas', () => {
    expect(Reflect.getMetadata(GUARDS_METADATA, SettingsController)).toEqual([JwtAuthGuard, RolesGuard]);
  });

  it.each(['upsert', 'delete', 'seed'] as const)('%s: somente ADMIN', handler => {
    expect(Reflect.getMetadata(ROLES_KEY, SettingsController.prototype[handler])).toEqual(['ADMIN']);
    expect(guard.canActivate(contextFor(handler, 'ADMIN'))).toBe(true);
    expect(guard.canActivate(contextFor(handler, 'ATTENDANT'))).toBe(false);
    expect(guard.canActivate(contextFor(handler))).toBe(false);
  });

  it.each(['getAll', 'get'] as const)('%s: leitura continua liberada ao atendimento', handler => {
    expect(guard.canActivate(contextFor(handler, 'ATTENDANT'))).toBe(true);
    expect(guard.canActivate(contextFor(handler, 'ADMIN'))).toBe(true);
  });
});

describe('SettingsService — checkout_base_url', () => {
  const upsert = jest.fn(async ({ create }: any) => create);
  const service = new SettingsService({ setting: { upsert } } as unknown as PrismaService);
  beforeEach(() => upsert.mockClear());

  it.each(['https://pagar.canfy.com.br', 'https://pagar.canfy.com.br/', 'http://localhost:4020', 'http://127.0.0.1:4020'])(
    'aceita %s',
    async value => {
      await expect(service.upsert({ key: 'checkout_base_url', value })).resolves.toMatchObject({ value });
      expect(upsert).toHaveBeenCalledTimes(1);
    },
  );

  it.each([
    'http://pagar.canfy.com.br',
    'javascript:alert(1)',
    '//evil.example',
    'pagar.canfy.com.br',
    'https://user:pass@pagar.canfy.com.br',
    'https://pagar.canfy.com.br/?next=https://evil.example',
    'https://pagar.canfy.com.br/#x',
    '',
  ])('rejeita %s sem gravar', async value => {
    await expect(service.upsert({ key: 'checkout_base_url', value })).rejects.toBeInstanceOf(BadRequestException);
    expect(upsert).not.toHaveBeenCalled();
  });

  it('não interfere nas demais chaves', async () => {
    await expect(service.upsert({ key: 'product_doctor_percentage', value: '5' })).resolves.toMatchObject({ value: '5' });
  });
});
