-- Índices de ordenação das listagens do painel (somente aditivo).
-- charges.created_at: ordenação padrão de GET /charges (ORDER BY created_at DESC LIMIT/OFFSET).
-- split_results.created_at: ordenação de GET /splits/history e do histórico financeiro da subconta.

-- CreateIndex
CREATE INDEX IF NOT EXISTS "charges_created_at_idx" ON "charges"("created_at");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "split_results_created_at_idx" ON "split_results"("created_at");
