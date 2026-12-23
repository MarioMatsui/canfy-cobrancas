-- Espectro comercial do produto e origem (automática ou manual) das classificações do catálogo.
-- Somente acréscimos: nenhuma linha existente de produtos, preços, cobranças ou splits é alterada.
--   * products.spectrum nasce NULO (não informado) para todos os produtos: nenhum valor é presumido.
--     A classificação dos produtos existentes é feita pelo procedimento controlado
--     `node scripts/classify-products.cjs` (dry-run por padrão), nunca por esta migration.
--   * As associações de fitocanabinoides existentes passam a constar como MANUAL (foram cadastradas
--     por administradores) e por isso nunca são removidas pela automação.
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
