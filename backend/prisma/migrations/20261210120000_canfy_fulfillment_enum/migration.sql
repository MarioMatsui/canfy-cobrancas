-- Modalidade Canfy: operação própria da conta principal, sem fornecedor externo.
-- Migration exclusivamente aditiva. Nenhum registro existente é alterado.
--
-- Mantida isolada propositalmente: no PostgreSQL, um valor adicionado por
-- ALTER TYPE ... ADD VALUE não pode ser usado na mesma transação. As
-- restrições que dependem do novo valor ficam na migration seguinte.
ALTER TYPE "FulfillmentType" ADD VALUE IF NOT EXISTS 'CANFY';
ALTER TYPE "ShipmentType" ADD VALUE IF NOT EXISTS 'CANFY';
