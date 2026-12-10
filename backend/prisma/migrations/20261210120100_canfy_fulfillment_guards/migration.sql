-- Barreiras de integridade da modalidade Canfy. Nenhum dado é alterado:
-- todos os registros existentes já satisfazem estas restrições, pois CANFY
-- não existia antes da migration anterior.

-- Fornecedores externos (subcontas) nunca podem ser classificados como CANFY.
ALTER TABLE "subaccounts"
ADD CONSTRAINT "subaccounts_fulfillment_type_external_check"
CHECK ("fulfillment_type" IS NULL OR "fulfillment_type" IN ('NATIONAL', 'INTERNATIONAL'));

-- Produtos do catálogo nunca podem ser classificados como CANFY.
ALTER TABLE "products"
ADD CONSTRAINT "products_fulfillment_type_external_check"
CHECK ("fulfillment_type" IN ('NATIONAL', 'INTERNATIONAL'));

-- Item CANFY nunca possui fornecedor externo associado. (A recíproca não é
-- imposta no banco: itens históricos NATIONAL podem não ter fornecedor, e a
-- FK usa ON DELETE SET NULL.)
ALTER TABLE "charge_items"
ADD CONSTRAINT "charge_items_canfy_without_supplier_check"
CHECK ("fulfillment_type" <> 'CANFY' OR "supplier_subaccount_id" IS NULL);
