# Auditoria de desempenho, segurança e confiabilidade — dezembro/2026

Branch: `claude/exciting-hamilton-b0nskl` (nenhum merge, deploy ou migration foi feito).
Escopo: backend NestJS, API de integração consumida pelo MsgDesk, painel, checkout público e o
caminho MsgDesk → Canfy. Tudo o que não pôde ser medido está marcado como **hipótese**.

## Resumo

- **Causa raiz da lentidão da API de integração:** cada ida ao banco custa ~130 ms em produção e
  cada requisição fazia muitas idas em sequência. O catálogo executava ~25 instruções SQL por
  requisição; só a autenticação da chave custava 4.
- **Correção:** autenticação em 1 instrução e catálogo em 6 (3 "ondas" paralelas). No ambiente
  local que reproduz a latência de produção, a mediana do catálogo caiu de **1198 ms para 402 ms**
  e a autenticação de **531 ms para 134 ms**. O contrato da API não mudou (verificado por teste
  de paridade contra a implementação anterior).
- **Confiabilidade:** com a mesma latência, a conciliação de parcelamentos estourava o limite
  padrão de 5 s das transações (erro P2028) — reproduzido e corrigido. Um evento de webhook podia
  ficar parado por até 7 dias se o banco falhasse no início do processamento — reproduzido e
  corrigido.
- **Segurança:** um usuário de atendimento podia alterar configurações financeiras e a URL base
  dos links de pagamento — corrigido. Os demais achados estão na seção E e dependem de aprovação.
- **Não medido:** o ganho em produção (nada foi publicado) e tudo o que exige acesso à VPS, ao
  banco de produção ou ao Asaas (seção H).

## A. Arquitetura encontrada

| Parte | O que é |
|---|---|
| `backend/` | NestJS 11, Prisma 6.19, PostgreSQL 16, Redis + Bull, `@nestjs/throttler` (30 req/min por IP e rota), helmet, `ValidationPipe` com `forbidNonWhitelisted` |
| `frontend/` | Painel Next.js 14.2.35 (TanStack Query, axios); `/api/*` reescrito para o backend |
| `checkout/` | Checkout público Next.js 14.2.35 |
| Processos | PM2 (`ecosystem.config.js`): backend 3001, painel 3002, checkout 4020; `NODE_ENV: 'development'` no backend |
| Borda | Resposta de produção traz `Server: nginx/1.24.0 (Ubuntu)`. A configuração desse nginx **não está versionada** (o `nginx/nginx.conf` do repositório é da pilha Docker) |
| Integração | MsgDesk (Next.js na Netlify) chama `GET /api/integrations/v1/*` a partir do servidor, com `X-Canfy-Integration-Key` |
| Externos | Asaas (pagamentos), AwesomeAPI (cotação USD/BRL) |

Caminho de uma consulta ao catálogo pelo MsgDesk: navegador → rota de servidor do MsgDesk
(4–5 idas ao Supabase para sessão e perfil) → Canfy (limite de requisições → autenticação da
chave → escopos → consultas) → resposta validada pelo MsgDesk (`assertAvailableOnlyAnswer`) e
projetada por lista de campos permitidos.

## B. Diagnóstico

### Medições em produção (29/12/2026)

Poucas requisições GET espaçadas, somente na rota de catálogo liberada para esta sessão.

| Requisição | Tempo até o primeiro byte |
|---|---|
| Catálogo `page=1&limit=24` | 2,95 · 2,32 · 1,98 · 1,32 s |
| Catálogo `limit=200` (262 KB) | 1,62 – 2,84 s |
| Catálogo `limit=1` | 1,44 s |
| Somente autenticação (parâmetro inválido → 400) | 0,55 – 0,86 s |
| Autenticação + 1 leitura (detalhe inexistente → 404) | 0,67 – 0,80 s |

Leitura: o tempo não depende do tamanho da resposta e cresce ~130 ms por ida ao banco. A
autenticação sozinha (4 idas) custava ~0,55 s.

**Hipótese (não verificada sem acesso à VPS):** o banco está em outra rede (o `.env.example` cita
o pooler do Supabase), o que explica ~130 ms por instrução.

### Reprodução local

Um proxy TCP com 65 ms de atraso por sentido entre o Prisma e um PostgreSQL local reproduz os
números de produção (catálogo 1,2 s; autenticação 0,53 s), com o catálogo real (251 produtos) e a
cotação simulada em 150 ms. O log do PostgreSQL confirmou a contagem de instruções:

- autenticação: `SELECT` + `BEGIN` + `UPDATE` + `COMMIT`;
- catálogo: 10 contagens do resumo, 4 consultas de filtros, `include` aninhado em 3–4 passos
  sequenciais e a contagem da página.

### Outros achados confirmados

| # | Achado | Evidência | Situação |
|---|---|---|---|
| 1 | Transações com limite padrão de 5 s | Conciliação de parcelamento pago falha com P2028 com 4, 8, 10 e 12 parcelas sob 130 ms/instrução | Corrigido |
| 2 | Evento de webhook parado após falha no `claim` | Teste com Redis real: o reenfileiramento com o mesmo `jobId` era ignorado | Corrigido |
| 3 | Atendente altera configurações | `settings.controller.ts` só exigia autenticação | Corrigido |
| 4 | Painel bloqueado por overlay na primeira visita de cada tela | Medido no navegador com 1,2 s de latência | Corrigido |
| 5 | Formulário de cobrança enviava percentuais presumidos se `/settings` falhasse | POST observado com `value: 70` | Corrigido |
| 6 | Cancelar cobrança sem confirmação; clique duplo gerava 2 DELETEs | Observado no navegador | Corrigido |
| 7 | Falha transitória de `/auth/me` deslogava; cache de outro usuário reaproveitado | Observado no navegador | Corrigido |
| 8 | Resposta do catálogo sem compressão | `Accept-Encoding: gzip, br` → sem `Content-Encoding`, 33.867 bytes (via proxy desta sessão) | Recomendação (H) |
| 9 | Limite de 30 req/min por IP também na API de integração | Cabeçalho `X-RateLimit-Limit: 30`; o MsgDesk chama do servidor, então todos os usuários dividem o limite | Mecanismo criado; valor depende de decisão (H) |

## C. Alterações

Todas em commits separados por finalidade. Nenhuma migration, nenhuma dependência nova.

| Commit | Alteração |
|---|---|
| `perf(integrations)` | Autenticação da chave em um único `UPDATE … RETURNING` |
| `perf(catalog)` | `summary` + `facets` em uma instrução; fornecedor e fitocanabinoides em duas consultas paralelas; ordenação por preço sobre projeção leve |
| `perf(exchange-rate)` | Renovação antecipada da cotação de exibição; consulta ao vivo compartilhada entre chamadas simultâneas |
| `feat(integrations)` | `INTEGRATION_RATE_LIMIT_PER_MINUTE` (padrão 30: nada muda sem a variável) |
| `fix(settings)` | Escrita de configurações só para ADMIN; `checkout_base_url` validado |
| `fix(prisma)` | Transações interativas com 30 s / 5 s por padrão (ajustável por variável) |
| `feat(observability)` | `X-Request-Id`, `Server-Timing` na API de integração, aviso de requisição lenta |
| `fix(webhooks)` | Job falho não bloqueia o reenfileiramento do mesmo evento |
| `fix(webhooks)` | Paginação dos logs validada, teto de 200 |
| `fix(painel)` | Overlay, envio de cobrança, cancelamento, sessão, estados de erro, tema, clique duplo |

### Garantias preservadas na autenticação

O `UPDATE` valida prefixo, hash, `status = ACTIVE` e `revoked_at IS NULL` e grava `last_used_at`
na mesma instrução. Revogação e rotação têm efeito imediato: uma autenticação que espera o
bloqueio da linha reavalia a condição depois do commit concorrente (testado). Escopos e
organização são lidos na mesma instrução; `last_used_at` continua síncrono; a comparação em tempo
constante do hash foi mantida. Não há cache de credencial.

### Por que não há cache no catálogo

O MsgDesk rejeita a resposta inteira se `pagination.total > summary.total`. Um `summary` em cache
poderia divergir da página por alguns segundos e derrubar o catálogo do médico. A leitura única
dá um retrato coerente sem esse risco.

### Cotação USD/BRL

Nenhuma cotação com mais de 30 s é servida e a criação de cobrança continua usando somente a
cotação ao vivo. A decisão anterior de não guardar falhas foi mantida (ver proposta em H).

### MsgDesk (repositório `msgdesk`, branch `claude/exciting-hamilton-b0nskl`)

Oito commits, independentes do Canfy (nenhum parâmetro ou campo novo da API é usado):

| Alteração | Efeito |
|---|---|
| Timeout de 15 s cobre a leitura do corpo | Uma resposta que envia cabeçalhos e trava deixa de prender a requisição |
| Leitura do corpo própria (`readBody.ts`) | No Node 22, com `redirect: 'error'`, o abort não interrompia uma leitura em andamento (medido) |
| `redirect: 'error'` e URL base validada | A chave de integração nunca segue um redirecionamento nem trafega em `http` (exceto `localhost` em testes) |
| `X-Request-Id` | Enviado em toda chamada ao Canfy e registrado nos logs de erro |
| Log de falha ao criar cobrança | Só status, código e request id (antes podia conter CPF, nome e valores) |
| Erros do catálogo em pt-BR | 429 e timeout com mensagem estável; `Retry-After` do Canfy repassado |
| Busca restrita em paralelo | Primeira página sozinha, as demais com até 3 requisições simultâneas; mesma validação em cada página e falha fechada |
| Atualização em segundo plano | Falha silenciosa não derruba a tela; ao voltar à aba só recarrega dados com 15 s ou mais |

Conferir antes de publicar o MsgDesk (não foi possível verificar o ambiente da Netlify):

- `CANFY_API_URL` de produção precisa ser `https://`; caso contrário todas as chamadas passam a
  falhar fechadas.
- Essa URL não pode responder com redirecionamento (barra final, troca de host): agora é erro.

Mudanças de comportamento do MsgDesk:

- Ao voltar à aba com dados de menos de 15 s não há nova consulta; um produto que ficou
  indisponível nesse intervalo só sai da tela na atualização seguinte (até 45 s). A proteção do
  servidor não muda.
- A busca restrita faz o mesmo número de requisições, porém em rajada (até 3 simultâneas), contra
  o limite de 30 por minuto do Canfy. Com o catálogo atual (251 produtos) são 2 requisições.

Testes do MsgDesk: 37 scripts sem falhas antes e depois; `test:canfy-client` novo (14 testes);
`test:catalog-roles` de 51 para 58; `type-check` e `build` sem erros; e2e em Chromium sem falhas.
`lint` já falhava antes (formatação) e o número de erros não aumentou. Não executado: e2e em
Firefox e WebKit; `test:canfy-client` ainda não está no CI.

## D. Desempenho antes e depois

Ambiente local, atraso de 130 ms por ida ao banco, pool de 5 conexões, 20 amostras por cenário.

| Cenário | p50 antes | p50 depois | p95 antes | p95 depois | SQL/req antes | SQL/req depois |
|---|---|---|---|---|---|---|
| Catálogo página 1 (`limit=24`) | 1198 ms | 402 ms | 1595 ms | 667 ms | 24,6 | 6,0 |
| Catálogo do médico (`eligible`+`active`) | 1073 ms | 403 ms | 1333 ms | 534 ms | 22,4 | 6,2 |
| Busca `cbd`, `limit=200` | 1085 ms | 414 ms | 1356 ms | 543 ms | 22,9 | 6,0 |
| Ordenado por preço | 1081 ms | 402 ms | 1605 ms | 665 ms | 24,3 | 6,1 |
| Filtro fitocanabinoide + espectro | 1193 ms | 401 ms | 1349 ms | 665 ms | 24,9 | 6,4 |
| Detalhe (inexistente, 404) | 663 ms | 267 ms | 666 ms | 267 ms | 5,3 | 2,0 |
| Somente autenticação (400) | 531 ms | 134 ms | 532 ms | 135 ms | 4,1 | 1,0 |
| `v1/products` | 948 ms | 551 ms | 951 ms | 814 ms | 7,1 | 4,5 |
| `v1/suppliers`, `doctors`, `charges` | ~665 ms | 267 ms | ~795 ms | 268–399 ms | ~6,5 | 3,0 |
| Catálogo, 6 requisições simultâneas | 2645 ms | 929 ms | 4233 ms | 1185 ms | — | — |

Conciliação de parcelamento pago, mesma latência:

| Parcelas | Antes (limite 5 s) | Depois (limite 30 s) |
|---|---|---|
| 4 (primeira execução) | erro P2028 | concluído em 6,5 s |
| 6 | concluído em 5,0 s (no limite) | concluído em 5,1 s |
| 8 | erro P2028 | concluído em 5,8 s |
| 10 | erro P2028 | concluído em 6,6 s |
| 12 | erro P2028 | concluído em 7,5 s |

**Produção depois:** não medido — nada foi publicado. **Estimativa (hipótese):** o catálogo deve
ficar entre 0,5 e 0,8 s, porque passa de ~9 para 3 etapas sequenciais de banco.

O teste com pool de 15 conexões em carga simultânea foi inconclusivo (p50 738 ms, p95 2385 ms,
18 amostras); o tamanho do pool continua como hipótese a validar na VPS.

## E. Segurança

Varredura de segredos: nenhum segredo real na árvore nem no histórico (285 commits).

### Corrigido

- Escrita de configurações restrita a ADMIN; `checkout_base_url` aceita só origem HTTPS.

### Depende de aprovação (não alterado)

| Prioridade | Achado | Proposta |
|---|---|---|
| P2 | `NODE_ENV=development` em produção: Swagger público em `/api/docs` e CORS aceitando `*.trycloudflare.com` | Mudar para `production` depois de conferir `FRONTEND_URL` e `CHECKOUT_FRONTEND_URL` na VPS |
| P2 | Login só com o limite global; `PUT /users/me` troca a senha sem pedir a atual e não invalida o JWT | Limite próprio no login, exigir senha atual, invalidar sessões |
| P2 | Chave de API de subconta Asaas em texto puro no banco (`schema.prisma`, campo `apiKey`) | Cifrar em repouso (exige migration e plano de rotação) |
| P2 | Dependências: `next` 14.2.35 com aviso crítico (correção só na versão 16); `proxy-addr` crítico e `multer`, `body-parser`, `lodash`, `js-yaml`, `path-to-regexp`, `axios` com correção compatível; Prisma só na versão 8 | Atualizações compatíveis em um PR próprio com a suíte completa; Next e Prisma em projetos separados |
| P3 | `charges:read` devolve todas as vendas pagas com CPF; `claim` do pareamento médico sem verificação de escopo; listagens sem teto de `limit`; painel sem cabeçalhos de segurança; JWT em `localStorage` | Tratar individualmente |
| P3 | `JwtStrategy.validate` consulta o usuário a cada requisição do painel (+130 ms) | Só com decisão explícita: um cache mudaria o tempo de efeito de bloqueio de usuário |

## F. Testes

| Suíte | Antes | Depois |
|---|---|---|
| Unitários do backend | 52 suítes, 689 testes | 56 suítes, 761 testes |
| Integração (PostgreSQL e Redis reais) | 8 suítes, 110 testes | 11 suítes, 135 testes |
| Painel | — | `tsc`, `lint` e `build` sem erros; 38 verificações em navegador |

Testes novos:

- `integration-auth.int-spec.ts`: chave válida, segredo errado com prefixo válido, formato
  inválido, revogação, rotação, 25 autenticações simultâneas, revogação e rotação concorrentes.
- `catalog-read-parity.int-spec.ts`: mais de 400 combinações de filtro, ordenação e página, com
  e sem cotação, comparadas com a implementação anterior. Uma mutação proposital na regra de
  elegibilidade fez o teste falhar, como esperado.
- `prisma-transaction-limits.int-spec.ts`: transação de 5,5 s conclui; com os limites padrão do
  Prisma a mesma transação falha (controle).
- `webhook-redis.int-spec.ts`: job que falha antes do `claim` volta a ser processado.
- Unitários: cotação, limite de requisições, telemetria, configurações, paginação de logs.

Não testado:

- Nada contra o Asaas real, o banco de produção ou a VPS.
- Nenhum teste de carga em produção.
- No painel: cancelamento de cobrança com pagamento já criado no Asaas; estado de erro do modal
  de histórico de subcontas; build padrão aberto em navegador (o build testado tem o mesmo
  código, com a URL da API de teste).

## G. Publicação

Nada foi publicado. Não há migration nem dependência nova; nenhuma variável nova é obrigatória.

Ordem sugerida:

1. Revisar e fazer merge da branch do Canfy.
2. Deploy do backend. Conferir no log a ausência de erros na subida e, em uma chamada do catálogo,
   os cabeçalhos `X-Request-Id` e `Server-Timing`.
3. Deploy do painel.
4. MsgDesk: pode ser publicado antes ou depois; não depende de nada novo do Canfy.

Variáveis opcionais (todas com padrão seguro):

| Variável | Padrão | Efeito |
|---|---|---|
| `INTEGRATION_RATE_LIMIT_PER_MINUTE` | 30 | Limite por IP e rota da API de integração |
| `PRISMA_TRANSACTION_TIMEOUT_MS` / `PRISMA_TRANSACTION_MAX_WAIT_MS` | 30000 / 5000 | Limites das transações interativas |
| `SLOW_REQUEST_LOG_MS` | 1500 | Aviso de requisição lenta (0 desliga) |

Rollback: reverter o merge e refazer o deploy. Não há estado novo no banco nem no Redis.

Atenção depois do deploy: perfis de atendimento passam a receber 403 ao gravar configurações (o
painel nunca fez essa gravação, mas scripts próprios que usem um usuário de atendimento seriam
afetados).

## H. Pendências

### Acessos que faltaram

| Acesso | Para quê | Como fornecer com segurança |
|---|---|---|
| VPS (SSH somente leitura) | Confirmar onde está o banco, `connection_limit`, configuração real do nginx e do PM2 | Usuário sem sudo ou sessão acompanhada; nunca enviar chaves pela conversa |
| Banco de produção (somente leitura) | `EXPLAIN` das consultas novas com dados reais; contar `webhook_logs.error_message LIKE '%P2028%'`; uso de índices | Papel `SELECT` em réplica ou janela acompanhada |
| Asaas (sandbox) | Exercitar início de pagamento e cancelamento ponta a ponta | Chave de sandbox cadastrada como segredo do ambiente |

### Decisões que dependem de você

1. **Publicar** as branches (Canfy e MsgDesk).
2. **Limite da API de integração:** definir `INTEGRATION_RATE_LIMIT_PER_MINUTE` (sugestão: 240).
3. **Compressão:** incluir `application/json` em `gzip_types` no nginx (a resposta de 262 KB do
   catálogo cairia para algumas dezenas de KB).
4. **`NODE_ENV=production`** no backend.
5. **Banco:** se a hipótese do banco remoto se confirmar, aproximar aplicação e banco é o maior
   ganho restante (cada ida ao banco cairia de ~130 ms para poucos ms).
6. **Checkout — início de pagamento** (não alterado por ser fluxo financeiro):
   - prazo de segurança antes do `POST /payments`: se a transação de 30 s expirar durante uma
     chamada lenta ao Asaas, o registro da tentativa é desfeito e uma cobrança remota de resultado
     desconhecido pode ficar sem registro local;
   - leitura mínima antes do bloqueio (−4 idas) e retorno antecipado em `ensureAsaasCustomer`
     (−2 idas).
7. **Cotação indisponível:** hoje cada leitura de exibição espera até 5 s enquanto a AwesomeAPI
   está fora. Proposta: guardar a falha por ~10 s só para exibição.
8. **`v1/products`** usa cotação ao vivo em toda listagem; usar a cotação de exibição (até 30 s)
   reduziria a latência e a dependência da AwesomeAPI.
9. **Parâmetro `searchFields`** no catálogo, para a busca restrita do MsgDesk deixar de percorrer
   todas as páginas (mudança de contrato, compatível).
10. **Retenção de `webhook_logs`** (guarda o JSON completo sem prazo) e remoção de índices
    redundantes, só depois de consultar `pg_stat_user_indexes` em produção.
11. **Atualização de dependências** (seção E).

### Hipóteses não comprovadas

- Banco em rede diferente da aplicação.
- Ocorrência real de P2028 em produção (reproduzido só localmente).
- Limite de 30 req/min causando erros 429 para usuários do MsgDesk.
- Ausência de compressão (medida através do proxy desta sessão).
- Benefício de aumentar o pool de conexões.
