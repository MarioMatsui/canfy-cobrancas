import { BadRequestException } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { FulfillmentType, SubaccountType } from '@prisma/client';
import { AsaasService } from '../../../asaas/asaas.service';
import { PrismaService } from '../../../common/prisma/prisma.service';
import {
  CreateSubaccountDto,
  LinkExistingSubaccountDto,
  UpdateSubaccountMetadataDto,
} from '../subaccounts.dto';
import { SubaccountsService } from '../subaccounts.service';

/**
 * A modalidade CANFY é exclusiva de itens avulsos de cobrança. Nenhuma
 * subconta (fornecedor externo) pode recebê-la.
 */
describe('Subcontas nunca aceitam a modalidade CANFY', () => {
  const fulfillmentErrors = async (cls: any, payload: Record<string, unknown>) => {
    const errors = await validate(plainToInstance(cls, payload) as object);
    return errors.filter((error) => error.property === 'fulfillmentType');
  };

  it.each([
    ['CreateSubaccountDto', CreateSubaccountDto, { name: 'X', cpfCnpj: '1', type: 'SUPPLIER', email: 'a@b.co' }],
    ['UpdateSubaccountMetadataDto', UpdateSubaccountMetadataDto, { type: 'SUPPLIER' }],
    ['LinkExistingSubaccountDto', LinkExistingSubaccountDto, { type: 'SUPPLIER' }],
  ])('%s rejeita CANFY e aceita NATIONAL/INTERNATIONAL', async (_name, cls, base) => {
    expect(await fulfillmentErrors(cls, { ...base, fulfillmentType: 'CANFY' })).toHaveLength(1);
    expect(await fulfillmentErrors(cls, { ...base, fulfillmentType: 'NATIONAL' })).toHaveLength(0);
    expect(await fulfillmentErrors(cls, { ...base, fulfillmentType: 'INTERNATIONAL' })).toHaveLength(0);
  });

  it('o serviço rejeita CANFY mesmo que o DTO seja contornado', async () => {
    const prisma = {
      subaccount: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'supplier-1',
          type: SubaccountType.SUPPLIER,
          fulfillmentType: FulfillmentType.NATIONAL,
          deletedAt: null,
        }),
        update: jest.fn(),
      },
      doctorFinancialLink: { count: jest.fn().mockResolvedValue(0) },
    };
    const service = new SubaccountsService(
      prisma as unknown as PrismaService,
      {} as AsaasService,
    );

    await expect(
      service.updateMetadata('supplier-1', {
        type: 'SUPPLIER' as any,
        fulfillmentType: 'CANFY' as any,
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(prisma.subaccount.update).not.toHaveBeenCalled();
  });
});
