// Testes de integração: PostgreSQL e Redis reais (nunca o Asaas real).
// Uso: INTEGRATION_DATABASE_URL=postgresql://.../canfy_test npm run test:integration
module.exports = {
  moduleFileExtensions: ['js', 'json', 'ts'],
  rootDir: 'src',
  testRegex: '.*\\.int-spec\\.ts$',
  transform: {
    '^.+\\.(t|j)s$': 'ts-jest',
  },
  testEnvironment: 'node',
  maxWorkers: 1,
  testTimeout: 60000,
};
