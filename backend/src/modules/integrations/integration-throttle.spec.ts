import { INTEGRATION_RATE_LIMIT_DEFAULT, integrationRateLimit } from './integration-throttle';

describe('integrationRateLimit', () => {
  it('sem configuração mantém o limite global (nenhuma mudança por omissão)', () => {
    expect(INTEGRATION_RATE_LIMIT_DEFAULT).toBe(30);
    expect(integrationRateLimit({})).toBe(30);
    expect(integrationRateLimit({ INTEGRATION_RATE_LIMIT_PER_MINUTE: '  ' })).toBe(30);
  });

  it('aceita um inteiro positivo dentro do teto', () => {
    expect(integrationRateLimit({ INTEGRATION_RATE_LIMIT_PER_MINUTE: '240' })).toBe(240);
    expect(integrationRateLimit({ INTEGRATION_RATE_LIMIT_PER_MINUTE: ' 6000 ' })).toBe(6000);
  });

  it.each(['0', '-5', '6001', '99999', '1e3', '12.5', 'abc', '30; DROP', 'Infinity'])(
    'valor inválido (%s) nunca desliga nem afrouxa o limite: volta ao padrão',
    value => {
      expect(integrationRateLimit({ INTEGRATION_RATE_LIMIT_PER_MINUTE: value })).toBe(30);
    },
  );
});
