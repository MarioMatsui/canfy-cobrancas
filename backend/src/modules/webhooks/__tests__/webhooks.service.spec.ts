import { ForbiddenException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Queue } from 'bull';
import { PrismaService } from '../../../common/prisma/prisma.service';
import { WebhookInboxService } from '../webhook-inbox.service';
import { WebhooksService } from '../webhooks.service';

const SECRET = 'x'.repeat(40);

function setup(options: { redis?: 'ready' | 'reconnecting'; add?: jest.Mock } = {}) {
  const prisma = {
    payment: { findFirst: jest.fn().mockResolvedValue({ id: 'payment-local' }) },
    webhookLog: {
      create: jest.fn().mockResolvedValue({ id: 'log-1' }),
      findUnique: jest.fn(),
      findMany: jest.fn(),
      count: jest.fn(),
    },
  };
  const env: Record<string, string> = { WEBHOOK_SECRET: SECRET, WEBHOOK_ENQUEUE_TIMEOUT_MS: '50' };
  const config = {
    get: jest.fn((key: string, fallback?: string) => env[key] ?? fallback),
  } as unknown as ConfigService;
  const queue = {
    client: { status: options.redis ?? 'ready' },
    add: options.add ?? jest.fn().mockResolvedValue({ id: 'job' }),
    // Sem job anterior com o mesmo id (o caso de job falho é coberto em webhook-redis.int-spec).
    getJob: jest.fn().mockResolvedValue(null),
  };
  const inbox = new WebhookInboxService(
    prisma as unknown as PrismaService,
    config,
    queue as unknown as Queue,
  );
  const service = new WebhooksService(prisma as unknown as PrismaService, config, inbox);
  return { service, prisma, queue };
}

const event = {
  id: 'evt_123',
  event: 'PAYMENT_CONFIRMED',
  payment: { id: 'pay_123', status: 'CONFIRMED', value: 110, customer: 'cus_1', billingType: 'PIX' },
};

describe('WebhooksService (recebimento durável)', () => {
  it('persiste o id único do evento e associa o Payment antes de despachar', async () => {
    const { service, prisma, queue } = setup();
    await expect(service.handleWebhook(event, SECRET)).resolves.toEqual({ received: true });

    expect(prisma.webhookLog.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          providerEventId: 'evt_123',
          paymentId: 'payment-local',
          event: 'PAYMENT_CONFIRMED',
          status: 'RECEIVED',
        }),
      }),
    );
    expect(queue.add).toHaveBeenCalledWith(
      'process',
      { webhookLogId: 'log-1' },
      expect.objectContaining({ jobId: 'wh:log-1:0', attempts: 1, removeOnComplete: true }),
    );
    // Persistência antes do despacho.
    expect(prisma.webhookLog.create.mock.invocationCallOrder[0]).toBeLessThan(
      queue.add.mock.invocationCallOrder[0],
    );
  });

  it('responde 200 sem tocar no Redis quando a fila está indisponível', async () => {
    const { service, prisma, queue } = setup({ redis: 'reconnecting' });
    await expect(service.handleWebhook(event, SECRET)).resolves.toEqual({ received: true });
    expect(prisma.webhookLog.create).toHaveBeenCalled();
    expect(queue.add).not.toHaveBeenCalled();
  });

  it('não fica preso quando o enfileiramento trava (timeout curto)', async () => {
    const { service } = setup({ add: jest.fn(() => new Promise(() => undefined)) });
    const startedAt = Date.now();
    await expect(service.handleWebhook(event, SECRET)).resolves.toEqual({ received: true });
    expect(Date.now() - startedAt).toBeLessThan(1_000);
  });

  it('falha (500) quando o evento não pode ser gravado, para o Asaas reenviar', async () => {
    const { service, prisma, queue } = setup();
    prisma.webhookLog.create.mockRejectedValueOnce(new Error('db down'));
    await expect(service.handleWebhook(event, SECRET)).rejects.toThrow('db down');
    expect(queue.add).not.toHaveBeenCalled();
  });

  it('ignora reentrega já processada', async () => {
    const { service, prisma, queue } = setup();
    prisma.webhookLog.create.mockRejectedValue({ code: 'P2002' });
    prisma.webhookLog.findUnique.mockResolvedValue({ id: 'log-1', status: 'PROCESSED', attempts: 1 });
    await expect(service.handleWebhook(event, SECRET)).resolves.toEqual({
      received: true,
      duplicate: true,
    });
    expect(queue.add).not.toHaveBeenCalled();
  });

  it('redespacha reentrega ainda não processada', async () => {
    const { service, prisma, queue } = setup();
    prisma.webhookLog.create.mockRejectedValueOnce({ code: 'P2002' });
    prisma.webhookLog.findUnique.mockResolvedValueOnce({ id: 'log_1', status: 'RECEIVED', attempts: 2 });
    await expect(service.handleWebhook(event, SECRET)).resolves.toEqual({
      received: true,
      duplicate: true,
    });
    expect(queue.add).toHaveBeenCalledWith(
      'process',
      { webhookLogId: 'log_1' },
      expect.objectContaining({ jobId: 'wh:log_1:2' }),
    );
  });

  it('guarda payload autenticado inválido como falha permanente, sem processar', async () => {
    const { service, prisma, queue } = setup();
    await expect(
      service.handleWebhook({ id: 'evt_bad', event: 'not valid' } as never, SECRET),
    ).resolves.toEqual({ received: true });
    expect(prisma.webhookLog.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          providerEventId: 'evt_bad',
          status: 'FAILED',
          errorMessage: 'PERMANENT:INVALID_PAYLOAD',
        }),
      }),
    );
    expect(queue.add).not.toHaveBeenCalled();
  });

  it('recusa token inválido sem gravar nada', async () => {
    const { service, prisma } = setup();
    await expect(service.handleWebhook(event, 'y'.repeat(40))).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    await expect(service.handleWebhook(event, undefined)).rejects.toThrow('Token de webhook ausente');
    expect(prisma.webhookLog.create).not.toHaveBeenCalled();
  });
});
