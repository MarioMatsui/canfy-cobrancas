import { ConfigService } from '@nestjs/config';
import Bull, { Queue } from 'bull';
import { PrismaService } from '../common/prisma/prisma.service';
import { WebhookInboxService } from '../modules/webhooks/webhook-inbox.service';
import { WebhooksService } from '../modules/webhooks/webhooks.service';
import { createPrisma, quietLogs, resetDatabase } from './harness';

/**
 * Webhook com Redis real (INTEGRATION_REDIS_URL) e com Redis inacessível
 * (porta sem serviço). Nenhuma chamada ao Asaas.
 */
const REDIS_URL = process.env.INTEGRATION_REDIS_URL ?? 'redis://127.0.0.1:56379';
const DEAD_REDIS_URL = 'redis://127.0.0.1:1';
const SECRET = 'webhook-secret-0123456789abcdef0123456789';

let prisma: PrismaService;
const queues: Queue[] = [];

function queue(url: string, name: string): Queue {
  const created = new Bull(name, url, { redis: { maxRetriesPerRequest: null, enableReadyCheck: true } });
  created.on('error', () => undefined);
  queues.push(created);
  return created;
}

function services(q: Queue) {
  const config = {
    get: (key: string, fallback?: string) => (key === 'WEBHOOK_SECRET' ? SECRET : fallback),
  } as ConfigService;
  const inbox = new WebhookInboxService(prisma, config, q);
  return { inbox, webhooks: new WebhooksService(prisma, config, inbox) };
}

/** isReady() do Bull resolve antes de o cliente ioredis ficar "ready". */
async function waitReady(q: Queue) {
  await q.isReady();
  const client = (q as unknown as { client: { status: string } }).client;
  for (let i = 0; i < 100 && client.status !== 'ready'; i++) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  expect(client.status).toBe('ready');
}

beforeAll(() => {
  prisma = createPrisma();
});
afterAll(async () => {
  await Promise.all(queues.map((q) => q.close(true).catch(() => undefined)));
  await prisma.$disconnect();
});
beforeEach(async () => {
  quietLogs();
  await resetDatabase(prisma);
});
afterEach(() => jest.restoreAllMocks());

const payload = (id: string) => ({ id, event: 'PAYMENT_RECEIVED', payment: { id: 'pay_' + id, status: 'RECEIVED' } });

describe('Webhook com Redis real', () => {
  it('persiste e enfileira com jobId por tentativa', async () => {
    const q = queue(REDIS_URL, 'webhooks-int-' + Date.now());
    await waitReady(q);
    const { webhooks } = services(q);

    await expect(webhooks.handleWebhook(payload('evt_ok') as never, SECRET)).resolves.toEqual({ received: true });

    const log = await prisma.webhookLog.findFirstOrThrow({ where: { providerEventId: 'evt_ok' } });
    const job = await q.getJob(`wh:${log.id}:0`);
    expect(job?.data).toEqual({ webhookLogId: log.id });
    await q.empty();
  });

  it('job que falhou antes do claim (ex.: banco indisponível) não impede o reenfileiramento do evento', async () => {
    const q = queue(REDIS_URL, 'webhooks-int-stranded-' + Date.now());
    await waitReady(q);
    const { webhooks, inbox } = services(q);
    await webhooks.handleWebhook(payload('evt_stranded') as never, SECRET);
    const log = await prisma.webhookLog.findFirstOrThrow({ where: { providerEventId: 'evt_stranded' } });
    const jobId = `wh:${log.id}:0`;

    // 1ª execução: falha antes de reivindicar o log (attempts continua 0 no banco).
    let runs = 0;
    const processed: string[] = [];
    // Worker em conexão própria: as opções do cliente produtor não servem para consumir.
    const worker = new Bull(q.name, REDIS_URL);
    worker.on('error', () => undefined);
    queues.push(worker);
    void worker.process('process', async (job) => {
      runs += 1;
      if (runs === 1) throw new Error('DB_UNAVAILABLE');
      processed.push(job.data.webhookLogId);
    });
    const until = async (check: () => Promise<boolean> | boolean) => {
      for (let i = 0; i < 150; i++) {
        if (await check()) return true;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      return false;
    };
    expect(await until(async () => Boolean(await (await q.getJob(jobId))?.isFailed()))).toBe(true);
    expect((await prisma.webhookLog.findUniqueOrThrow({ where: { id: log.id } })).attempts).toBe(0);

    // O relay reenfileira com o MESMO jobId (attempts não mudou): o evento precisa ser processado.
    expect(await inbox.enqueue(log.id, 0)).toBe(true);
    expect(await until(() => processed.includes(log.id))).toBe(true);
    expect(runs).toBe(2);
  });

  it('com Redis inacessível responde em menos de 1 s e mantém o evento no banco', async () => {
    const dead = queue(DEAD_REDIS_URL, 'webhooks-dead');
    const { webhooks, inbox } = services(dead);

    const started = Date.now();
    const result = await webhooks.handleWebhook(payload('evt_down') as never, SECRET);
    const elapsed = Date.now() - started;

    expect(result).toEqual({ received: true });
    expect(elapsed).toBeLessThan(1_000);
    const log = await prisma.webhookLog.findFirstOrThrow({ where: { providerEventId: 'evt_down' } });
    expect(log.status).toBe('RECEIVED');
    expect(inbox.redisReady()).toBe(false);
    // Reentrega do Asaas enquanto o Redis está fora: deduplicada, também rápida.
    await expect(webhooks.handleWebhook(payload('evt_down') as never, SECRET)).resolves.toEqual({
      received: true,
      duplicate: true,
    });
    console.info(`[medição] webhook com Redis inacessível: ${elapsed} ms`);
  });

  it('comportamento anterior (queue.add direto) não conclui com Redis inacessível', async () => {
    const dead = queue(DEAD_REDIS_URL, 'webhooks-dead-legacy');
    const outcome = await Promise.race([
      dead.add('process', { legacy: true }).then(() => 'resolved', () => 'rejected'),
      new Promise((resolve) => setTimeout(() => resolve('still-pending-after-3s'), 3_000)),
    ]);
    expect(outcome).toBe('still-pending-after-3s');
  });

  it('eventos gravados com o Redis fora são reenfileirados pelo relay quando ele volta', async () => {
    const dead = queue(DEAD_REDIS_URL, 'webhooks-dead-relay');
    await services(dead).webhooks.handleWebhook(payload('evt_relay') as never, SECRET);
    const log = await prisma.webhookLog.findFirstOrThrow({ where: { providerEventId: 'evt_relay' } });
    // Simula o tempo mínimo de espera do relay para eventos sem agenda.
    await prisma.$executeRaw`UPDATE webhook_logs SET created_at = created_at - interval '2 minutes' WHERE id = ${log.id}`;

    const live = queue(REDIS_URL, 'webhooks-int-relay-' + Date.now());
    await waitReady(live);
    const { inbox } = services(live);

    await expect(inbox.relayDue()).resolves.toBe(1);
    expect(await live.getJob(`wh:${log.id}:0`)).not.toBeNull();
    // Segunda rodada imediata não duplica (lease de 5 min).
    await expect(inbox.relayDue()).resolves.toBe(0);
    await live.empty();
  });
});
