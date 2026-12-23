import {
  PhytocannabinoidFinding,
  PhytocannabinoidRef,
  detectPhytocannabinoids,
} from './phytocannabinoid-detector';
import { LinkSource, planPhytocannabinoidLinks } from './phytocannabinoid-links';
import { SpectrumClassification, SpectrumValue, classifySpectrum } from './spectrum-classifier';

/**
 * Relatório de classificação do catálogo: o que as regras determinísticas
 * concluem sobre cada produto e o que mudaria em relação ao estado atual.
 * Função pura — serve tanto à auditoria somente leitura (API de integração)
 * quanto ao procedimento de preenchimento (banco), sempre com as mesmas regras.
 */
export interface ReportProduct {
  id: string;
  name: string;
  sku?: string | null;
  description?: string | null;
  /** Espectro hoje gravado (ausente/nulo quando ainda não existe). */
  spectrum?: SpectrumValue | null;
  spectrumSource?: LinkSource | null;
  /** Associações estruturadas atuais. `source` ausente = MANUAL (legado). */
  phytocannabinoids: Array<{ id: string; source?: LinkSource | null }>;
  suppressedPhytocannabinoidIds?: string[];
}

export interface ProductReport {
  id: string;
  name: string;
  spectrum: {
    current: SpectrumValue | null;
    currentSource: LinkSource;
    detected: SpectrumValue | null;
    status: SpectrumClassification['status'];
    decidedBy: SpectrumClassification['decidedBy'];
    /** O valor gravado mudaria (só quando a origem atual é AUTO). */
    wouldChange: boolean;
    /** Classificação manual diferente do que o cadastro sustenta. */
    manualDiffers: boolean;
    evidence: SpectrumClassification['evidence'];
    unmappedTerms: string[];
  };
  phytocannabinoids: {
    current: string[];
    detectedPresent: string[];
    wouldAdd: string[];
    wouldRemove: string[];
    /** Associação MANUAL que o texto declara ausente, ou texto que afirma e nega o mesmo composto. */
    conflicts: Array<{ name: string; reason: 'TEXT_DECLARES_ABSENT_BUT_LINKED' | 'TEXT_CONTRADICTS_ITSELF' }>;
    absent: string[];
    inconclusive: string[];
    findings: PhytocannabinoidFinding[];
  };
}

export interface CoverageCount {
  /** Produtos com o dado estruturado hoje. */
  before: number;
  /** Produtos com o dado estruturado depois de aplicar o que o relatório propõe. */
  after: number;
  beforePercent: number;
  afterPercent: number;
}

export interface CatalogReportSummary {
  products: number;
  /** Cobertura dos dados estruturados: produtos com ao menos um fitocanabinoide / com espectro. */
  coverage: { phytocannabinoids: CoverageCount; spectrum: CoverageCount };
  phytocannabinoids: {
    productsWithStructured: number;
    productsWithoutStructured: number;
    productsWithExplicitInName: number;
    productsWithExplicitInDescription: number;
    productsThatWouldGainLinks: number;
    productsWithoutStructuredThatWouldGainLinks: number;
    productsStillWithoutAny: number;
    linksToAdd: number;
    linksToRemove: number;
    productsWithConflicts: number;
    byCompound: Record<string, { structured: number; detected: number; toAdd: number }>;
  };
  spectrum: {
    explicitInName: number;
    explicitInDescriptionField: number;
    explicitInDescriptionText: number;
    explicitInSku: number;
    classified: Record<SpectrumValue, number>;
    classifiedTotal: number;
    conflicts: number;
    unknown: number;
    wouldChange: number;
    manualDiffers: number;
    decidedBy: Record<string, number>;
    unmappedTerms: Record<string, number>;
  };
}

export interface CatalogReport {
  summary: CatalogReportSummary;
  products: ProductReport[];
}

export function buildCatalogReport(products: ReportProduct[], catalog: PhytocannabinoidRef[]): CatalogReport {
  const nameOf = new Map(catalog.map((entry) => [entry.id, entry.name]));
  const label = (id: string) => nameOf.get(id) ?? id;
  const summary: CatalogReportSummary = {
    products: products.length,
    coverage: {
      phytocannabinoids: { before: 0, after: 0, beforePercent: 0, afterPercent: 0 },
      spectrum: { before: 0, after: 0, beforePercent: 0, afterPercent: 0 },
    },
    phytocannabinoids: {
      productsWithStructured: 0, productsWithoutStructured: 0,
      productsWithExplicitInName: 0, productsWithExplicitInDescription: 0,
      productsThatWouldGainLinks: 0, productsWithoutStructuredThatWouldGainLinks: 0,
      productsStillWithoutAny: 0, linksToAdd: 0, linksToRemove: 0, productsWithConflicts: 0,
      byCompound: {},
    },
    spectrum: {
      explicitInName: 0, explicitInDescriptionField: 0, explicitInDescriptionText: 0, explicitInSku: 0,
      classified: { FULL_SPECTRUM: 0, BROAD_SPECTRUM: 0, ISOLATE: 0 }, classifiedTotal: 0,
      conflicts: 0, unknown: 0, wouldChange: 0, manualDiffers: 0, decidedBy: {}, unmappedTerms: {},
    },
  };
  const compound = (name: string) =>
    (summary.phytocannabinoids.byCompound[name] ??= { structured: 0, detected: 0, toAdd: 0 });

  const reports = products.map((product): ProductReport => {
    const classification = classifySpectrum(product);
    const currentSpectrum = product.spectrum ?? null;
    const currentSource: LinkSource = product.spectrumSource ?? 'AUTO';
    const affirmed = (source: string) =>
      classification.evidence.some((item) => item.source === source && !item.discarded);
    if (affirmed('NAME')) summary.spectrum.explicitInName++;
    if (affirmed('DESCRIPTION_FIELD')) summary.spectrum.explicitInDescriptionField++;
    if (affirmed('DESCRIPTION_TEXT')) summary.spectrum.explicitInDescriptionText++;
    if (affirmed('SKU')) summary.spectrum.explicitInSku++;
    if (classification.status === 'CLASSIFIED' && classification.spectrum) {
      summary.spectrum.classified[classification.spectrum]++;
      summary.spectrum.classifiedTotal++;
      const by = classification.decidedBy ?? 'NONE';
      summary.spectrum.decidedBy[by] = (summary.spectrum.decidedBy[by] ?? 0) + 1;
    } else if (classification.status === 'CONFLICT') summary.spectrum.conflicts++;
    else summary.spectrum.unknown++;
    for (const term of classification.unmappedTerms) {
      summary.spectrum.unmappedTerms[term] = (summary.spectrum.unmappedTerms[term] ?? 0) + 1;
    }
    const wouldChange = currentSource === 'AUTO' && currentSpectrum !== classification.spectrum;
    const manualDiffers = currentSource === 'MANUAL' && currentSpectrum !== classification.spectrum &&
      classification.status !== 'UNKNOWN';
    if (wouldChange) summary.spectrum.wouldChange++;
    if (currentSpectrum) summary.coverage.spectrum.before++;
    if (currentSource === 'MANUAL' ? currentSpectrum : classification.spectrum) summary.coverage.spectrum.after++;
    if (manualDiffers) summary.spectrum.manualDiffers++;

    const findings = detectPhytocannabinoids(product, catalog);
    const present = findings.filter((finding) => finding.status === 'PRESENT');
    const current = product.phytocannabinoids.map((link) => ({
      phytocannabinoidId: link.id, source: (link.source ?? 'MANUAL') as LinkSource,
    }));
    const plan = planPhytocannabinoidLinks({
      current,
      suppressedIds: product.suppressedPhytocannabinoidIds ?? [],
      detectedIds: present.map((finding) => finding.phytocannabinoid.id),
    });
    const linked = new Set(current.map((link) => link.phytocannabinoidId));
    const conflicts: ProductReport['phytocannabinoids']['conflicts'] = [];
    for (const finding of findings) {
      if (finding.status === 'CONFLICT') {
        conflicts.push({ name: finding.phytocannabinoid.name, reason: 'TEXT_CONTRADICTS_ITSELF' });
      } else if (finding.status === 'ABSENT' && linked.has(finding.phytocannabinoid.id)) {
        conflicts.push({ name: finding.phytocannabinoid.name, reason: 'TEXT_DECLARES_ABSENT_BUT_LINKED' });
      }
    }

    const counts = summary.phytocannabinoids;
    if (current.length) counts.productsWithStructured++; else counts.productsWithoutStructured++;
    if (present.some((finding) => finding.evidence.some((item) => item.source === 'NAME' && item.kind !== 'MENTION_ONLY'))) {
      counts.productsWithExplicitInName++;
    }
    if (present.some((finding) => finding.evidence.some((item) =>
      item.source === 'DESCRIPTION' && ['QUANTITY', 'COMPOSITION', 'JOINED'].includes(item.kind)))) {
      counts.productsWithExplicitInDescription++;
    }
    if (plan.create.length) {
      counts.productsThatWouldGainLinks++;
      if (!current.length) counts.productsWithoutStructuredThatWouldGainLinks++;
    }
    if (!current.length && !plan.create.length) counts.productsStillWithoutAny++;
    if (current.length) summary.coverage.phytocannabinoids.before++;
    if (current.length - plan.remove.length + plan.create.length > 0) summary.coverage.phytocannabinoids.after++;
    counts.linksToAdd += plan.create.length;
    counts.linksToRemove += plan.remove.length;
    if (conflicts.length) counts.productsWithConflicts++;
    for (const link of current) compound(label(link.phytocannabinoidId)).structured++;
    for (const finding of present) compound(finding.phytocannabinoid.name).detected++;
    for (const link of plan.create) compound(label(link.phytocannabinoidId)).toAdd++;

    return {
      id: product.id,
      name: product.name,
      spectrum: {
        current: currentSpectrum, currentSource, detected: classification.spectrum,
        status: classification.status, decidedBy: classification.decidedBy,
        wouldChange, manualDiffers, evidence: classification.evidence, unmappedTerms: classification.unmappedTerms,
      },
      phytocannabinoids: {
        current: current.map((link) => label(link.phytocannabinoidId)).sort(),
        detectedPresent: present.map((finding) => finding.phytocannabinoid.name),
        wouldAdd: plan.create.map((link) => label(link.phytocannabinoidId)).sort(),
        wouldRemove: plan.remove.map(label).sort(),
        conflicts,
        absent: findings.filter((finding) => finding.status === 'ABSENT').map((finding) => finding.phytocannabinoid.name),
        inconclusive: findings.filter((finding) => finding.status === 'INCONCLUSIVE').map((finding) => finding.phytocannabinoid.name),
        findings,
      },
    };
  });
  const percent = (count: number) => (products.length ? Math.round((count / products.length) * 1000) / 10 : 0);
  for (const item of [summary.coverage.phytocannabinoids, summary.coverage.spectrum]) {
    item.beforePercent = percent(item.before);
    item.afterPercent = percent(item.after);
  }
  return { summary, products: reports };
}
