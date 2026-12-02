import { PaymentStatus } from '@prisma/client';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/**
 * Quando consultar novamente um pagamento no Asaas (contingência do webhook).
 *
 * O webhook é o caminho primário. A consulta periódica cobre entregas
 * perdidas: frequente quando o cliente provavelmente acabou de pagar e cada
 * vez mais espaçada para cobranças antigas. Pagamentos encerrados saem da
 * agenda (NULL), exceto pagos com repasse ainda não liquidado.
 */
export function nextProviderCheckAt(
  args: {
    status: PaymentStatus | string;
    createdAt: Date;
    paidAt?: Date | null;
    installments?: number;
    pendingSplits?: boolean;
  },
  now = new Date(),
): Date | null {
  const status = args.status;
  if (status === PaymentStatus.PENDING || status === PaymentStatus.OVERDUE) {
    const age = now.getTime() - args.createdAt.getTime();
    const interval =
      age < HOUR ? 5 * MINUTE
      : age < DAY ? 30 * MINUTE
      : age < 7 * DAY ? 3 * HOUR
      : age < 30 * DAY ? 12 * HOUR
      : DAY;
    return new Date(now.getTime() + interval);
  }
  if (
    (status === PaymentStatus.CONFIRMED || status === PaymentStatus.RECEIVED) &&
    args.pendingSplits
  ) {
    // Cartão parcelado liquida uma parcela por mês; acompanha até o fim
    // previsto com folga. Depois disso, só conciliação manual.
    const since = (args.paidAt ?? args.createdAt).getTime();
    const limit = since + Math.max(1, args.installments ?? 1) * 31 * DAY + 15 * DAY;
    return now.getTime() > limit ? null : new Date(now.getTime() + DAY);
  }
  return null;
}
