import { WebhooksService } from './webhooks.service';

describe('WebhooksService.getLogs — parâmetro opcional fields=summary', () => {
  function setup() {
    const prisma = { webhookLog: { findMany: jest.fn().mockResolvedValue([]), count: jest.fn().mockResolvedValue(0) } };
    const service = Object.create(WebhooksService.prototype) as WebhooksService;
    (service as unknown as { prisma: typeof prisma }).prisma = prisma;
    return { service, prisma };
  }

  it('por padrão retorna as linhas completas (inclusive payload)', async () => {
    const { service, prisma } = setup();
    await expect(service.getLogs(2, 10)).resolves.toEqual({ data: [], total: 0, page: 2, limit: 10 });
    expect(prisma.webhookLog.findMany).toHaveBeenCalledWith({ skip: 10, take: 10, orderBy: { createdAt: 'desc' } });
  });

  it('com summary, omite apenas o payload bruto', async () => {
    const { service, prisma } = setup();
    await service.getLogs(1, 50, true);
    expect(prisma.webhookLog.findMany).toHaveBeenCalledWith({ skip: 0, take: 50, orderBy: { createdAt: 'desc' }, omit: { payload: true } });
  });
});
