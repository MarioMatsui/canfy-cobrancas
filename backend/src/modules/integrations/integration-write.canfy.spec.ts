import { ConflictException } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { PrismaService } from '../../common/prisma/prisma.service';
import { ChargesService } from '../charges/charges.service';
import { legacyIntegrationPayload } from '../charges/__tests__/legacy-integration-payload';
import { IntegrationCreateChargeDto } from './integration-api.dto';
import { IntegrationWriteService } from './integration-write.service';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { goldenHash } = require('../charges/__tests__/legacy-baseline.json') as { goldenHash: string };

/**
 * Hash idempotente das requisições de integração após a introdução da
 * modalidade Canfy. O hash dourado foi calculado com o código anterior à
 * mudança (commit base a556882) para o payload legado típico do MsgDesk.
 */
describe('IntegrationWriteService — idempotência com a modalidade Canfy', () => {
  const integration = { id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', name: 'Integração', scopes: ['charges:create'] };
  let prisma: any;
  let charges: any;
  let service: IntegrationWriteService;
  const hash = (dto: unknown) => (service as any).hashPayload(dto) as string;

  /** Reproduz o ValidationPipe global (whitelist + forbidNonWhitelisted + transform). */
  async function throughPipe(payload: unknown) {
    const dto = plainToInstance(IntegrationCreateChargeDto, payload);
    const errors = await validate(dto, { whitelist: true, forbidNonWhitelisted: true });
    return { dto, errors };
  }

  const canfyPayload = {
    ...legacyIntegrationPayload,
    items: [
      ...legacyIntegrationPayload.items,
      { productName: 'Produto Canfy', productType: 'OIL', quantity: 1, unitPrice: 100, fulfillmentType: 'CANFY' },
    ],
    canfyShippingAmount: 30,
  };

  beforeEach(() => {
    prisma = { charge: { findFirst: jest.fn() } };
    charges = { create: jest.fn(), findOne: jest.fn() };
    service = new IntegrationWriteService(prisma as PrismaService, charges as ChargesService);
  });

  it('payload legado mantém exatamente o hash calculado antes da mudança', async () => {
    expect(hash(legacyIntegrationPayload)).toBe(goldenHash);
    const { dto, errors } = await throughPipe(legacyIntegrationPayload);
    expect(errors).toHaveLength(0);
    expect(hash(dto)).toBe(goldenHash);
  });

  it('payload com item Canfy é aceito pelo DTO e repassado ao motor', async () => {
    const { dto, errors } = await throughPipe(canfyPayload);
    expect(errors).toHaveLength(0);
    prisma.charge.findFirst.mockResolvedValue(null);
    charges.create.mockResolvedValue({ id: 'c1', subtotal: '1', discountAmount: '0', shippingAmount: '0', totalAmount: '1' });
    await service.createCharge(dto, integration as any, 'k-canfy');
    const internal = charges.create.mock.calls[0][0];
    expect(internal.canfyShippingAmount).toBe(30);
    expect(internal.items[2]).toMatchObject({ fulfillmentType: 'CANFY', productName: 'Produto Canfy' });
    expect(internal.items[2].supplierSubaccountId).toBeUndefined();
  });

  it('payloads realmente diferentes produzem hashes diferentes', async () => {
    const base = (await throughPipe(legacyIntegrationPayload)).dto;
    const withCanfy = (await throughPipe(canfyPayload)).dto;
    const zeroShipping = (await throughPipe({ ...canfyPayload, canfyShippingAmount: 0 })).dto;
    const { canfyShippingAmount: _omit, ...withoutShippingPayload } = canfyPayload;
    const absentShipping = (await throughPipe(withoutShippingPayload)).dto;
    const explicitNational = (
      await throughPipe({
        ...legacyIntegrationPayload,
        items: [legacyIntegrationPayload.items[0], { ...legacyIntegrationPayload.items[1], fulfillmentType: 'NATIONAL' }],
      })
    ).dto;
    const hashes = [base, withCanfy, zeroShipping, absentShipping, explicitNational].map(hash);
    expect(new Set(hashes).size).toBe(hashes.length);
  });

  it('replay com o mesmo payload Canfy devolve a cobrança; payload divergente gera 409', async () => {
    const { dto } = await throughPipe(canfyPayload);
    const requestHash = hash(dto);
    prisma.charge.findFirst.mockResolvedValue({ id: 'c1', integrationRequestHash: requestHash });
    charges.findOne.mockResolvedValue({ id: 'c1', subtotal: '1', discountAmount: '0', shippingAmount: '0', totalAmount: '1' });
    await expect(service.createCharge(dto, integration as any, 'k')).resolves.toMatchObject({ id: 'c1' });
    expect(charges.create).not.toHaveBeenCalled();

    const changed = (await throughPipe({ ...canfyPayload, canfyShippingAmount: 31 })).dto;
    await expect(service.createCharge(changed, integration as any, 'k')).rejects.toBeInstanceOf(ConflictException);
  });

  it.each([
    ['modalidade desconhecida', { items: [{ productName: 'X', productType: 'OIL', quantity: 1, unitPrice: 1, fulfillmentType: 'OWN' }] }, 'items'],
    ['frete Canfy negativo', { canfyShippingAmount: -1 }, 'canfyShippingAmount'],
    ['frete Canfy com 3 casas', { canfyShippingAmount: 1.005 }, 'canfyShippingAmount'],
    ['frete Canfy não numérico', { canfyShippingAmount: 'abc' }, 'canfyShippingAmount'],
    ['campo desconhecido', { canfyShipping: 10 }, 'canfyShipping'],
  ])('DTO rejeita %s', async (_label, patch, property) => {
    const { errors } = await throughPipe({ ...legacyIntegrationPayload, ...patch });
    expect(errors.map((error) => error.property)).toContain(property);
  });
});
