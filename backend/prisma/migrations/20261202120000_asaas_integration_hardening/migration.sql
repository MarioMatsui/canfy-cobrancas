-- Blindagem da integração Asaas (somente aditivo; nada é removido ou renomeado).
-- * payments/charges: agenda da sincronização periódica (claim + próxima consulta).
-- * webhook_logs: inbox durável (tentativas, próxima tentativa, lease).
-- * subaccounts: momento da última leitura confirmada de saldo e restrição de
--   recebimento de split observada no Asaas.
-- * split_results: evidência bruta do Asaas (status, motivo de cancelamento, id).
-- * payment_state_events: trilha de auditoria das mudanças de estado.
-- Colunas anuláveis ou com default constante: no PostgreSQL >= 11 são alterações
-- apenas de metadados (sem reescrita da tabela). O backend anterior continua
-- compatível com este schema.

-- AlterTable
ALTER TABLE "charges" ADD COLUMN     "provider_checked_at" TIMESTAMPTZ(6),
ADD COLUMN     "provider_next_check_at" TIMESTAMPTZ(6);

-- AlterTable
ALTER TABLE "payments" ADD COLUMN     "provider_checked_at" TIMESTAMPTZ(6),
ADD COLUMN     "provider_next_check_at" TIMESTAMPTZ(6);

-- AlterTable
ALTER TABLE "split_results" ADD COLUMN     "provider_cancellation_reason" TEXT,
ADD COLUMN     "provider_split_id" TEXT,
ADD COLUMN     "provider_status" TEXT,
ADD COLUMN     "status_updated_at" TIMESTAMPTZ(6);

-- AlterTable
ALTER TABLE "subaccounts" ADD COLUMN     "balance_synced_at" TIMESTAMPTZ(6),
ADD COLUMN     "split_restriction_cleared_at" TIMESTAMPTZ(6),
ADD COLUMN     "split_restriction_code" TEXT,
ADD COLUMN     "split_restriction_detected_at" TIMESTAMPTZ(6),
ADD COLUMN     "split_restriction_last_seen_at" TIMESTAMPTZ(6);

-- AlterTable
ALTER TABLE "webhook_logs" ADD COLUMN     "attempts" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "last_attempt_at" TIMESTAMPTZ(6),
ADD COLUMN     "locked_until" TIMESTAMPTZ(6),
ADD COLUMN     "next_attempt_at" TIMESTAMPTZ(6);

-- CreateTable
CREATE TABLE "payment_state_events" (
    "id" TEXT NOT NULL,
    "entity" TEXT NOT NULL,
    "entity_id" TEXT NOT NULL,
    "payment_id" TEXT,
    "charge_id" TEXT,
    "from_status" TEXT,
    "to_status" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "reference" TEXT,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "payment_state_events_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "payment_state_events_payment_id_idx" ON "payment_state_events"("payment_id");

-- CreateIndex
CREATE INDEX "payment_state_events_charge_id_idx" ON "payment_state_events"("charge_id");

-- CreateIndex
CREATE INDEX "payment_state_events_created_at_idx" ON "payment_state_events"("created_at");

-- CreateIndex
CREATE INDEX "charges_provider_next_check_at_idx" ON "charges"("provider_next_check_at");

-- CreateIndex
CREATE INDEX "payments_provider_next_check_at_idx" ON "payments"("provider_next_check_at");

-- CreateIndex
CREATE INDEX "webhook_logs_status_next_attempt_at_idx" ON "webhook_logs"("status", "next_attempt_at");

