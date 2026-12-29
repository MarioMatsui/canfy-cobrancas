import { Throttle } from '@nestjs/throttler';

/** Mesmo valor do limite global da aplicação (ThrottlerModule em app.module.ts). */
export const INTEGRATION_RATE_LIMIT_DEFAULT = 30;
const INTEGRATION_RATE_LIMIT_MAX = 6000;

/**
 * Limite, por minuto, por IP e por rota, das rotas autenticadas por chave de integração.
 *
 * O consumidor (MsgDesk) chama a API a partir do servidor: todos os usuários dele chegam
 * pelo mesmo IP e dividem o mesmo limite. Por isso o valor é configurável por
 * INTEGRATION_RATE_LIMIT_PER_MINUTE, sem alterar o limite das demais rotas.
 * Sem a variável (ou com valor inválido) vale o limite global: nada muda por omissão.
 */
export function integrationRateLimit(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.INTEGRATION_RATE_LIMIT_PER_MINUTE?.trim();
  if (!raw || !/^\d{1,5}$/.test(raw)) return INTEGRATION_RATE_LIMIT_DEFAULT;
  const value = Number(raw);
  if (value < 1 || value > INTEGRATION_RATE_LIMIT_MAX) return INTEGRATION_RATE_LIMIT_DEFAULT;
  return value;
}

/** Lido a cada requisição: o .env é carregado depois da avaliação dos decorators. */
export const IntegrationThrottle = () =>
  Throttle({ default: { limit: () => integrationRateLimit(), ttl: 60_000 } });
