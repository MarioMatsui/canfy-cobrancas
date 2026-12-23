/**
 * Plano de sincronização das associações produto × fitocanabinoide. Função pura.
 *
 * Regras de preservação:
 *   - associações MANUAL nunca são removidas pela automação;
 *   - a automação só cria associações AUTO, e só remove as AUTO que o cadastro
 *     deixou de sustentar;
 *   - o que um administrador retirou fica suprimido: a automação não associa de
 *     novo, ainda que o texto cite o composto;
 *   - uma seleção explícita enviada no salvamento é respeitada integralmente
 *     naquele salvamento.
 */
export type LinkSource = 'AUTO' | 'MANUAL';

export interface LinkState {
  phytocannabinoidId: string;
  source: LinkSource;
}

export interface LinkPlanInput {
  current: LinkState[];
  /** Compostos que um administrador retirou deste produto. */
  suppressedIds: string[];
  /** Compostos com presença explicitamente informada no nome/descrição. */
  detectedIds: string[];
  /** Seleção completa enviada pelo administrador neste salvamento (substitui a seleção). */
  explicitIds?: string[];
}

export interface LinkPlan {
  create: LinkState[];
  remove: string[];
  /** AUTO mantidas pelo administrador sem sustentação no texto: passam a MANUAL. */
  promoteToManual: string[];
  suppress: string[];
  unsuppress: string[];
}

export function planPhytocannabinoidLinks(input: LinkPlanInput): LinkPlan {
  const current = new Map(input.current.map((link) => [link.phytocannabinoidId, link.source]));
  const detected = new Set(input.detectedIds);
  const suppressed = new Set(input.suppressedIds);
  const plan: LinkPlan = { create: [], remove: [], promoteToManual: [], suppress: [], unsuppress: [] };

  if (input.explicitIds === undefined) {
    for (const id of detected) {
      if (!current.has(id) && !suppressed.has(id)) plan.create.push({ phytocannabinoidId: id, source: 'AUTO' });
    }
    for (const [id, source] of current) {
      if (source === 'AUTO' && !detected.has(id)) plan.remove.push(id);
    }
    return plan;
  }

  const explicit = new Set(input.explicitIds);
  for (const [id, source] of current) {
    if (!explicit.has(id)) {
      plan.remove.push(id);
      if (!suppressed.has(id)) plan.suppress.push(id);
      suppressed.add(id);
    } else if (source === 'AUTO' && !detected.has(id)) {
      plan.promoteToManual.push(id);
    }
  }
  for (const id of explicit) {
    if (suppressed.has(id)) {
      plan.unsuppress.push(id);
      suppressed.delete(id);
    }
    if (!current.has(id)) plan.create.push({ phytocannabinoidId: id, source: 'MANUAL' });
  }
  for (const id of detected) {
    if (!current.has(id) && !explicit.has(id) && !suppressed.has(id)) {
      plan.create.push({ phytocannabinoidId: id, source: 'AUTO' });
    }
  }
  return plan;
}

export function isEmptyPlan(plan: LinkPlan): boolean {
  return !plan.create.length && !plan.remove.length && !plan.promoteToManual.length &&
    !plan.suppress.length && !plan.unsuppress.length;
}
