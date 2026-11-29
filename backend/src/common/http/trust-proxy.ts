/**
 * Quais saltos de proxy sao confiaveis para resolver o IP real do cliente
 * (req.ip) a partir de X-Forwarded-For. Sem isso, atras de cloudflared/Next
 * rewrite/nginx todas as requisicoes chegam com o IP do proxy e o rate limit
 * global (ThrottlerGuard, que usa req.ip) passa a ser compartilhado por todos
 * os usuarios e clientes do checkout.
 *
 * Padrao: confia apenas em enderecos de loopback e de redes privadas
 * (os proxies locais). O Express percorre X-Forwarded-For da direita para a
 * esquerda e para no primeiro endereco nao confiavel, entao um cliente nao
 * consegue forjar outro IP. TRUST_PROXY=false desativa; um numero indica a
 * quantidade de saltos; outro texto e repassado ao Express.
 */
export function resolveTrustProxy(raw: string | undefined): boolean | number | string {
  const value = raw?.trim();
  if (!value) return 'loopback, linklocal, uniquelocal';
  if (value === 'false') return false;
  if (value === 'true') return true;
  if (/^\d+$/.test(value)) return Number(value);
  return value;
}
