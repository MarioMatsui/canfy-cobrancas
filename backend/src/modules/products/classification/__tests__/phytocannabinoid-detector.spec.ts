import { DEFAULT_PHYTOCANNABINOIDS } from '../../../../cli/classify-products';
import { PhytocannabinoidRef, detectPhytocannabinoids } from '../phytocannabinoid-detector';

const CATALOG: PhytocannabinoidRef[] = DEFAULT_PHYTOCANNABINOIDS;

/** { CBD: 'PRESENT', THC: 'ABSENT', ... } */
const statusOf = (name: string | null, description?: string | null, catalog = CATALOG) =>
  Object.fromEntries(
    detectPhytocannabinoids({ name, description }, catalog).map((finding) => [finding.phytocannabinoid.name, finding.status]),
  );
const present = (name: string | null, description?: string | null, catalog = CATALOG) =>
  Object.entries(statusOf(name, description, catalog))
    .filter(([, status]) => status === 'PRESENT').map(([key]) => key).sort();

describe('detectPhytocannabinoids', () => {
  it('exemplo real: CBD e CBN pela concentração; melatonina não é fitocanabinoide', () => {
    const findings = detectPhytocannabinoids({
      name: 'Alma Lab Broad Spectrum Sleep Oil 750mg CBN + 750mg CBD/30ml',
      description: 'Espectro: Broad Spectrum\n1 gota = 1,25 mg CBD + 1,25 mg CBN + 0,05 mg melatonina',
    }, CATALOG);
    expect(findings.map((finding) => [finding.phytocannabinoid.name, finding.status])).toEqual([
      ['CBD', 'PRESENT'], ['CBN', 'PRESENT'],
    ]);
    expect(findings.every((finding) => finding.evidence.every((item) => item.kind === 'QUANTITY'))).toBe(true);
  });

  it('não deduz compostos a partir do espectro', () => {
    expect(statusOf('Canna River Broad Spectrum Calm Tincture – 7500mg/60ml')).toEqual({});
    expect(statusOf('Full Spectrum Oil 3000mg', 'Extrato de espectro completo com todos os canabinoides.')).toEqual({});
  });

  describe('formatos de concentração e separadores', () => {
    it.each([
      ['CBD 3000mg', ['CBD']],
      ['3000 mg CBD', ['CBD']],
      ['3000mg de CBD por frasco', ['CBD']],
      ['750mg CBN + 750mg CBD', ['CBD', 'CBN']],
      ['CBD3000mg', ['CBD']],
      ['CBD: 20 mg/ml', ['CBD']],
      ['CBD (1.500 mg)', ['CBD']],
      ['10% CBG', ['CBG']],
      ['THC 2,5mg | CBD 25mg', ['CBD', 'THC']],
      ['CBD 20mg/ml THC 1mg/ml', ['CBD', 'THC']],
      ['1500mg/30ml CBG', ['CBG']],
    ])('descrição "%s" → %j', (description, expected) => {
      expect(present('Produto', description)).toEqual(expected);
    });

    it.each([
      ['Oil CBD:CBG 1:1', ['CBD', 'CBG']],
      ['Tincture CBD/CBN 1500mg', ['CBD', 'CBN']],
      ['Gummies CBD + THC', ['CBD', 'THC']],
      ['Sleep CBD & CBN Capsules', ['CBD', 'CBN']],
    ])('nome "%s" → %j', (name, expected) => {
      expect(present(name)).toEqual(expected);
    });

    it('união de siglas também vale na descrição', () => {
      expect(present('Produto', 'Proporção CBD:THC de 20:1.')).toEqual(['CBD', 'THC']);
    });
  });

  describe('nomes completos e sinônimos', () => {
    it.each([
      ['Óleo de Canabidiol 200mg/ml', ['CBD']],
      ['Cannabidiol Oil 1000mg', ['CBD']],
      ['Canabigerol 500mg', ['CBG']],
      ['Cannabigerol Tincture', ['CBG']],
      ['Canabinol Sleep 300mg', ['CBN']],
      ['Cannabinol Night Oil', ['CBN']],
      ['Tetrahidrocanabinol 10mg', ['THC']],
      ['Delta-9 THC Gummies 5mg', ['THC']],
      ['Δ9-THC 5mg Gummies', ['THC']],
      ['Ácido canabidiólico 300mg', ['CBDA']],
    ])('nome "%s" → %j', (name, expected) => {
      expect(present(name)).toEqual(expected);
    });

    it('"canabinol" não é achado dentro de "tetrahidrocanabinol" nem em "canabinoides"', () => {
      expect(statusOf('Tetrahidrocanabinol 10mg')).toEqual({ THC: 'PRESENT' });
      expect(statusOf('Mix de canabinoides 1000mg')).toEqual({});
    });
  });

  describe('cada sigla é uma palavra inteira', () => {
    it.each([
      ['CBDV Oil 500mg', ['CBDV']],
      ['CBDA Tincture 1000mg', ['CBDA']],
      ['THCA Flower', ['THCA']],
      ['THCV Energy Gummies', ['THCV']],
      ['CBGA + CBDA Raw Oil', ['CBDA', 'CBGA']],
      ['CBCA Extract', ['CBCA']],
      ['CBD-A Raw Oil 600mg', ['CBDA']],
      ['THC-V Capsules', ['THCV']],
    ])('nome "%s" → só %j', (name, expected) => {
      expect(present(name)).toEqual(expected);
      expect(Object.keys(statusOf(name)).sort()).toEqual(expected);
    });

    it('distingue o composto base das variantes quando ambos aparecem', () => {
      expect(present('CBD 1000mg + CBDA 500mg + CBDV 50mg Oil')).toEqual(['CBD', 'CBDA', 'CBDV']);
      expect(present('THC 5mg + THCV 5mg + THCA 2mg')).toEqual(['THC', 'THCA', 'THCV']);
      expect(present('CBG 500mg CBGA 100mg')).toEqual(['CBG', 'CBGA']);
      expect(present('CBC 100mg e CBCA 20mg', null)).toEqual(['CBC', 'CBCA']);
    });

    it('sigla dentro de marca ou palavra não conta', () => {
      expect(statusOf('CBDistillery Relief Oil')).toEqual({});
      expect(statusOf('CBDfx Calming Tincture')).toEqual({});
      expect(statusOf('Kit ABCBD')).toEqual({});
    });
  });

  describe('negações declaram ausência', () => {
    it.each([
      'THC Free', 'THC-Free', 'Free of THC', 'Sem THC', 'Zero THC', 'THC 0 mg', 'THC 0mg', 'THC 0%', 'THC: 0,0%',
      '0% THC', '0 mg de THC', 'THC não detectado', 'Não contém THC', 'THC: ND', 'THC: N.D.', 'No THC',
      'Non-THC', 'THC not detected', 'Non-detectable THC', 'Without THC', 'Contains no THC', 'Livre de THC',
      'Isento de THC', 'Sem adição de THC', 'THC ausente', 'THC removido',
    ])('"%s" no nome e na descrição', (text) => {
      expect([text, statusOf(`CBD Oil 1000mg ${text}`)]).toEqual([text, { CBD: 'PRESENT', THC: 'ABSENT' }]);
      expect([text, statusOf('Oil', `CBD 1000mg. ${text}.`)]).toEqual([text, { CBD: 'PRESENT', THC: 'ABSENT' }]);
    });

    it('negação coordenada alcança os compostos ligados por "e/ou/nem"; vírgula sozinha não', () => {
      expect(statusOf('Oil', 'Sem THC ou CBN.')).toEqual({ THC: 'ABSENT', CBN: 'ABSENT' });
      expect(statusOf('Oil', 'Não contém THC nem CBC.')).toEqual({ THC: 'ABSENT', CBC: 'ABSENT' });
      expect(statusOf('Oil', 'Sem THC, CBD 500mg.')).toEqual({ THC: 'ABSENT', CBD: 'PRESENT' });
      expect(statusOf('Oil', 'Sem THC e CBD 500mg.')).toEqual({ THC: 'ABSENT', CBD: 'PRESENT' });
    });

    it('a concentração pertence à sigla a que está colada', () => {
      expect(statusOf('Oil', 'THC 0mg CBD 500mg')).toEqual({ THC: 'ABSENT', CBD: 'PRESENT' });
      expect(statusOf('CBD Isolate Tincture 1000mg THC-Free')).toEqual({ CBD: 'PRESENT', THC: 'ABSENT' });
    });

    it('"no CBD" em português não é negação fora do início de um trecho', () => {
      expect(statusOf('Óleo CBD 1000mg', 'Os benefícios encontrados no CBD são estudados.')).toEqual({ CBD: 'PRESENT' });
      expect(statusOf('Oil', 'Broad spectrum, no THC.')).toEqual({ THC: 'ABSENT' });
    });
  });

  describe('limites e traços são inconclusivos', () => {
    it.each([
      'THC < 0,3%', 'THC <0.3%', 'THC ≤ 0,2%', 'Limite máximo de THC', 'Pode conter traços de THC',
      'Menos de 0,3% de THC', 'Less than 0.3% THC', 'Até 0,3% de THC', 'Traços de THC', 'May contain traces of THC',
      'THC máx. 0,2%', 'Up to 0.3% THC', 'Below 0.3% THC',
    ])('"%s"', (text) => {
      expect([text, statusOf('CBD Oil 1000mg', `${text}.`)]).toEqual([text, { CBD: 'PRESENT', THC: 'INCONCLUSIVE' }]);
    });

    it('outro isômero não comprova o composto do catálogo', () => {
      expect(statusOf('Delta-8 THC Gummies 25mg')).toEqual({ THC: 'INCONCLUSIVE' });
      expect(statusOf('Δ8-THC Cartridge')).toEqual({ THC: 'INCONCLUSIVE' });
    });

    it('menção em texto corrido não comprova presença', () => {
      expect(statusOf('Sleep Gummies', 'O CBN é estudado por seus efeitos no sono.')).toEqual({ CBN: 'INCONCLUSIVE' });
      expect(statusOf('Calm Oil', 'Equilibra os efeitos do THC.')).toEqual({ THC: 'INCONCLUSIVE' });
    });

    it('palavras que contêm "ate"/"under" não viram limite', () => {
      expect(statusOf('Gummies', 'Chocolate 20mg CBD.')).toEqual({ CBD: 'PRESENT' });
      expect(statusOf('CBD Max 3000mg Oil')).toEqual({ CBD: 'PRESENT' });
    });
  });

  describe('composição declarada', () => {
    it.each([
      ['Canabinoides: CBD, CBG e CBN.', ['CBD', 'CBG', 'CBN']],
      ['Composição: CBD, CBC', ['CBC', 'CBD']],
      ['Contém CBD e CBN.', ['CBD', 'CBN']],
      ['Contains CBD, CBG and CBN.', ['CBD', 'CBG', 'CBN']],
      ['Rico em CBG.', ['CBG']],
      ['Formulado com CBD e CBN para a noite.', ['CBD', 'CBN']],
      ['Fitocanabinoides: Canabidiol, Canabigerol', ['CBD', 'CBG']],
    ])('"%s" → %j', (description, expected) => {
      expect(present('Produto', description)).toEqual(expected);
    });
  });

  describe('conflitos', () => {
    it('nome afirma e descrição nega: conflito, sem presença', () => {
      expect(statusOf('THC 5mg Gummies', 'THC Free.')).toEqual({ THC: 'CONFLICT' });
      expect(present('THC 5mg Gummies', 'THC Free.')).toEqual([]);
    });

    it('concentração explícita prevalece sobre limite genérico', () => {
      expect(statusOf('Oil', 'THC < 0,3%. THC 2mg por ml.')).toEqual({ THC: 'PRESENT' });
    });
  });

  describe('dados ausentes e duplicações', () => {
    it.each([[null, null], ['', ''], ['Óleo Calmante 30ml', 'Frasco com conta-gotas.']])('%j / %j → nada', (name, description) => {
      expect(detectPhytocannabinoids({ name, description }, CATALOG)).toEqual([]);
    });

    it('várias menções do mesmo composto geram um único resultado', () => {
      const findings = detectPhytocannabinoids({ name: 'CBD Oil CBD 1000mg', description: 'CBD 1000mg. Canabidiol 33mg/ml.' }, CATALOG);
      expect(findings).toHaveLength(1);
      expect(findings[0]).toMatchObject({ status: 'PRESENT' });
      expect(findings[0].evidence.length).toBe(4);
    });

    it('HTML e acentos na descrição', () => {
      expect(present('Oil', '<p>Cont&eacute;m <b>CBD</b> e <b>CBN</b></p><p>N&atilde;o cont&eacute;m THC</p>')).toEqual(['CBD', 'CBN']);
    });
  });

  describe('vocabulário vem do catálogo global', () => {
    const custom: PhytocannabinoidRef[] = [
      ...CATALOG,
      { id: 'x1', name: 'CBDP', normalizedName: 'cbdp', fullName: 'Canabidiforol' },
      { id: 'x2', name: 'Terpenos da planta', normalizedName: 'terpenos da planta', fullName: null },
    ];

    it('fitocanabinoide cadastrado depois é reconhecido pela sigla e pelo nome completo', () => {
      expect(present('CBDP Oil 100mg', null, custom)).toEqual(['CBDP']);
      expect(present('Óleo de Canabidiforol', null, custom)).toEqual(['CBDP']);
      expect(present('CBD Oil 100mg', null, custom)).toEqual(['CBD']);
    });

    it('termo livre do catálogo que não é sigla não é procurado no texto', () => {
      expect(statusOf('Óleo com terpenos da planta', null, custom)).toEqual({});
    });

    it('sem catálogo nada é identificado', () => {
      expect(detectPhytocannabinoids({ name: 'CBD Oil' }, [])).toEqual([]);
    });
  });

  // Padrões encontrados na auditoria do catálogo real (dezembro/2026).
  describe('calibração com o catálogo real', () => {
    const D8: PhytocannabinoidRef = {
      id: '2bff15c7-71fc-4a90-877b-1fb44c4a6173', name: 'D8 THC', normalizedName: 'd8 thc', fullName: null,
    };
    const WITH_D8 = [...CATALOG, D8];

    it('"D9" e "Delta 9" com concentração são o THC do catálogo', () => {
      expect(present('Nui CBD Gummy 15 mg D9 + 15 mg CBD - 30 uni',
        'Espectro: Full Spectrum Dose por gota / mg por porção: 15 mg D9 + 15 mg CBD por gummy')).toEqual(['CBD', 'THC']);
      expect(present('Gummies', '5mg Delta 9 por gummy')).toEqual(['THC']);
      expect(present('Gummies', '5mg Delta9 THC por gummy, com CBC e CBD')).toEqual(['THC']);
    });

    it('"D9" não é lido dentro de códigos nem de outros números', () => {
      expect(statusOf('Vaporizador D90 Pro')).toEqual({});
      expect(statusOf('Modelo 3D9 500mg')).toEqual({});
      expect(statusOf('Kit AD9', 'Código D95 - 10 unidades')).toEqual({});
    });

    it('Delta-8 só é reportado quando o administrador cadastrou o composto, e nunca como THC', () => {
      expect(statusOf('Canna River D8 Gummy 25mg - Blue razz - 30 Gummies', '25mg Delta8 por gummy')).toEqual({});
      expect(statusOf('Canna River D8 Gummy 25mg - Blue razz - 30 Gummies', '25mg Delta8 por gummy', WITH_D8))
        .toEqual({ 'D8 THC': 'PRESENT' });
      expect(statusOf('Canna River D8 Tincture - 1000mg/15ml - Natural', 'Espectro: Full Spectrum', WITH_D8))
        .toEqual({ 'D8 THC': 'PRESENT' });
      expect(statusOf('Delta-8 THC Gummies 25mg', null, WITH_D8)).toEqual({ 'D8 THC': 'PRESENT' });
      expect(statusOf('Gummies', 'Sem Delta-8 THC', WITH_D8)).toEqual({ 'D8 THC': 'ABSENT' });
    });

    it('sigla cadastrada com espaço é encontrada como palavra inteira', () => {
      const custom: PhytocannabinoidRef = { id: 'x', name: 'CBD X', normalizedName: 'cbd x', fullName: null };
      expect(present('Oil 100mg CBD-X', null, [custom])).toEqual(['CBD X']);
      expect(statusOf('Oil 100mg CBD Xtra', null, [custom])).toEqual({});
    });

    it('limite de THC ("≤ 0,75 mg THC") continua inconclusivo, e menção em link não comprova', () => {
      expect(statusOf('Bluebird Botanicals Classic CBD Oil Soft Gels - 30 Soft Gels',
        'Espectro: Full Spectrum Dose por gota / mg por porção: 15 mg CBD + ≤ 0,75 mg THC por cápsula mole'))
        .toEqual({ CBD: 'PRESENT', THC: 'INCONCLUSIVE' });
      expect(statusOf('Canna River Broad Spectrum Ultra Classic - 20000mg/120ml - Natural',
        'Espectro: Broad Spectrum Link do produto: https://www.cannariver.com/products/cbd-ultra-classic-tincture'))
        .toEqual({ CBD: 'INCONCLUSIVE' });
    });
  });
});
