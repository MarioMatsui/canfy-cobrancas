import { isEmptyPlan, planPhytocannabinoidLinks } from '../phytocannabinoid-links';

const auto = (id: string) => ({ phytocannabinoidId: id, source: 'AUTO' as const });
const manual = (id: string) => ({ phytocannabinoidId: id, source: 'MANUAL' as const });

describe('planPhytocannabinoidLinks — sem seleção explícita (automação)', () => {
  it('associa o que o texto informa e ainda não está associado', () => {
    const plan = planPhytocannabinoidLinks({ current: [], suppressedIds: [], detectedIds: ['cbd', 'cbn'] });
    expect(plan).toEqual({ create: [auto('cbd'), auto('cbn')], remove: [], promoteToManual: [], suppress: [], unsuppress: [] });
  });

  it('não duplica associações existentes nem troca a origem de uma associação manual', () => {
    const plan = planPhytocannabinoidLinks({
      current: [manual('cbd'), auto('cbn')], suppressedIds: [], detectedIds: ['cbd', 'cbn'],
    });
    expect(isEmptyPlan(plan)).toBe(true);
  });

  it('remove só a associação automática que o texto deixou de sustentar', () => {
    const plan = planPhytocannabinoidLinks({
      current: [manual('thc'), auto('cbn'), auto('cbd')], suppressedIds: [], detectedIds: ['cbd'],
    });
    expect(plan.remove).toEqual(['cbn']);
    expect(plan.create).toEqual([]);
  });

  it('nunca associa de novo o que um administrador retirou', () => {
    const plan = planPhytocannabinoidLinks({ current: [], suppressedIds: ['cbn'], detectedIds: ['cbd', 'cbn'] });
    expect(plan.create).toEqual([auto('cbd')]);
    expect(plan.unsuppress).toEqual([]);
  });

  it('é idempotente: aplicar o plano e planejar de novo não gera alterações', () => {
    const first = planPhytocannabinoidLinks({ current: [auto('cbg')], suppressedIds: [], detectedIds: ['cbd'] });
    const current = [
      ...[auto('cbg')].filter((link) => !first.remove.includes(link.phytocannabinoidId)),
      ...first.create,
    ];
    expect(isEmptyPlan(planPhytocannabinoidLinks({ current, suppressedIds: [], detectedIds: ['cbd'] }))).toBe(true);
  });
});

describe('planPhytocannabinoidLinks — com a seleção do administrador', () => {
  it('o que sai da seleção é removido e suprimido, seja qual for a origem', () => {
    const plan = planPhytocannabinoidLinks({
      current: [auto('cbd'), auto('cbn'), manual('thc')], suppressedIds: [], detectedIds: ['cbd', 'cbn'], explicitIds: ['cbd'],
    });
    expect(plan.remove.sort()).toEqual(['cbn', 'thc']);
    expect(plan.suppress.sort()).toEqual(['cbn', 'thc']);
    // O CBN é citado no texto, mas acabou de ser retirado: não volta como automático.
    expect(plan.create).toEqual([]);
  });

  it('o que entra na seleção é manual e deixa de estar suprimido', () => {
    const plan = planPhytocannabinoidLinks({
      current: [], suppressedIds: ['cbn'], detectedIds: [], explicitIds: ['cbn', 'thc'],
    });
    expect(plan.create).toEqual([manual('cbn'), manual('thc')]);
    expect(plan.unsuppress).toEqual(['cbn']);
  });

  it('associação automática mantida sem sustentação no texto passa a manual', () => {
    const plan = planPhytocannabinoidLinks({
      current: [auto('cbg'), auto('cbd')], suppressedIds: [], detectedIds: ['cbd'], explicitIds: ['cbg', 'cbd'],
    });
    expect(plan.promoteToManual).toEqual(['cbg']);
    expect(plan.remove).toEqual([]);
  });

  it('o texto ainda completa a seleção com o que não estava associado nem suprimido', () => {
    const plan = planPhytocannabinoidLinks({
      current: [manual('thc')], suppressedIds: ['cbc'], detectedIds: ['cbd', 'cbc'], explicitIds: ['thc'],
    });
    expect(plan.create).toEqual([auto('cbd')]);
  });

  it('seleção vazia remove e suprime tudo o que estava associado', () => {
    const plan = planPhytocannabinoidLinks({
      current: [auto('cbd'), manual('thc')], suppressedIds: [], detectedIds: ['cbd'], explicitIds: [],
    });
    expect(plan.remove.sort()).toEqual(['cbd', 'thc']);
    expect(plan.suppress.sort()).toEqual(['cbd', 'thc']);
    expect(plan.create).toEqual([]);
  });

  it('seleção idêntica ao estado atual não gera alterações', () => {
    const plan = planPhytocannabinoidLinks({
      current: [auto('cbd'), manual('thc')], suppressedIds: [], detectedIds: ['cbd'], explicitIds: ['thc', 'cbd'],
    });
    expect(isEmptyPlan(plan)).toBe(true);
  });
});
