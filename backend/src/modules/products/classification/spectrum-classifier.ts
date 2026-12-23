import { excerpt, foldText, splitClauses } from './catalog-text';

/**
 * Classificação determinística do espectro comercial de um produto a partir do
 * próprio cadastro (nome, descrição, SKU). Função pura, sem banco nem rede.
 *
 * Precedência das fontes (da mais à menos confiável):
 *   1. DESCRIPTION_FIELD — campo rotulado na descrição ("Espectro: Broad Spectrum");
 *   2. NAME              — termo de espectro no nome do produto;
 *   3. DESCRIPTION_TEXT  — menção afirmativa no texto livre da descrição;
 *   4. SKU               — somente o termo por extenso (nunca abreviações).
 *
 * As fontes 1 e 2 são "fortes": se divergirem entre si o resultado é CONFLICT e
 * o espectro fica nulo (nenhuma é escolhida arbitrariamente). As fontes 3 e 4 só
 * decidem quando não há fonte forte, e nunca a contradizem.
 *
 * Nunca é usado: concentração, quantidade de fitocanabinoides, presença ou
 * ausência de THC, marca, fornecedor, tipo, modalidade ou existência de COA.
 */

export const SPECTRUM_VALUES = ['FULL_SPECTRUM', 'BROAD_SPECTRUM', 'ISOLATE'] as const;
export type SpectrumValue = (typeof SPECTRUM_VALUES)[number];

export type SpectrumEvidenceSource = 'DESCRIPTION_FIELD' | 'NAME' | 'DESCRIPTION_TEXT' | 'SKU';

export type SpectrumDiscardReason =
  /** Negação, comparação ou texto explicativo ("ao contrário do full spectrum"). */
  | 'NEGATED_OR_COMPARATIVE'
  /** Ingrediente isolado dentro de uma fórmula que declara outro espectro. */
  | 'INGREDIENT_ISOLATE'
  /** "isolado" sem relação com o extrato ("uso isolado"). */
  | 'UNRELATED_ISOLADO';

export interface SpectrumEvidence {
  source: SpectrumEvidenceSource;
  spectrum: SpectrumValue;
  /** Trecho canônico (minúsculo, sem acentos) onde o termo foi encontrado. */
  excerpt: string;
  /** Menções descartadas ficam no relatório, mas não decidem. */
  discarded?: SpectrumDiscardReason;
}

export type SpectrumStatus =
  /** Uma única classificação sustentada pelas fontes. */
  | 'CLASSIFIED'
  /** Fontes do mesmo nível de confiança divergem: nada é atribuído. */
  | 'CONFLICT'
  /** Sem evidência suficiente. */
  | 'UNKNOWN';

export interface SpectrumClassification {
  spectrum: SpectrumValue | null;
  status: SpectrumStatus;
  /** Fonte que decidiu (nula quando não classificado). */
  decidedBy: SpectrumEvidenceSource | null;
  evidence: SpectrumEvidence[];
  /** Ocorrências de "espectro"/"spectrum" que nenhuma regra reconhece (para auditoria). */
  unmappedTerms: string[];
}

export interface SpectrumInput {
  name?: string | null;
  description?: string | null;
  sku?: string | null;
}

interface Mention {
  spectrum: SpectrumValue;
  start: number;
  end: number;
  /** Termo "isolado" em português: exige contexto de extrato fora do nome. */
  needsContext: boolean;
}

const TERMS: Array<{ spectrum: SpectrumValue; pattern: RegExp; needsContext?: boolean }> = [
  { spectrum: 'FULL_SPECTRUM', pattern: /\bfull[\s-]*spectrum\b/g },
  { spectrum: 'FULL_SPECTRUM', pattern: /\bespectro[\s-]+(?:completo|total|integral|inteiro)\b/g },
  { spectrum: 'FULL_SPECTRUM', pattern: /\bespectro[\s-]+full\b/g },
  { spectrum: 'BROAD_SPECTRUM', pattern: /\bbroad[\s-]*spectrum\b/g },
  { spectrum: 'BROAD_SPECTRUM', pattern: /\bespectro[\s-]+amplo\b/g },
  { spectrum: 'BROAD_SPECTRUM', pattern: /\bamplo[\s-]+espectro\b/g },
  { spectrum: 'BROAD_SPECTRUM', pattern: /\bespectro[\s-]+broad\b/g },
  { spectrum: 'ISOLATE', pattern: /\bisolates?\b/g },
  { spectrum: 'ISOLATE', pattern: /\bisolad[oa]s?\b/g, needsContext: true },
];

/** Valores curtos aceitos somente depois de um rótulo ("Espectro: Amplo"). */
const FIELD_VALUE_TERMS: Array<{ spectrum: SpectrumValue; pattern: RegExp }> = [
  { spectrum: 'FULL_SPECTRUM', pattern: /\b(?:full|completo|total|integral|inteiro)\b/g },
  { spectrum: 'BROAD_SPECTRUM', pattern: /\b(?:broad|amplo)\b/g },
  { spectrum: 'ISOLATE', pattern: /\bisolad[oa]s?\b|\bisolates?\b/g },
];

const FIELD_LABEL =
  /(?:^|[\n.;|•·]|\s-\s)\s*(?:tipo\s+de\s+espectro|tipo\s+de\s+extrato|tipo\s+do\s+extrato|spectrum\s+type|extract\s+type|espectro|spectrum|extrato|extract)\s*[:=]\s*([^\n;|•·]+)/g;

const CANNABINOID_WORD =
  '(?:cbd|cbg|cbn|cbc|thc|cbdv|thcv|cbda|thca|cbga|cbca|canabidiol|cannabidiol|canabigerol|cannabigerol|canabinol|cannabinol|canabinoide|cannabinoid)';

/** "isolado" ligado ao extrato: "cbd isolado", "isolado de cbd", "extrato isolado". */
const ISOLADO_BEFORE = new RegExp(`(?:${CANNABINOID_WORD}|extrato|cristal|cristais|puro)\\s+(?:\\S+\\s+){0,1}$`);
const ISOLADO_AFTER = new RegExp(`^\\s+(?:de\\s+)?${CANNABINOID_WORD}\\b`);

/** Isolado como ingrediente: "+ CBG isolate", "com CBN isolado", "isolado de CBG". */
const INGREDIENT_BEFORE = new RegExp(`${CANNABINOID_WORD}\\s*$`);
const INGREDIENT_AFTER = new RegExp(`^\\s+(?:de\\s+|of\\s+)?${CANNABINOID_WORD}\\b`);

/** Pistas de negação, comparação ou texto explicativo imediatamente antes do termo. */
const EXCLUSION_BEFORE = new RegExp(
  '(?:\\b(?:' +
    [
      'nao\\s+e', 'nao\\s+sao', 'nao\\s+eh', 'nao\\s+se\\s+trata\\s+de', 'not', "isn'?t", 'non',
      'sem\\s+ser', 'em\\s+vez\\s+de', 'ao\\s+inves\\s+de', 'instead\\s+of', 'rather\\s+than',
      'ao\\s+contrario\\s+d[eoa]s?', 'diferente\\s+d[eoa]s?', 'diferentemente\\s+d[eoa]s?', 'unlike',
      'versus', 'vs', 'comparad[oa]s?\\s+(?:a|ao|aos|as|com)', 'em\\s+comparacao\\s+(?:a|ao|aos|as|com)',
      'compared\\s+(?:to|with)', 'do\\s+que', 'than', 'alternativa\\s+(?:a|ao|aos|as)', 'alternative\\s+to',
      "what'?s",
    ].join('|') +
    ')\\b)(?:\\s+(?!(?:mas|porem|but|e\\s+sim)\\b)\\S+){0,4}\\s*$',
);

/** Oração inteira comparativa ou explicativa: nenhuma menção dela decide ("Full Spectrum vs Isolado"). */
const CLAUSE_EXCLUSION =
  /\b(?:vs|versus|diferencas?\s+entre|differences?\s+between|comparad[oa]s?|compared|em\s+comparacao|o\s+que\s+e|what\s+is)\b/;

/** Um termo listado depois de outro já excluído herda a exclusão ("full spectrum, broad e isolado"). */
const LIST_GAP = /^\s*(?:,|e|ou|and|or|\/|&|,\s*(?:e|ou|and|or))\s*$/;

function findMentions(text: string): Mention[] {
  const found: Mention[] = [];
  for (const term of TERMS) {
    term.pattern.lastIndex = 0;
    for (let match = term.pattern.exec(text); match; match = term.pattern.exec(text)) {
      found.push({
        spectrum: term.spectrum,
        start: match.index,
        end: match.index + match[0].length,
        needsContext: Boolean(term.needsContext),
      });
    }
  }
  return found.sort((a, b) => a.start - b.start);
}

function hasExtractContext(text: string, mention: Mention): boolean {
  return ISOLADO_BEFORE.test(text.slice(0, mention.start)) || ISOLADO_AFTER.test(text.slice(mention.end));
}

function isIngredientIsolate(text: string, mention: Mention): boolean {
  return INGREDIENT_BEFORE.test(text.slice(0, mention.start)) || INGREDIENT_AFTER.test(text.slice(mention.end));
}

/**
 * Evidências de uma oração. `requireContext`: fora do nome, "isolado" em
 * português só vale ligado ao extrato.
 */
function clauseEvidence(
  clause: string,
  source: SpectrumEvidenceSource,
  requireContext: boolean,
): SpectrumEvidence[] {
  const mentions = findMentions(clause);
  if (!mentions.length) return [];
  const evidence: SpectrumEvidence[] = [];
  let previousEnd = -1;
  let previousExcluded = false;
  const comparativeClause = CLAUSE_EXCLUSION.test(clause);
  const hasOtherSpectrum = mentions.some((mention) => mention.spectrum !== 'ISOLATE');

  for (const mention of mentions) {
    const base = { source, spectrum: mention.spectrum, excerpt: excerpt(clause) };
    const inheritsExclusion: boolean =
      previousExcluded && LIST_GAP.test(clause.slice(previousEnd, mention.start));
    const excluded: boolean =
      comparativeClause || inheritsExclusion || EXCLUSION_BEFORE.test(clause.slice(0, mention.start));
    previousEnd = mention.end;
    previousExcluded = excluded;

    if (excluded) {
      evidence.push({ ...base, discarded: 'NEGATED_OR_COMPARATIVE' });
    } else if (mention.spectrum === 'ISOLATE' && hasOtherSpectrum && isIngredientIsolate(clause, mention)) {
      evidence.push({ ...base, discarded: 'INGREDIENT_ISOLATE' });
    } else if (mention.needsContext && requireContext && !hasExtractContext(clause, mention)) {
      evidence.push({ ...base, discarded: 'UNRELATED_ISOLADO' });
    } else {
      evidence.push(base);
    }
  }
  return evidence;
}

function fieldEvidence(description: string): { evidence: SpectrumEvidence[]; consumed: Array<[number, number]> } {
  const evidence: SpectrumEvidence[] = [];
  const consumed: Array<[number, number]> = [];
  FIELD_LABEL.lastIndex = 0;
  for (let match = FIELD_LABEL.exec(description); match; match = FIELD_LABEL.exec(description)) {
    // O valor do campo termina na primeira frase ("Espectro: Broad Spectrum. Uso noturno.").
    const value = match[1].split(/(?<!\d)\.(?!\d)/)[0];
    const valueStart = match.index + match[0].length - match[1].length;
    const found = new Set<SpectrumValue>();
    for (const term of [...TERMS, ...FIELD_VALUE_TERMS]) {
      term.pattern.lastIndex = 0;
      if (term.pattern.test(value)) found.add(term.spectrum);
      term.pattern.lastIndex = 0;
    }
    if (!found.size) continue;
    consumed.push([match.index, valueStart + value.length]);
    const text = excerpt(description.slice(match.index, valueStart + value.length).replace(/^[\n.;|•·\s-]+/, ''));
    for (const spectrum of found) evidence.push({ source: 'DESCRIPTION_FIELD', spectrum, excerpt: text });
  }
  return { evidence, consumed };
}

function blank(text: string, ranges: Array<[number, number]>): string {
  let result = text;
  for (const [start, end] of ranges) {
    result = result.slice(0, start) + result.slice(start, end).replace(/[^\n]/g, ' ') + result.slice(end);
  }
  return result;
}

const SKU_TERMS: Array<{ spectrum: SpectrumValue; pattern: RegExp }> = [
  { spectrum: 'FULL_SPECTRUM', pattern: /full[\s_-]*spectrum/ },
  { spectrum: 'BROAD_SPECTRUM', pattern: /broad[\s_-]*spectrum/ },
  { spectrum: 'ISOLATE', pattern: /(?<![a-z])(?:isolate|isolado)(?![a-z])/ },
];

function affirmed(evidence: SpectrumEvidence[], source: SpectrumEvidenceSource): Set<SpectrumValue> {
  return new Set(evidence.filter((item) => item.source === source && !item.discarded).map((item) => item.spectrum));
}

const LABEL_ONLY = /\b(?:tipo\s+de\s+espectro|spectrum\s+type|espectro|spectrum)\s*[:=]/g;

/** Ocorrências de "espectro"/"spectrum" que nenhuma regra reconhece: vocabulário a revisar na auditoria. */
function unmapped(texts: string[]): string[] {
  const terms = new Set<string>();
  for (const text of texts) {
    let rest = text;
    for (const term of TERMS) rest = rest.replace(term.pattern, ' ');
    rest = rest.replace(LABEL_ONLY, ' ');
    for (const match of rest.matchAll(/(?:\S+[^\S\n]+){0,2}\b(?:espectro|spectrum)\b(?:[^\S\n]+\S+){0,2}/g)) {
      terms.add(excerpt(match[0], 80));
    }
  }
  return [...terms];
}

export function classifySpectrum(input: SpectrumInput): SpectrumClassification {
  const name = foldText(input.name);
  const description = foldText(input.description);
  const sku = foldText(input.sku);

  const fields = fieldEvidence(description);
  const freeText = blank(description, fields.consumed);
  const evidence: SpectrumEvidence[] = [
    ...fields.evidence,
    ...splitClauses(name).flatMap((clause) => clauseEvidence(clause, 'NAME', false)),
    ...splitClauses(freeText).flatMap((clause) => clauseEvidence(clause, 'DESCRIPTION_TEXT', true)),
  ];
  for (const term of SKU_TERMS) {
    if (term.pattern.test(sku)) evidence.push({ source: 'SKU', spectrum: term.spectrum, excerpt: excerpt(sku) });
  }

  const result = (
    spectrum: SpectrumValue | null,
    status: SpectrumStatus,
    decidedBy: SpectrumEvidenceSource | null,
  ): SpectrumClassification => ({
    spectrum, status, decidedBy, evidence, unmappedTerms: unmapped([name, description]),
  });

  const field = affirmed(evidence, 'DESCRIPTION_FIELD');
  const inName = affirmed(evidence, 'NAME');
  const strong = new Set<SpectrumValue>([...field, ...inName]);
  if (strong.size > 1) return result(null, 'CONFLICT', null);
  if (strong.size === 1) {
    const [spectrum] = [...strong];
    return result(spectrum, 'CLASSIFIED', field.size ? 'DESCRIPTION_FIELD' : 'NAME');
  }

  const inText = affirmed(evidence, 'DESCRIPTION_TEXT');
  if (inText.size > 1) return result(null, 'CONFLICT', null);
  if (inText.size === 1) return result([...inText][0], 'CLASSIFIED', 'DESCRIPTION_TEXT');

  const inSku = affirmed(evidence, 'SKU');
  if (inSku.size > 1) return result(null, 'CONFLICT', null);
  if (inSku.size === 1) return result([...inSku][0], 'CLASSIFIED', 'SKU');

  return result(null, 'UNKNOWN', null);
}
