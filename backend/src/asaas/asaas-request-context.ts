import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * Prioridade das chamadas ao Asaas.
 * - critical: fluxos iniciados por pessoas que aguardam o resultado
 *   (início/recuperação de pagamento no checkout, cancelamento no painel).
 *   É o padrão para preservar o comportamento de qualquer fluxo não marcado.
 * - standard: processamento de eventos financeiros e leituras de apoio
 *   (worker de webhooks, polling do checkout, status de subcontas no painel).
 * - background: rotinas periódicas de contingência e conciliação.
 */
export type AsaasLane = 'critical' | 'standard' | 'background';

type AsaasRequestContext = { lane: AsaasLane; operation?: string };

const storage = new AsyncLocalStorage<AsaasRequestContext>();

export function runInAsaasLane<T>(
  lane: AsaasLane,
  fn: () => Promise<T>,
  operation?: string,
): Promise<T> {
  return storage.run({ lane, operation }, fn);
}

export function currentAsaasLane(): AsaasLane {
  return storage.getStore()?.lane ?? 'critical';
}

export function currentAsaasOperation(): string | undefined {
  return storage.getStore()?.operation;
}
