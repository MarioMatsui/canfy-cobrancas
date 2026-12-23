import { classifySpectrum } from '../spectrum-classifier';

const spectrumOf = (name: string | null, description?: string | null, sku?: string | null) =>
  classifySpectrum({ name, description, sku });

describe('classifySpectrum', () => {
  describe('exemplos reais do catálogo', () => {
    it('Alma Lab: campo "Espectro: Broad Spectrum" na descrição e termo no nome', () => {
      const result = spectrumOf(
        'Alma Lab Broad Spectrum Sleep Oil 750mg CBN + 750mg CBD/30ml',
        'Espectro: Broad Spectrum\n1 gota = 1,25 mg CBD + 1,25 mg CBN + 0,05 mg melatonina',
      );
      expect(result).toMatchObject({ spectrum: 'BROAD_SPECTRUM', status: 'CLASSIFIED', decidedBy: 'DESCRIPTION_FIELD' });
    });

    it('Canna River: termo no nome basta', () => {
      expect(spectrumOf('Canna River Broad Spectrum Calm Tincture – 7500mg/60ml')).toMatchObject({
        spectrum: 'BROAD_SPECTRUM', status: 'CLASSIFIED', decidedBy: 'NAME',
      });
    });
  });

  describe('termos e normalização', () => {
    it.each([
      ['Full Spectrum CBD Oil', 'FULL_SPECTRUM'],
      ['FULL-SPECTRUM Tincture', 'FULL_SPECTRUM'],
      ['Óleo full   spectrum 3000mg', 'FULL_SPECTRUM'],
      ['Óleo FullSpectrum 1000mg', 'FULL_SPECTRUM'],
      ['Óleo CBD Espectro Completo', 'FULL_SPECTRUM'],
      ['Óleo de espectro total 30ml', 'FULL_SPECTRUM'],
      ['Broad Spectrum Gummies', 'BROAD_SPECTRUM'],
      ['broad-spectrum gummies', 'BROAD_SPECTRUM'],
      ['Goma de Espectro Amplo', 'BROAD_SPECTRUM'],
      ['Cápsula Amplo Espectro 25mg', 'BROAD_SPECTRUM'],
      ['CBD Isolate Tincture 1000mg', 'ISOLATE'],
      ['Óleo CBD Isolado 3000mg', 'ISOLATE'],
      ['Canabidiol isolado 99%', 'ISOLATE'],
      ['Isolate Gummies 25mg', 'ISOLATE'],
    ])('nome "%s" → %s', (name, expected) => {
      expect(spectrumOf(name)).toMatchObject({ spectrum: expected, status: 'CLASSIFIED', decidedBy: 'NAME' });
    });

    it('aceita valores curtos somente depois do rótulo', () => {
      expect(spectrumOf('Óleo X', 'Espectro: Amplo').spectrum).toBe('BROAD_SPECTRUM');
      expect(spectrumOf('Óleo X', 'Tipo de espectro: completo').spectrum).toBe('FULL_SPECTRUM');
      expect(spectrumOf('Óleo X', 'Spectrum type = Isolate').spectrum).toBe('ISOLATE');
      expect(spectrumOf('Óleo X', 'Tipo de extrato: Full Spectrum').spectrum).toBe('FULL_SPECTRUM');
      // Fora de um rótulo, "amplo" e "completo" não dizem nada sobre o espectro.
      expect(spectrumOf('Óleo X', 'Amplo uso noturno. Kit completo.').spectrum).toBeNull();
    });

    it('lê o campo em qualquer linha, com pontuação e texto ao redor', () => {
      const description = 'Volume: 30 ml\nConcentração: 25 mg/ml\nEspectro:   Broad-Spectrum.  Uso noturno.\nSabor: menta';
      expect(spectrumOf('Sleep Oil', description)).toMatchObject({
        spectrum: 'BROAD_SPECTRUM', decidedBy: 'DESCRIPTION_FIELD',
      });
      expect(spectrumOf('Sleep Oil', 'Sabor: menta | Espectro: Full Spectrum | 30 ml').spectrum).toBe('FULL_SPECTRUM');
    });

    it('descrição em HTML', () => {
      const html = '<p><strong>Espectro:</strong>&nbsp;Broad Spectrum</p><ul><li>30&nbsp;ml</li></ul>';
      expect(spectrumOf('Sleep Oil', html)).toMatchObject({ spectrum: 'BROAD_SPECTRUM', decidedBy: 'DESCRIPTION_FIELD' });
      expect(spectrumOf('Oil', '<div>&Oacute;leo de <b>espectro completo</b><br/>Frasco 30ml</div>').spectrum)
        .toBe('FULL_SPECTRUM');
    });

    it('descrição em inglês e em português, em texto livre', () => {
      expect(spectrumOf('Calm Oil', 'This full spectrum extract is made from organic hemp.')).toMatchObject({
        spectrum: 'FULL_SPECTRUM', decidedBy: 'DESCRIPTION_TEXT',
      });
      expect(spectrumOf('Óleo Calm', 'Extrato de espectro amplo, obtido de cânhamo orgânico.').spectrum)
        .toBe('BROAD_SPECTRUM');
    });
  });

  describe('sem evidência suficiente', () => {
    it.each([
      [null, null],
      ['', ''],
      ['Óleo CBD 3000mg', null],
      ['Óleo CBD 3000mg', 'Frasco de 30 ml com conta-gotas.'],
      ['Goma CBD 25 mg', 'Sem THC. 30 unidades.'],
      ['Tintura 7500mg/60ml THC Free', 'CBD, CBG, CBN, CBC'],
    ])('%j / %j → não informado', (name, description) => {
      expect(spectrumOf(name, description)).toMatchObject({ spectrum: null, status: 'UNKNOWN', decidedBy: null });
    });

    it('não deduz o espectro pela presença ou ausência de THC, concentração ou quantidade de compostos', () => {
      expect(spectrumOf('CBD + CBG + CBN + CBC + THC Oil 6000mg', 'THC 0,3%').spectrum).toBeNull();
      expect(spectrumOf('CBD Oil 99% pure THC Free', 'Zero THC').spectrum).toBeNull();
    });

    it('"isolado" sem relação com o extrato não classifica', () => {
      const result = spectrumOf('Óleo CBD', 'Não recomendado para uso isolado. Caso isolado de alergia.');
      expect(result.spectrum).toBeNull();
      expect(result.evidence.every((item) => item.discarded === 'UNRELATED_ISOLADO')).toBe(true);
    });
  });

  describe('negações, comparações e fórmulas compostas', () => {
    it('menção comparativa a outro espectro não classifica', () => {
      for (const description of [
        'Ao contrário dos produtos full spectrum, não possui THC.',
        'Unlike full spectrum oils, it has no THC.',
        'Mais suave do que full spectrum.',
        'Uma alternativa ao full spectrum.',
        'Não é full spectrum.',
        'This is not a full spectrum product.',
        'O que é full spectrum? É o extrato com todos os compostos da planta.',
        'Diferença entre full spectrum, broad spectrum e isolado.',
        'Full Spectrum vs Broad Spectrum: qual escolher?',
      ]) {
        const result = spectrumOf('Óleo CBD 1000mg', description);
        expect([description, result.spectrum]).toEqual([description, null]);
        expect(result.evidence.length).toBeGreaterThan(0);
        expect(result.evidence.every((item) => item.discarded === 'NEGATED_OR_COMPARATIVE')).toBe(true);
      }
    });

    it('comparação no texto não derruba a classificação explícita', () => {
      expect(spectrumOf('Broad Spectrum Calm Oil', 'Diferente do full spectrum, não contém THC.')).toMatchObject({
        spectrum: 'BROAD_SPECTRUM', status: 'CLASSIFIED',
      });
      expect(spectrumOf('Oil', 'Não é isolado, mas full spectrum.').spectrum).toBe('FULL_SPECTRUM');
    });

    it('ingrediente isolado em fórmula que declara outro espectro não vira Isolado', () => {
      const result = spectrumOf('Full Spectrum CBD Oil + CBG Isolate 1500mg');
      expect(result).toMatchObject({ spectrum: 'FULL_SPECTRUM', status: 'CLASSIFIED' });
      expect(result.evidence).toContainEqual(expect.objectContaining({ spectrum: 'ISOLATE', discarded: 'INGREDIENT_ISOLATE' }));
      expect(spectrumOf('Óleo Broad Spectrum com CBN isolado').spectrum).toBe('BROAD_SPECTRUM');
    });
  });

  describe('conflitos e precedência', () => {
    it('campo da descrição e nome divergentes: conflito, nada é atribuído', () => {
      const result = spectrumOf('Broad Spectrum Oil', 'Espectro: Full Spectrum');
      expect(result).toMatchObject({ spectrum: null, status: 'CONFLICT', decidedBy: null });
      expect(result.evidence.map((item) => [item.source, item.spectrum])).toEqual(
        expect.arrayContaining([['DESCRIPTION_FIELD', 'FULL_SPECTRUM'], ['NAME', 'BROAD_SPECTRUM']]),
      );
    });

    it('dois espectros no próprio nome ou no próprio campo: conflito', () => {
      expect(spectrumOf('Full Spectrum Broad Spectrum Oil').status).toBe('CONFLICT');
      expect(spectrumOf('Oil', 'Espectro: Full / Broad').status).toBe('CONFLICT');
    });

    it('texto livre ambíguo não prevalece sobre a fonte explícita', () => {
      expect(spectrumOf('Broad Spectrum Oil', 'Linha derivada de um extrato full spectrum refinado.')).toMatchObject({
        spectrum: 'BROAD_SPECTRUM', decidedBy: 'NAME',
      });
    });

    it('texto livre com dois espectros e nenhuma fonte explícita: conflito', () => {
      expect(spectrumOf('Oil 1000mg', 'Extrato full spectrum. Fórmula broad spectrum.')).toMatchObject({
        spectrum: null, status: 'CONFLICT',
      });
    });

    it('SKU só decide por extenso e apenas na falta de outras fontes', () => {
      expect(spectrumOf('Oil 1000mg', null, 'CR-BROAD-SPECTRUM-7500')).toMatchObject({
        spectrum: 'BROAD_SPECTRUM', decidedBy: 'SKU',
      });
      expect(spectrumOf('Oil 1000mg', null, 'CR-FS-7500').spectrum).toBeNull();
      expect(spectrumOf('Oil 1000mg', null, 'ISO-9001').spectrum).toBeNull();
      expect(spectrumOf('Full Spectrum Oil', null, 'X-BROAD-SPECTRUM')).toMatchObject({
        spectrum: 'FULL_SPECTRUM', decidedBy: 'NAME',
      });
    });
  });

  it('registra para auditoria os usos de "espectro"/"spectrum" que nenhuma regra reconhece', () => {
    expect(spectrumOf('Whole Spectrum Hemp Oil').unmappedTerms).toEqual(['whole spectrum hemp oil']);
    expect(spectrumOf('Broad Spectrum Oil', 'Espectro: Broad Spectrum').unmappedTerms).toEqual([]);
  });

  it('é determinístico e não altera a entrada', () => {
    const input = { name: 'Óleo FULL-Spectrum', description: '<p>Espectro: Full Spectrum</p>', sku: 'A1' };
    const copy = { ...input };
    expect(classifySpectrum(input)).toEqual(classifySpectrum(input));
    expect(input).toEqual(copy);
  });
});
