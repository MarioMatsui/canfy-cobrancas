-- Espectro comercial do produto e origem (automática ou manual) das classificações do catálogo.
-- Somente acréscimos: nenhuma linha existente de produtos, preços, cobranças ou splits é alterada.
--   * products.spectrum nasce NULO (não informado) para todos os produtos: nenhum valor é presumido.
--     A classificação dos produtos existentes é feita pelo procedimento controlado
--     `node scripts/classify-products.cjs` (dry-run por padrão), nunca por esta migration.
--   * As associações de fitocanabinoides existentes passam a constar como MANUAL (foram cadastradas
--     por administradores) e por isso nunca são removidas pela automação.
--   * product_classification_runs / product_classification_changes: diário do preenchimento em lote
--     (uma linha por alteração gravada), para auditar e desfazer somente o que uma execução alterou.
-- ADD COLUMN com DEFAULT constante é alteração apenas de catálogo no PostgreSQL 11+ (sem reescrita).

CREATE TYPE "ProductSpectrum" AS ENUM ('FULL_SPECTRUM', 'BROAD_SPECTRUM', 'ISOLATE');
CREATE TYPE "ProductClassificationSource" AS ENUM ('AUTO', 'MANUAL');

ALTER TABLE "products"
  ADD COLUMN "spectrum" "ProductSpectrum",
  ADD COLUMN "spectrum_source" "ProductClassificationSource" NOT NULL DEFAULT 'AUTO';

CREATE INDEX "products_spectrum_idx" ON "products" ("spectrum");

ALTER TABLE "product_phytocannabinoids"
  ADD COLUMN "source" "ProductClassificationSource" NOT NULL DEFAULT 'MANUAL';

CREATE TABLE "product_phytocannabinoid_suppressions" (
  "product_id" TEXT NOT NULL,
  "phytocannabinoid_id" TEXT NOT NULL,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "product_phytocannabinoid_suppressions_pkey"
    PRIMARY KEY ("product_id", "phytocannabinoid_id")
);

ALTER TABLE "product_phytocannabinoid_suppressions"
  ADD CONSTRAINT "product_phytocannabinoid_suppressions_product_id_fkey"
  FOREIGN KEY ("product_id") REFERENCES "products"("id")
  ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "product_phytocannabinoid_suppressions"
  ADD CONSTRAINT "product_phytocannabinoid_suppressions_phytocannabinoid_id_fkey"
  FOREIGN KEY ("phytocannabinoid_id") REFERENCES "phytocannabinoids"("id")
  ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TYPE "ProductClassificationChangeKind" AS ENUM ('SPECTRUM', 'LINK_ADDED', 'LINK_REMOVED');

CREATE TABLE "product_classification_runs" (
  "id" TEXT NOT NULL,
  "started_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "finished_at" TIMESTAMPTZ(6),
  "reverted_at" TIMESTAMPTZ(6),
  CONSTRAINT "product_classification_runs_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "product_classification_changes" (
  "id" SERIAL NOT NULL,
  "run_id" TEXT NOT NULL,
  "product_id" TEXT NOT NULL,
  "kind" "ProductClassificationChangeKind" NOT NULL,
  "phytocannabinoid_id" TEXT,
  "previous_spectrum" "ProductSpectrum",
  "new_spectrum" "ProductSpectrum",
  "product_updated_at" TIMESTAMPTZ(6) NOT NULL,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "reverted_at" TIMESTAMPTZ(6),
  CONSTRAINT "product_classification_changes_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "product_classification_changes_run_id_idx" ON "product_classification_changes" ("run_id");
CREATE INDEX "product_classification_changes_product_id_idx" ON "product_classification_changes" ("product_id");

ALTER TABLE "product_classification_changes"
  ADD CONSTRAINT "product_classification_changes_run_id_fkey"
  FOREIGN KEY ("run_id") REFERENCES "product_classification_runs"("id")
  ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "product_classification_changes"
  ADD CONSTRAINT "product_classification_changes_product_id_fkey"
  FOREIGN KEY ("product_id") REFERENCES "products"("id")
  ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "product_classification_changes"
  ADD CONSTRAINT "product_classification_changes_phytocannabinoid_id_fkey"
  FOREIGN KEY ("phytocannabinoid_id") REFERENCES "phytocannabinoids"("id")
  ON DELETE CASCADE ON UPDATE CASCADE;
