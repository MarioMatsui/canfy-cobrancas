import { Prisma } from '@prisma/client';
import { AsaasService } from '../../../asaas/asaas.service';
import { ExchangeRateService } from '../../../common/exchange-rate/exchange-rate.service';
import { PrismaService } from '../../../common/prisma/prisma.service';
import { ChargesService } from '../charges.service';

describe('ChargesService.findAll — parâmetro opcional compact', () => {
  const payment = { id: 'pay-1', billingType: 'PIX', status: 'PENDING', pixQrCode: 'BASE64...', pixCopyPaste: '000201...' };
  const row = () => ({
    id: 'charge-1',
    orderKind: 'PRODUCT',
    publicToken: 'tok',
    totalAmount: new Prisma.Decimal(300),
    value: new Prisma.Decimal(300),
    pixQrCode: 'LEGACY-BASE64',
    pixCopiaECola: 'LEGACY',
    splits: [{ calculatedValue: new Prisma.Decimal(210), subaccount: { id: 's', name: 'S', type: 'SUPPLIER' } }],
    payments: [payment],
  });

  function setup() {
    const prisma = {
      charge: { findMany: jest.fn().mockResolvedValue([row()]), count: jest.fn().mockResolvedValue(1) },
      setting: { findUnique: jest.fn().mockResolvedValue(null) },
    };
    const service = new ChargesService(
      prisma as unknown as PrismaService,
      {} as AsaasService,
      {} as ExchangeRateService,
    );
    return { service, prisma };
  }

  it('sem compact, a consulta e a resposta permanecem as de sempre', async () => {
    const { service, prisma } = setup();
    const result = await service.findAll({});
    const args = prisma.charge.findMany.mock.calls[0][0];
    expect(args).not.toHaveProperty('omit');
    expect(args.include.payments).toEqual({ orderBy: { createdAt: 'desc' }, take: 1 });
    expect(result.data[0]).toHaveProperty('payments');
    expect(result.data[0].latestPayment).toEqual(payment);
    expect(result.data[0].checkoutUrl).toBe('https://pagar.canfy.com.br/tok');
  });

  it('com compact, omite os campos pesados de Pix e não repete o array payments', async () => {
    const { service, prisma } = setup();
    // o mock devolve o que o banco devolveria com omit
    prisma.charge.findMany.mockResolvedValue([
      (({ pixQrCode, pixCopiaECola, ...rest }) => ({ ...rest, payments: [{ id: 'pay-1', billingType: 'PIX', status: 'PENDING' }] }))(row()),
    ]);
    const result = await service.findAll({ compact: true });
    const args = prisma.charge.findMany.mock.calls[0][0];
    expect(args.omit).toEqual({ pixQrCode: true, pixCopiaECola: true });
    expect(args.include.payments).toEqual({ orderBy: { createdAt: 'desc' }, take: 1, omit: { pixQrCode: true, pixCopyPaste: true } });
    // demais relações da listagem continuam incluídas
    expect(Object.keys(args.include).sort()).toEqual(['doctor', 'items', 'payments', 'shipments', 'splits']);
    const charge = result.data[0];
    expect(charge).not.toHaveProperty('payments');
    expect(charge.latestPayment).toEqual({ id: 'pay-1', billingType: 'PIX', status: 'PENDING' });
    expect(charge.mainAccountValue.toString()).toBe('90');
    expect(charge.mainAccountPercentage).toBe(30);
    expect(charge.checkoutUrl).toBe('https://pagar.canfy.com.br/tok');
  });
});
