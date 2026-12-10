/**
 * Pré-visualização financeira da tela "Nova cobrança".
 *
 * Módulo puro (sem React, sem dependências e sem aliases `@/`) para poder ser
 * importado também pelos testes de paridade do backend. O backend continua
 * sendo a autoridade financeira; este módulo apenas reproduz as mesmas regras
 * para exibição, em centavos inteiros (BigInt) com arredondamento "half-up",
 * o mesmo comportamento de `Prisma.Decimal#toDecimalPlaces(2)`.
 *
 * Regras reproduzidas:
 * - base de cada fornecedor = soma dos seus itens; base do médico = subtotal;
 * - frete Nacional/Internacional rateado entre os fornecedores da modalidade,
 *   proporcional à base, com o centavo remanescente no último fornecedor;
 * - frete Canfy nunca é rateado: permanece integralmente na conta principal;
 * - desconto reduz apenas a margem comercial da Canfy.
 */

export type PreviewOrderKind = 'PRODUCT' | 'CONSULTATION';
export type PreviewFulfillment = 'NATIONAL' | 'INTERNATIONAL' | 'CANFY';
export type PreviewCalculationType = 'PERCENTAGE' | 'FIXED';
export type PreviewDiscountType = 'NONE' | 'PERCENTAGE' | 'FIXED';
export type PreviewDecimal = string | number;

export interface PreviewItem {
  quantity: number;
  unitPrice: PreviewDecimal;
  /** Modalidade resolvida; null enquanto o item não tem fornecedor/modalidade. */
  fulfillment: PreviewFulfillment | null;
  /** Fornecedor real do item; sempre null para item Canfy. */
  supplierId: string | null;
}

export interface PreviewSplitDraft {
  mode: PreviewCalculationType;
  value: PreviewDecimal;
}

export interface PreviewInput {
  orderKind: PreviewOrderKind;
  items: PreviewItem[];
  doctorId: string | null;
  /** Repasses editados na tela; destinatário sem rascunho usa o percentual padrão. */
  splitDrafts: Record<string, PreviewSplitDraft | undefined>;
  percentages: {
    productSupplier: PreviewDecimal;
    productDoctor: PreviewDecimal;
    consultationDoctor: PreviewDecimal;
  };
  /** Valores já interpretados; `undefined` significa "não informado". */
  shipping: {
    national?: PreviewDecimal;
    international?: PreviewDecimal;
    canfy?: PreviewDecimal;
    internationalDefault: PreviewDecimal;
  };
  discount: { type: PreviewDiscountType; value: PreviewDecimal };
}

export interface PreviewSplit {
  id: string;
  recipientType: 'SUPPLIER' | 'DOCTOR';
  basis: number;
  defaultPercentage: number;
  mode: PreviewCalculationType;
  rawValue: number;
  commercialValue: number;
  shippingValue: number;
  calculatedValue: number;
}

export interface ChargePreview {
  subtotal: number;
  hasNational: boolean;
  hasInternational: boolean;
  hasCanfy: boolean;
  shipping: {
    national: number;
    international: number;
    canfy: number;
    total: number;
    /** Frete Nacional + Internacional, destinado aos fornecedores. */
    suppliers: number;
    /** Frete Canfy, retido pela conta principal. */
    mainAccount: number;
  };
  splits: PreviewSplit[];
  commercialDistributed: number;
  distributed: number;
  platformMarginBeforeDiscount: number;
  maxDiscount: number;
  discountAmount: number;
  total: number;
  mainValue: number;
}

/* ------------------------------------------------------------------ */
/* Aritmética decimal exata                                             */
/* ------------------------------------------------------------------ */

type Fraction = { num: bigint; den: bigint };

const ZERO = BigInt(0);
const TWO = BigInt(2);
const HUNDRED = BigInt(100);

/** Converte um decimal (string ou número) em fração exata; inválido vira null. */
export function parseDecimal(value: PreviewDecimal | null | undefined): Fraction | null {
  if (value === null || value === undefined) return null;
  let text: string;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return null;
    text = String(value);
    if (/e/i.test(text)) text = value.toFixed(20);
  } else {
    text = value.trim();
  }
  const match = /^([+-]?)(\d*)(?:\.(\d*))?$/.exec(text);
  if (!match || (match[2] === '' && (match[3] ?? '') === '')) return null;
  const decimals = match[3] ?? '';
  const digits = (match[2] || '0') + decimals;
  let num = BigInt(digits);
  if (match[1] === '-') num = -num;
  return { num, den: BigInt('1' + '0'.repeat(decimals.length)) };
}

/** Arredondamento half-up (para longe do zero no empate) de num/den, den > 0. */
function roundHalfUp(num: bigint, den: bigint): bigint {
  const negative = num < ZERO;
  const abs = negative ? -num : num;
  const rounded = (TWO * abs + den) / (TWO * den);
  return negative ? -rounded : rounded;
}

/** Valor monetário em centavos, arredondado a 2 casas como no backend. */
function toCents(value: PreviewDecimal | null | undefined): bigint {
  const parsed = parseDecimal(value);
  if (!parsed) return ZERO;
  return roundHalfUp(parsed.num * HUNDRED, parsed.den);
}

/** `percent(base, pct)` do backend: base × pct / 100, arredondado a 2 casas. */
function percentOf(baseCents: bigint, percentageCents: bigint): bigint {
  return roundHalfUp(baseCents * percentageCents, HUNDRED * HUNDRED);
}

function reais(cents: bigint): number {
  return Number(cents) / 100;
}

/* ------------------------------------------------------------------ */
/* Interpretação dos campos de frete                                    */
/* ------------------------------------------------------------------ */

export type ShippingFieldParse =
  | { kind: 'absent' }
  | { kind: 'value'; value: string }
  | { kind: 'invalid' };

/**
 * Interpreta um campo de frete digitado: vazio = não informado; "0" = zero
 * explícito; negativo, não numérico ou com mais de 2 casas = inválido.
 */
export function parseShippingField(raw: string): ShippingFieldParse {
  const text = raw.trim().replace(',', '.');
  if (text === '') return { kind: 'absent' };
  if (!/^\d+(\.\d{1,2})?$/.test(text)) return { kind: 'invalid' };
  return { kind: 'value', value: text };
}

/* ------------------------------------------------------------------ */
/* Cálculo                                                              */
/* ------------------------------------------------------------------ */

export function computeChargePreview(input: PreviewInput): ChargePreview {
  const isProduct = input.orderKind === 'PRODUCT';
  // Como no backend: preço unitário arredondado a 2 casas × quantidade inteira.
  const lines = input.items.map((item) => ({
    ...item,
    lineCents: toCents(item.unitPrice) * BigInt(Math.trunc(item.quantity) || 0),
  }));
  const subtotal = lines.reduce((sum, line) => sum + line.lineCents, ZERO);

  const has = (fulfillment: PreviewFulfillment) =>
    isProduct && lines.some((line) => line.fulfillment === fulfillment);
  const hasNational = has('NATIONAL');
  const hasInternational = has('INTERNATIONAL');
  const hasCanfy = has('CANFY');

  const national = hasNational ? toCents(input.shipping.national ?? 0) : ZERO;
  const international = hasInternational
    ? toCents(input.shipping.international ?? input.shipping.internationalDefault)
    : ZERO;
  const canfy = hasCanfy ? toCents(input.shipping.canfy ?? 0) : ZERO;

  // Rateio do frete de fornecedores (o frete Canfy nunca entra aqui).
  const shippingBySupplier = new Map<string, bigint>();
  const allocate = (fulfillment: 'NATIONAL' | 'INTERNATIONAL', amount: bigint) => {
    if (amount <= ZERO) return;
    const bases = new Map<string, bigint>();
    for (const line of lines) {
      if (line.fulfillment !== fulfillment || !line.supplierId) continue;
      bases.set(line.supplierId, (bases.get(line.supplierId) ?? ZERO) + line.lineCents);
    }
    const entries = Array.from(bases.entries());
    const totalBasis = entries.reduce((sum, [, basis]) => sum + basis, ZERO);
    if (entries.length === 0 || totalBasis <= ZERO) return;
    let allocated = ZERO;
    entries.forEach(([supplierId, basis], index) => {
      const remaining = amount - allocated;
      const proportional = roundHalfUp(amount * basis, totalBasis);
      const share =
        index === entries.length - 1 ? remaining : proportional > remaining ? remaining : proportional;
      allocated += share;
      shippingBySupplier.set(supplierId, (shippingBySupplier.get(supplierId) ?? ZERO) + share);
    });
  };
  allocate('NATIONAL', national);
  allocate('INTERNATIONAL', international);

  type Row = { id: string; recipientType: 'SUPPLIER' | 'DOCTOR'; basis: bigint; defaultPct: PreviewDecimal };
  const rows: Row[] = [];
  if (isProduct) {
    const supplierBases = new Map<string, bigint>();
    for (const line of lines) {
      if (!line.supplierId) continue;
      supplierBases.set(line.supplierId, (supplierBases.get(line.supplierId) ?? ZERO) + line.lineCents);
    }
    supplierBases.forEach((basis, id) =>
      rows.push({ id, recipientType: 'SUPPLIER', basis, defaultPct: input.percentages.productSupplier }),
    );
  }
  if (input.doctorId) {
    rows.push({
      id: input.doctorId,
      recipientType: 'DOCTOR',
      basis: subtotal,
      defaultPct: isProduct ? input.percentages.productDoctor : input.percentages.consultationDoctor,
    });
  }

  const splits = rows.map((row) => {
    const draft = input.splitDrafts[row.id] ?? { mode: 'PERCENTAGE' as const, value: row.defaultPct };
    const raw = toCents(draft.value);
    const commercial = draft.mode === 'PERCENTAGE' ? percentOf(row.basis, raw) : raw;
    const shippingValue = row.recipientType === 'SUPPLIER' ? (shippingBySupplier.get(row.id) ?? ZERO) : ZERO;
    return { row, draft, raw, commercial, shippingValue, calculated: commercial + shippingValue };
  });

  const commercialDistributed = splits.reduce((sum, split) => sum + split.commercial, ZERO);
  const distributed = splits.reduce((sum, split) => sum + split.calculated, ZERO);
  const margin = subtotal - commercialDistributed;

  const discountRaw = toCents(input.discount.value);
  const discount =
    input.discount.type === 'PERCENTAGE'
      ? percentOf(subtotal, discountRaw)
      : input.discount.type === 'FIXED'
        ? discountRaw
        : ZERO;

  const shippingTotal = national + international + canfy;
  const total = subtotal - discount + shippingTotal;

  return {
    subtotal: reais(subtotal),
    hasNational,
    hasInternational,
    hasCanfy,
    shipping: {
      national: reais(national),
      international: reais(international),
      canfy: reais(canfy),
      total: reais(shippingTotal),
      suppliers: reais(national + international),
      mainAccount: reais(canfy),
    },
    splits: splits.map((split) => ({
      id: split.row.id,
      recipientType: split.row.recipientType,
      basis: reais(split.row.basis),
      defaultPercentage: Number(split.row.defaultPct),
      mode: split.draft.mode,
      rawValue: reais(split.raw),
      commercialValue: reais(split.commercial),
      shippingValue: reais(split.shippingValue),
      calculatedValue: reais(split.calculated),
    })),
    commercialDistributed: reais(commercialDistributed),
    distributed: reais(distributed),
    platformMarginBeforeDiscount: reais(margin),
    maxDiscount: reais(margin > ZERO ? margin : ZERO),
    discountAmount: reais(discount),
    total: reais(total),
    mainValue: reais(total - distributed),
  };
}
