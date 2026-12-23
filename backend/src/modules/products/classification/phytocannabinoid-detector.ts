import { excerpt, foldText, splitClauses } from './catalog-text';

/**
 * Identificação determinística dos fitocanabinoides declarados no cadastro de
 * um produto (nome e descrição). Função pura, sem banco nem rede.
 *
 * O vocabulário é o catálogo global `phytocannabinoids` (sigla e nome completo
 * de cada registro), acrescido de sinônimos confiáveis das siglas conhecidas.
 * Ingredientes fora desse catálogo (melatonina, terpenos, vitaminas) nunca são
 * reportados.
 *
 * Cada composto é procurado como palavra inteira: "CBD" não é encontrado dentro
 * de "CBDV"/"CBDA", nem "THC" dentro de "THCA"/"THCV".
 *
 * Uma menção só comprova presença quando é explícita:
 *   - no NOME do produto (identidade comercial), salvo negação;
 *   - com concentração maior que zero ("750mg CBN", "CBD 3000 mg", "CBD: 20 mg/ml");
 *   - em composição declarada ("Canabinoides: CBD, CBG", "contém CBD e CBN");
 *   - unida a outro composto ("CBD:CBG", "CBD/CBN", "CBD + THC").
 * Negações ("THC Free", "sem THC", "THC 0%") declaram ausência. Limites e
 * traços ("THC < 0,3%", "pode conter traços") são inconclusivos. O espectro do
 * produto nunca é usado para inferir compostos.
 */

export interface PhytocannabinoidRef {
  id: string;
  name: string;
  normalizedName: string;
  fullName: string | null;
}

export type PhytocannabinoidStatus =
  /** Presença explicitamente informada. */
  | 'PRESENT'
  /** Ausência declarada. */
  | 'ABSENT'
  /** Citado, mas sem comprovar presença nem ausência. */
  | 'INCONCLUSIVE'
  /** O cadastro afirma presença e ausência do mesmo composto. */
  | 'CONFLICT';

export type PhytocannabinoidEvidenceKind =
  | 'NAME_MENTION'
  | 'QUANTITY'
  | 'COMPOSITION'
  | 'JOINED'
  | 'DECLARED_ABSENT'
  | 'LIMIT_OR_TRACE'
  | 'OTHER_ISOMER'
  | 'MENTION_ONLY';

export interface PhytocannabinoidEvidence {
  source: 'NAME' | 'DESCRIPTION';
  kind: PhytocannabinoidEvidenceKind;
  excerpt: string;
}

export interface PhytocannabinoidFinding {
  phytocannabinoid: PhytocannabinoidRef;
  status: PhytocannabinoidStatus;
  evidence: PhytocannabinoidEvidence[];
}

export interface PhytocannabinoidInput {
  name?: string | null;
  description?: string | null;
}

/** Sinônimos por sigla canônica (texto já sem acentos e em minúsculas). */
const KNOWN_ALIASES: Record<string, string[]> = {
  cbd: ['canabidiol', 'cannabidiol'],
  thc: [
    'tetrahidrocanabinol', 'tetra-hidrocanabinol', 'tetrahydrocannabinol',
    'delta-9-thc', 'delta 9 thc', 'delta-9 thc', 'delta9-thc', 'delta9 thc', 'd9-thc', 'd9 thc',
    'delta-9-tetrahidrocanabinol', 'delta-9-tetrahydrocannabinol',
    // Delta-9 é o próprio THC: "15 mg D9 + 15 mg CBD" (forma usada no catálogo real).
    'delta 9', 'd9',
  ],
  cbg: ['canabigerol', 'cannabigerol'],
  cbn: ['canabinol', 'cannabinol'],
  cbc: ['canabicromeno', 'cannabichromene'],
  thcv: ['tetrahidrocanabivarina', 'tetra-hidrocanabivarina', 'tetrahydrocannabivarin'],
  cbdv: ['canabidivarina', 'cannabidivarin'],
  cbda: ['acido canabidiolico', 'cannabidiolic acid'],
  thca: ['acido tetrahidrocanabinolico', 'acido tetra-hidrocanabinolico', 'tetrahydrocannabinolic acid'],
  cbga: ['acido canabigerolico', 'cannabigerolic acid'],
  cbca: ['acido canabicromenico', 'cannabichromenic acid'],
};

/**
 * Isômeros que só existem no vocabulário quando o administrador os cadastra (ex.: "D8 THC").
 * A chave é a sigla cadastrada sem espaços nem hífens; sem esse cadastro, "Delta-8" não é reportado
 * (e nunca conta como o THC do catálogo).
 */
const ISOMER_ALIASES: Array<{ symbols: string[]; aliases: string[] }> = [
  { symbols: ['d8', 'd8thc', 'delta8', 'delta8thc'], aliases: ['d8', 'd8 thc', 'delta 8', 'delta 8 thc'] },
  { symbols: ['d10', 'd10thc', 'delta10', 'delta10thc'], aliases: ['d10', 'd10 thc', 'delta 10', 'delta 10 thc'] },
];

/** Siglas compostas com hífen: "CBD-A" é CBDA, não CBD. */
const HYPHENATED_SYMBOL = /(?<![a-z0-9])(cbd|thc|cbg|cbc|cbn)-(va|a|v)(?![a-z0-9])/g;

const UNIT = '(?:mg\\s?/\\s?ml|mg\\s?/\\s?g|mg|mcg|ug|g|%|ppm)';
const NUMBER = '\\d+(?:[.,]\\d+)*';
const QUANTITY_BEFORE = new RegExp(
  `(${NUMBER})\\s?${UNIT}(?:\\s?/\\s?\\d+\\s?ml)?\\s*(?:de\\s+|of\\s+|em\\s+)?\\(?$`,
);
const QUANTITY_AFTER = new RegExp(
  `^\\s*(?:isolate\\s+|isolado\\s+)?(?:[:=(-]\\s*)?(?:total\\s+)?(${NUMBER})\\s?${UNIT}(?![a-z])`,
);

const ABSENT_FILLERS =
  '(?:(?:de|do|of|any|qualquer|nenhum|tracos\\s+de|traces\\s+of|adicao\\s+de|added|detectable|levels?\\s+of|niveis\\s+de)\\s+){0,2}';
const ABSENT_BEFORE = new RegExp(
  '(?:^|[^a-z0-9])(?:' +
    [
      'sem', 'zero', 'without', 'with\\s+no', 'has\\s+no', 'have\\s+no', 'free\\s+of', 'free\\s+from', 'livre\\s+de', 'isent[oa]s?\\s+de',
      'nao\\s+contem', 'nao\\s+possui', 'nao\\s+tem', 'nao\\s+ha', "does\\s+not\\s+contain", "doesn'?t\\s+contain",
      'contains\\s+no', 'ausencia\\s+de', 'absence\\s+of', 'remocao\\s+d[eo]',
      'non[\\s-]?detect(?:able|ed)', 'undetect(?:able|ed)', 'indetectavel', 'nao\\s+detectavel',
    ].join('|') +
    ')\\s+' + ABSENT_FILLERS + '\\(?$',
);
/**
 * "no" isolado é negação em inglês ("No THC") e contração em português ("no CBD"):
 * vale em qualquer ponto do nome, e na descrição só no início de um trecho.
 */
const NO_BEFORE_NAME = new RegExp('(?:^|[^a-z0-9])no\\s+' + ABSENT_FILLERS + '$');
const NO_BEFORE_DESCRIPTION = new RegExp('(?:^|[,(:-]\\s*)no\\s+' + ABSENT_FILLERS + '$');
/** Prefixo "non-" colado à sigla: "non-THC". */
const NON_PREFIX = /(?<![a-z])non[\s-]$/;

const ZERO = '0(?:[.,]0+)?';
/** Ausência declarada por palavra logo depois da sigla: "THC Free", "THC: ND", "THC não detectado". */
const ABSENT_AFTER = new RegExp(
  '^\\s*(?:[-:=(]\\s*)?(?:' +
    [
      'free(?![a-z])', 'zero(?![a-z])',
      'n\\.?\\s?d\\.?(?![a-z0-9])', 'nao\\s+detectad[oa]', 'not\\s+detected', 'non[\\s-]?detect(?:able|ed)',
      'undetect(?:able|ed)', 'indetectavel', 'ausente', 'absent', 'removid[oa]', 'removed', 'isent[oa]',
    ].join('|') +
    ')',
);
const LIMIT_BEFORE = new RegExp(
  '(?<![a-z])(?:' +
    [
      '<', '≤', '<=', 'menos\\s+de', 'menor\\s+que', 'inferior\\s+a', 'less\\s+than', 'below', 'under',
      'abaixo\\s+de', 'ate', 'up\\s+to', 'maximo\\s+de', 'max\\.', 'no\\s+maximo', 'limite(?:\\s+maximo)?(?:\\s+legal)?\\s+de',
      'tracos?\\s+de', 'traces?\\s+of', 'trace\\s+amounts?\\s+of', 'pode(?:m)?\\s+conter', 'may\\s+contain',
    ].join('|') +
    `)\\s*(?:${NUMBER}\\s?${UNIT}\\s*)?(?:(?:de|do|of|tracos\\s+de|traces\\s+of)\\s+){0,2}$`,
);
const LIMIT_AFTER = new RegExp(
  '^\\s*(?:[:=(-]\\s*)?(?:' +
    [
      '<', '≤', '<=', 'menor\\s+que', 'inferior\\s+a', 'abaixo\\s+de', 'less\\s+than', 'below', 'under',
      'ate(?![a-z])', 'up\\s+to', `max(?:imo)?\\.?\\s*(?:de\\s+)?${NUMBER}\\s?%`, 'no\\s+maximo',
      'tracos?(?![a-z])', 'traces?(?![a-z])',
    ].join('|') +
    ')',
);

/** Outro isômero logo antes da sigla ("delta-8 THC") não comprova o composto do catálogo. */
const OTHER_ISOMER_BEFORE = /(?:delta[\s-]?(?:8|10)|d(?:8|10))[\s-]*$/;

const COMPOSITION_BEFORE = new RegExp(
  '(?:' +
    [
      '(?:composicao|canabinoides|cannabinoids|fitocanabinoides|phytocannabinoids|ativos|principios\\s+ativos|ingredientes\\s+ativos|active\\s+ingredients)\\s*:',
      '\\b(?:contem|contendo|contains|containing|ric[oa]\\s+em|rich\\s+in|infused\\s+with|infundid[oa]\\s+com|formulad[oa]\\s+com|formulated\\s+with|enriquecid[oa]\\s+com|enriched\\s+with|combina|combinacao\\s+de|blend\\s+of|a\\s+base\\s+de)',
    ].join('|') +
    ')\\s*$',
);

/** Entre dois compostos de uma composição ou de uma negação: "CBD, CBG e CBN". */
const LIST_GAP = /^\s*(?:,|e|ou|and|or|\/|&|\+|,\s*(?:e|ou|and|or))\s*$/;
/** Coordenação explícita que propaga uma negação: "sem THC ou CBN" (vírgula sozinha não propaga). */
const COORDINATION_GAP = /^\s*(?:e|ou|and|or|nem|\/|&|,\s*(?:e|ou|and|or|nem))\s*$/;
/** União direta de siglas: "CBD:CBG", "CBD/CBN", "CBD + THC", "CBD & CBG", com proporção opcional. */
const JOIN_GAP = /^\s*(?:\d+\s*:\s*\d+\s*)?[:/+&]\s*(?:\d+\s*:\s*\d+\s*)?$/;

interface Vocabulary {
  ref: PhytocannabinoidRef;
  patterns: RegExp[];
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function aliasPattern(alias: string): RegExp {
  const body = escapeRegExp(alias).replace(/[\s-]+/g, '[\\s-]*');
  // Sinônimo com dígito ("d9", "delta 8") não pode casar dentro de um número ou código ("d90", "3d9").
  const edge = /\d/.test(alias) ? 'a-z0-9' : 'a-z';
  return new RegExp(`(?<![${edge}])${body}(?![${edge}])`, 'g');
}

function buildVocabulary(catalog: PhytocannabinoidRef[]): Vocabulary[] {
  return catalog.map((ref) => {
    const symbol = foldText(ref.normalizedName || ref.name);
    const aliases = new Set<string>();
    // Sigla: curta, alfanumérica e com letra ("CBD", "THCV", "CBDP"), em até três partes ("D8 THC").
    // Termos livres só pelo nome completo.
    if (/^[a-z0-9]+(?:[ -][a-z0-9]+){0,2}$/.test(symbol) && symbol.length <= 12 && /[a-z]/.test(symbol)) aliases.add(symbol);
    const full = foldText(ref.fullName);
    if (full.length >= 6) aliases.add(full);
    for (const alias of KNOWN_ALIASES[symbol] ?? []) aliases.add(alias);
    const compact = symbol.replace(/[ -]/g, '');
    for (const isomer of ISOMER_ALIASES) {
      if (isomer.symbols.includes(compact)) for (const alias of isomer.aliases) aliases.add(alias);
    }
    return { ref, patterns: [...aliases].map(aliasPattern) };
  });
}

interface Mention {
  entry: Vocabulary;
  start: number;
  end: number;
}

function findMentions(clause: string, vocabulary: Vocabulary[]): Mention[] {
  const found: Mention[] = [];
  for (const entry of vocabulary) {
    for (const pattern of entry.patterns) {
      pattern.lastIndex = 0;
      for (let match = pattern.exec(clause); match; match = pattern.exec(clause)) {
        found.push({ entry, start: match.index, end: match.index + match[0].length });
      }
    }
  }
  found.sort((a, b) => a.start - b.start || b.end - a.end);
  // Um sinônimo longo contém a sigla ("delta-9-thc" contém "thc"): fica só a menção mais longa.
  const kept: Mention[] = [];
  for (const mention of found) {
    const last = kept[kept.length - 1];
    if (last && mention.start < last.end) continue;
    kept.push(mention);
  }
  return kept;
}

const isPositive = (quantity: string) => /[1-9]/.test(quantity);

type Verdict = { kind: PhytocannabinoidEvidenceKind; status: 'PRESENT' | 'ABSENT' | 'NONE' };

function judgeClause(clause: string, source: 'NAME' | 'DESCRIPTION', mentions: Mention[]): Verdict[] {
  const verdicts: Verdict[] = [];
  let compositionOpen = false;
  /** Fim da concentração que a sigla anterior tomou para si ("THC 0mg" em "THC 0mg CBD 500mg"). */
  let consumedUntil = 0;
  const noBefore = source === 'NAME' ? NO_BEFORE_NAME : NO_BEFORE_DESCRIPTION;

  mentions.forEach((mention, index) => {
    const previous = index > 0 ? mentions[index - 1] : null;
    const next = mentions[index + 1] ?? null;
    const before = clause.slice(0, mention.start);
    const after = clause.slice(mention.end);
    const gapBefore = previous ? clause.slice(previous.end, mention.start) : null;
    const previousVerdict = index > 0 ? verdicts[index - 1] : null;

    // Cada concentração pertence a uma única sigla. A que vem depois da sigla é dela, salvo quando a
    // sigla já tem a sua antes e a seguinte está colada à próxima sigla ("750mg CBD 0mg THC").
    const beforeMatch = QUANTITY_BEFORE.exec(before);
    const ownBefore = beforeMatch && beforeMatch.index >= consumedUntil ? beforeMatch : null;
    const afterMatch = QUANTITY_AFTER.exec(after);
    const afterBelongsToNext =
      afterMatch !== null && next !== null && ownBefore !== null &&
      /^\s*(?:de\s+|of\s+)?$/.test(clause.slice(mention.end + afterMatch[0].length, next.start));
    const quantityAfter = afterMatch !== null && !afterBelongsToNext ? afterMatch : null;
    const quantityBefore = quantityAfter === null ? ownBefore : null;
    if (quantityAfter) consumedUntil = mention.end + quantityAfter[0].length;
    const quantity = quantityAfter ?? quantityBefore;
    const hasPositiveQuantity = quantity !== null && isPositive(quantity[1]);
    const hasZeroQuantity = quantity !== null && !isPositive(quantity[1]);
    const declaredAbsent =
      ABSENT_BEFORE.test(before) || noBefore.test(before) || NON_PREFIX.test(before) ||
      ABSENT_AFTER.test(after) || hasZeroQuantity;

    let verdict: Verdict;
    if (declaredAbsent) {
      verdict = { kind: 'DECLARED_ABSENT', status: 'ABSENT' };
    } else if (LIMIT_BEFORE.test(before) || LIMIT_AFTER.test(after)) {
      verdict = { kind: 'LIMIT_OR_TRACE', status: 'NONE' };
    } else if (OTHER_ISOMER_BEFORE.test(before)) {
      verdict = { kind: 'OTHER_ISOMER', status: 'NONE' };
    } else if (hasPositiveQuantity) {
      verdict = { kind: 'QUANTITY', status: 'PRESENT' };
    } else if (
      previousVerdict?.kind === 'DECLARED_ABSENT' && gapBefore !== null && COORDINATION_GAP.test(gapBefore)
    ) {
      // "sem THC ou CBN", "free of THC and CBN".
      verdict = { kind: 'DECLARED_ABSENT', status: 'ABSENT' };
    } else if (
      previousVerdict?.kind === 'LIMIT_OR_TRACE' && gapBefore !== null && COORDINATION_GAP.test(gapBefore)
    ) {
      verdict = { kind: 'LIMIT_OR_TRACE', status: 'NONE' };
    } else if (COMPOSITION_BEFORE.test(before) || (compositionOpen && gapBefore !== null && LIST_GAP.test(gapBefore))) {
      verdict = { kind: 'COMPOSITION', status: 'PRESENT' };
    } else if (
      (gapBefore !== null && JOIN_GAP.test(gapBefore) && previousVerdict?.status !== 'ABSENT') ||
      (next !== null && JOIN_GAP.test(clause.slice(mention.end, next.start)))
    ) {
      verdict = { kind: 'JOINED', status: 'PRESENT' };
    } else if (source === 'NAME') {
      verdict = { kind: 'NAME_MENTION', status: 'PRESENT' };
    } else {
      verdict = { kind: 'MENTION_ONLY', status: 'NONE' };
    }
    compositionOpen = verdict.kind === 'COMPOSITION';
    verdicts.push(verdict);
  });

  // União com um composto declarado ausente ou limitado não comprova presença ("THC-free/CBD").
  mentions.forEach((mention, index) => {
    const verdict = verdicts[index];
    if (verdict.kind !== 'JOINED') return;
    const next = mentions[index + 1];
    const joinedToNext = next && JOIN_GAP.test(clause.slice(mention.end, next.start));
    const joinedToPrevious = index > 0 && JOIN_GAP.test(clause.slice(mentions[index - 1].end, mention.start));
    const partners = [joinedToNext ? verdicts[index + 1] : null, joinedToPrevious ? verdicts[index - 1] : null]
      .filter((item): item is Verdict => item !== null);
    if (partners.length && partners.every((item) => item.status !== 'PRESENT')) {
      verdicts[index] = source === 'NAME'
        ? { kind: 'NAME_MENTION', status: 'PRESENT' }
        : { kind: 'MENTION_ONLY', status: 'NONE' };
    }
  });
  return verdicts;
}

export function detectPhytocannabinoids(
  input: PhytocannabinoidInput,
  catalog: PhytocannabinoidRef[],
): PhytocannabinoidFinding[] {
  const vocabulary = buildVocabulary(catalog);
  const collected = new Map<string, { ref: PhytocannabinoidRef; evidence: PhytocannabinoidEvidence[]; statuses: Set<string> }>();

  const scan = (raw: string | null | undefined, source: 'NAME' | 'DESCRIPTION') => {
    const folded = foldText(raw).replace(HYPHENATED_SYMBOL, '$1$2');
    for (const clause of splitClauses(folded)) {
      const mentions = findMentions(clause, vocabulary);
      if (!mentions.length) continue;
      const verdicts = judgeClause(clause, source, mentions);
      mentions.forEach((mention, index) => {
        const { ref } = mention.entry;
        const entry = collected.get(ref.id) ?? { ref, evidence: [], statuses: new Set<string>() };
        entry.evidence.push({ source, kind: verdicts[index].kind, excerpt: excerpt(clause) });
        entry.statuses.add(verdicts[index].status);
        collected.set(ref.id, entry);
      });
    }
  };
  scan(input.name, 'NAME');
  scan(input.description, 'DESCRIPTION');

  return [...collected.values()]
    .map(({ ref, evidence, statuses }): PhytocannabinoidFinding => {
      const present = statuses.has('PRESENT');
      const absent = statuses.has('ABSENT');
      const status: PhytocannabinoidStatus =
        present && absent ? 'CONFLICT' : present ? 'PRESENT' : absent ? 'ABSENT' : 'INCONCLUSIVE';
      return { phytocannabinoid: ref, status, evidence };
    })
    .sort((a, b) => a.phytocannabinoid.name.localeCompare(b.phytocannabinoid.name, 'pt-BR'));
}

/** IDs dos compostos com presença explicitamente informada. */
export function detectedPresentIds(findings: PhytocannabinoidFinding[]): string[] {
  return findings.filter((finding) => finding.status === 'PRESENT').map((finding) => finding.phytocannabinoid.id);
}
