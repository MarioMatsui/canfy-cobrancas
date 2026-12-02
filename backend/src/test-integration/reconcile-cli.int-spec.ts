import { PaymentStatus } from '@prisma/client';
import { PrismaService } from '../common/prisma/prisma.service';
import {
  normalizeSplitStatuses,
  parseArgs,
  reconcilePayments,
  webhookReport,
} from '../cli/reconcile';
import {
  FakeAsaas,
  createCharge,
  createPayment,
  createPrisma,
  createSubaccount,
  quietLogs,
  resetDatabase,
} from './harness';

const WALLET = '44444444-dddd-4ddd-8ddd-444444444444';

let prisma: PrismaService;

beforeAll(() => {
  prisma = createPrisma();
});
afterAll(async () => {
  await prisma.$disconnect();
});
beforeEach(async () => {
  quietLogs();
  await resetDatabase(prisma);
});
afterEach(() => jest.restoreAllMocks());

async function snapshot() {
  const [payments, charges, splits, logs, events] = await Promise.all([
    prisma.payment.findMany({ orderBy: { id: 'asc' } }),
    prisma.charge.findMany({ orderBy: { id: 'asc' } }),
    prisma.splitResult.findMany({ orderBy: { id: 'asc' } }),
    prisma.webhookLog.findMany({ orderBy: { id: 'asc' } }),
    prisma.paymentStateEvent.count(),
  ]);
  return JSON.stringify({ payments, charges, splits, logs, events });
}

describe('CLI de conciliação', () => {
  it('interpreta argumentos com e sem "="', () => {
    const args = parseArgs(['payments', '--from', '2026-11-01', '--to=2026-11-30', '--apply-safe']);
    expect(args.command).toBe('payments');
    expect(args.flags.get('from')).toBe('2026-11-01');
    expect(args.flags.get('to')).toBe('2026-11-30');
    expect(args.flags.get('apply-safe')).toBe(true);
  });

  it('split-status-normalize: dry-run não grava; --apply normaliza preservando o status original', async () => {
    const sub = await createSubaccount(prisma, WALLET);
    const charge = await createCharge(prisma, { splits: [{ subaccountId: sub.id, calculatedValue: '90.00' }] });
    const statuses = ['DONE', 'AWAITING_CREDIT', 'PROCESSING', 'PENDING', 'COMPLETED', 'CANCELLED', 'REFUNDED'];
    for (const status of statuses) {
      await prisma.splitResult.create({
        data: { chargeId: charge.id, receiverSubaccountId: sub.id, value: '90.00', status },
      });
    }
    const before = await snapshot();

    const dry = await normalizeSplitStatuses(prisma, false);
    expect(dry.dryRun).toBe(true);
    expect(dry.plan).toEqual(expect.arrayContaining([
      { from: 'DONE', to: 'COMPLETED', count: 1 },
      { from: 'AWAITING_CREDIT', to: 'PENDING', count: 1 },
      { from: 'PROCESSING', to: 'PENDING', count: 1 },
    ]));
    expect(dry.completedWithoutProviderEvidence).toBe(1);
    expect(await snapshot()).toBe(before);

    const applied = await normalizeSplitStatuses(prisma, true);
    expect(applied.updated).toBe(3);
    const rows = await prisma.splitResult.findMany();
    const byOriginal = Object.fromEntries(rows.map((row) => [row.providerStatus ?? row.status, row.status]));
    expect(byOriginal).toMatchObject({
      DONE: 'COMPLETED',
      AWAITING_CREDIT: 'PENDING',
      PROCESSING: 'PENDING',
      PENDING: 'PENDING',
      COMPLETED: 'COMPLETED',
      CANCELLED: 'CANCELLED',
      REFUNDED: 'REFUNDED',
    });
    const events = await prisma.paymentStateEvent.findMany({ where: { entity: 'SPLIT_RESULT' } });
    expect(events.map((event) => `${event.fromStatus}->${event.toStatus}`).sort()).toEqual([
      'AWAITING_CREDIT->PENDING',
      'DONE->COMPLETED',
      'PROCESSING->PENDING',
    ]);
    expect(events.every((event) => event.source === 'RECONCILIATION')).toBe(true);

    // Idempotente.
    expect((await normalizeSplitStatuses(prisma, true)).updated).toBe(0);
  });

  it('webhooks: relatório sem payload e reenfileiramento explícito só com --apply', async () => {
    const gaveUp = await prisma.webhookLog.create({
      data: {
        providerEventId: 'evt_1',
        event: 'PAYMENT_RECEIVED',
        payload: { id: 'evt_1', customer: 'dado sensível' },
        status: 'FAILED',
        attempts: 10,
        errorMessage: 'GAVE_UP:PROVIDER_UNAVAILABLE',
      },
    });
    await prisma.webhookLog.create({
      data: {
        providerEventId: 'evt_2',
        event: 'X',
        payload: {},
        status: 'FAILED',
        errorMessage: 'PERMANENT:INVALID_PAYLOAD',
      },
    });

    const dry = await webhookReport(prisma, 'GAVE_UP', false);
    expect(dry.failedByCode).toEqual({ GAVE_UP: 1, PERMANENT: 1 });
    expect(dry.requeue).toEqual({ selector: 'GAVE_UP', selected: 1, requeued: 0 });
    expect(JSON.stringify(dry)).not.toContain('dado sensível');
    expect((await prisma.webhookLog.findUniqueOrThrow({ where: { id: gaveUp.id } })).status).toBe('FAILED');

    const applied = await webhookReport(prisma, 'GAVE_UP', true);
    expect(applied.requeue?.requeued).toBe(1);
    const row = await prisma.webhookLog.findUniqueOrThrow({ where: { id: gaveUp.id } });
    expect(row).toMatchObject({ status: 'RECEIVED', attempts: 0 });
    expect(row.errorMessage).toBe('REQUEUED:GAVE_UP:PROVIDER_UNAVAILABLE');
    expect(row.nextAttemptAt).not.toBeNull();
  });

  it('payments: dry-run classifica sem gravar; --apply-safe aplica só transições comprovadas', async () => {
    const sub = await createSubaccount(prisma, WALLET);
    const charge = await createCharge(prisma, { splits: [{ subaccountId: sub.id, calculatedValue: '90.00' }] });
    const paidRemotely = await createPayment(prisma, charge.id, { providerPaymentId: 'pay_paid' });
    const refundedLocal = await createPayment(prisma, (await createCharge(prisma)).id, {
      providerPaymentId: 'pay_conflict',
      status: PaymentStatus.REFUNDED,
    });
    const consistent = await createPayment(prisma, (await createCharge(prisma)).id, { providerPaymentId: 'pay_ok' });
    const failedAttempt = await createPayment(prisma, (await createCharge(prisma)).id, {
      providerPaymentId: null,
      status: PaymentStatus.FAILED,
    });

    const asaas = new FakeAsaas().on('GET', /^\/payments\?dateCreated/, {
      hasMore: false,
      data: [
        { id: 'pay_paid', status: 'RECEIVED', netValue: 108, split: [{ id: 's1', walletId: WALLET, fixedValue: 90, status: 'DONE' }] },
        { id: 'pay_conflict', status: 'CONFIRMED' },
        { id: 'pay_ok', status: 'PENDING' },
        { id: 'pay_orphan', status: 'PENDING', externalReference: 'canfy-payment-00000000-0000-4000-8000-000000000000' },
        { id: 'pay_unlinked', status: 'PENDING', externalReference: 'canfy-payment-' + failedAttempt.id },
        { id: 'pay_manual', status: 'RECEIVED_IN_CASH' },
      ],
    });
    const today = new Date().toISOString().slice(0, 10);
    const before = await snapshot();

    const dry = await reconcilePayments(prisma, asaas.asService(), { from: today, to: today, applySafe: false });
    expect(dry.summary).toMatchObject({
      updatable: 1,
      divergent: 1,
      consistent: 1,
      remoteOrphanCanfy: 1,
      remoteUnlinkedAttempt: 1,
      remoteWithoutLocal: 1,
    });
    expect(await snapshot()).toBe(before);
    expect(asaas.calls.every((call) => call.method === 'GET')).toBe(true);

    const applied = await reconcilePayments(prisma, asaas.asService(), { from: today, to: today, applySafe: true });
    expect(applied.applied).toBeGreaterThanOrEqual(2);
    expect((await prisma.payment.findUniqueOrThrow({ where: { id: paidRemotely.id } })).status).toBe('RECEIVED');
    expect((await prisma.charge.findUniqueOrThrow({ where: { id: charge.id } })).orderStatus).toBe('PAID');
    const [split] = await prisma.splitResult.findMany({ where: { paymentId: paidRemotely.id } });
    expect(split).toMatchObject({ status: 'COMPLETED', providerStatus: 'DONE' });
    // Nada muda no conflito, no consistente nem na tentativa sem vínculo.
    expect((await prisma.payment.findUniqueOrThrow({ where: { id: refundedLocal.id } })).status).toBe('REFUNDED');
    expect((await prisma.payment.findUniqueOrThrow({ where: { id: consistent.id } })).status).toBe('PENDING');
    expect(await prisma.payment.findUniqueOrThrow({ where: { id: failedAttempt.id } })).toMatchObject({
      status: 'FAILED',
      providerPaymentId: null,
    });
    expect(asaas.calls.every((call) => call.method === 'GET')).toBe(true);
  });
});
