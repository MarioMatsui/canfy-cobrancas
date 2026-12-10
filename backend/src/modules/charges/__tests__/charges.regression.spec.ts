import { Logger } from '@nestjs/common';
import { baseChargeDto, createChargeHarness, financialSummary } from './charge-test-harness';
import { legacyEnvironment, legacyScenarios } from './regression-scenarios';
// eslint-disable-next-line @typescript-eslint/no-require-imports
const baseline = require('./legacy-baseline.json');

/**
 * Regressão: resultados financeiros capturados com o código anterior à
 * modalidade Canfy (commit a556882). Qualquer diferença é uma regressão.
 */
describe('ChargesService — regressão das modalidades existentes', () => {
  beforeAll(() => {
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
  });

  it.each(Object.keys(legacyScenarios))('%s permanece idêntico à linha de base', async (name) => {
    const h = createChargeHarness(legacyEnvironment);
    const result = await h.service.create(
      { ...baseChargeDto, ...legacyScenarios[name] } as any,
      'user-1',
    );
    expect(financialSummary(result, h.persisted)).toEqual((baseline as any)[name]);
  });
});
