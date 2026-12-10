import { FulfillmentType, ShipmentType } from '@prisma/client';

/**
 * Classificação explícita e exaustiva das modalidades.
 *
 * Conceitos distintos (não confundir):
 *  - Modalidade de fornecedor externo (Subaccount/Product): NATIONAL | INTERNATIONAL.
 *  - Modalidade operacional do item de cobrança (ChargeItem): + CANFY.
 *  - Modalidade de frete (Shipment.type): uma linha agregada por modalidade.
 *  - Destinatário financeiro do frete: fornecedores da modalidade ou conta principal.
 *
 * Toda decisão por modalidade passa por um `switch` exaustivo: uma modalidade
 * futura quebra a compilação em vez de cair silenciosamente num ramo existente.
 */

/** Modalidades válidas para fornecedores externos e produtos do catálogo. */
export type SupplierFulfillmentType = Exclude<FulfillmentType, 'CANFY'>;

export const SUPPLIER_FULFILLMENT_TYPES: readonly SupplierFulfillmentType[] = [
  FulfillmentType.NATIONAL,
  FulfillmentType.INTERNATIONAL,
];

/** Para onde vai o valor de uma linha de frete. */
export type ShippingRecipient = 'SUPPLIERS' | 'MAIN_ACCOUNT';

export function assertNever(value: never, context: string): never {
  throw new Error('Modalidade desconhecida em ' + context + ': ' + String(value));
}

export function isSupplierFulfillment(
  value: FulfillmentType | null | undefined,
): value is SupplierFulfillmentType {
  if (value === null || value === undefined) return false;
  switch (value) {
    case FulfillmentType.NATIONAL:
    case FulfillmentType.INTERNATIONAL:
      return true;
    case FulfillmentType.CANFY:
      return false;
    default:
      return assertNever(value, 'isSupplierFulfillment');
  }
}

/**
 * Garante que uma modalidade lida de fornecedor/produto é de fornecedor externo.
 * CHECKs no banco já impedem CANFY nessas tabelas; isto é defesa em profundidade
 * e estreitamento de tipo, nunca um fallback.
 */
export function requireSupplierFulfillment(
  value: FulfillmentType,
  context: string,
): SupplierFulfillmentType {
  if (!isSupplierFulfillment(value)) {
    throw new Error('Invariante violada: modalidade ' + value + ' inválida para ' + context);
  }
  return value;
}

/** Destinatário financeiro de cada modalidade de frete. */
export function shippingRecipient(type: ShipmentType): ShippingRecipient {
  switch (type) {
    case ShipmentType.NATIONAL:
    case ShipmentType.INTERNATIONAL:
      return 'SUPPLIERS';
    case ShipmentType.CANFY:
      return 'MAIN_ACCOUNT';
    default:
      return assertNever(type, 'shippingRecipient');
  }
}

/** Modalidade de item atendida por uma linha de frete. */
export function fulfillmentOfShipment(type: ShipmentType): FulfillmentType {
  switch (type) {
    case ShipmentType.NATIONAL:
      return FulfillmentType.NATIONAL;
    case ShipmentType.INTERNATIONAL:
      return FulfillmentType.INTERNATIONAL;
    case ShipmentType.CANFY:
      return FulfillmentType.CANFY;
    default:
      return assertNever(type, 'fulfillmentOfShipment');
  }
}

/** Linha de frete correspondente à modalidade de um item. */
export function shipmentTypeOf(type: FulfillmentType): ShipmentType {
  switch (type) {
    case FulfillmentType.NATIONAL:
      return ShipmentType.NATIONAL;
    case FulfillmentType.INTERNATIONAL:
      return ShipmentType.INTERNATIONAL;
    case FulfillmentType.CANFY:
      return ShipmentType.CANFY;
    default:
      return assertNever(type, 'shipmentTypeOf');
  }
}
