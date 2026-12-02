# Operação da integração Asaas

Guia operacional da integração financeira com o Asaas: como ela funciona, como atualizar a VPS,
como verificar a saúde, como conciliar e como agir em incidentes. Tudo aqui é compatível com a
arquitetura atual (backend, painel e checkout no PM2; Redis no Docker).

## 1. Como a integração funciona

| Peça | Papel | Onde |
|---|---|---|
| Webhook (primário) | Recebe o evento, valida o token, **grava no Postgres** e só então responde `200`. O processamento é assíncrono. | `POST /api/webhooks/asaas` |
| Inbox de webhooks | `webhook_logs` é a fila durável: `RECEIVED` → `PROCESSED`/`FAILED`. Retentativas com espera (1 min → 12 h, até 10) para falhas transitórias. | `WebhookInboxService` |
| Relay | A cada 30 s reenfileira eventos ainda `RECEIVED` (Redis fora, reinício, falha). Com Redis fora, os eventos esperam no banco. | `WebhookInboxService.relayDue` |
| Sync (contingência) | Cada pagamento tem a própria agenda (`provider_next_check_at`): aberto < 1 h a cada 5 min; < 24 h a cada 30 min; < 7 dias a cada 3 h; < 30 dias a cada 12 h; depois diário. Pagos com repasse pendente: diário até a liquidação prevista. O lote de cada ciclo é dividido 60/20/20 entre pagamentos, cobranças legadas e links reutilizáveis, com rodízio, e a sobra vai para quem tiver itens vencidos. | `SyncService` (a cada minuto) |
| Varredura de repasses | `GET /payments/splits/paid` (últimos 2 dias) a cada 30 min conclui repasses liquidados. | `SyncService.sweepSettledSplits` |
| Governador de chamadas | Limita GETs simultâneos (8, doc. permite 50), dá prioridade ao checkout/painel e pausa o sync após `429`. Nunca repete POST/PUT/DELETE automaticamente. Durante um bloqueio, requisições na fila são revalidadas; só uma sonda `GET` crítica por intervalo é admitida, e nunca antes do prazo informado pelo Asaas (`Retry-After`/`RateLimit-Reset`); escritas são recusadas localmente. O bloqueio só termina com sucesso de requisição enviada depois dele. | `asaas-rate-governor.ts` |
| Regras de estado | Webhook, sync, checkout e conciliação usam as **mesmas** transições: pagamento pago não volta a pendente/vencido, `RECEIVED` não é rebaixado para `CONFIRMED`, estorno é final, pedido só vira `REFUNDED` se não houver outro pagamento válido. Toda mudança fica em `payment_state_events`. | `modules/payments-domain` |

Repasses (split): um `SplitResult` nasce `PENDING` e só vira `COMPLETED` com evidência do Asaas
(`PAYMENT_SPLIT_DONE`, split `DONE`). O status bruto do Asaas fica em `provider_status` e o
motivo de cancelamento/recusa em `provider_cancellation_reason`. Parcelamentos agregam todas as
parcelas por destinatário (ex.: `DONE:2,PENDING:2` em `provider_status`).

## 2. Variáveis de ambiente (backend/.env)

Todas opcionais; os padrões são seguros. Nenhum segredo novo.

| Variável | Padrão | Uso |
|---|---|---|
| `ASAAS_WEBHOOK_AUTO_CONFIGURE` | `verify` | `verify`: só consulta o webhook no Asaas a cada 15 min e alerta. `true`: também corrige divergências (HTTPS obrigatório em produção; nunca reativa fila interrompida; não remove eventos manuais). `false`: nada. |
| `ASAAS_MAX_CONCURRENT_GET` | `8` | GETs simultâneos por credencial (máx. 50). |
| `ASAAS_BACKGROUND_RPM` | `15` | Requisições/min do sync, saldos e conciliação. |
| `ASAAS_BACKGROUND_CONCURRENCY` | `2` | Concorrência dessas rotinas. |
| `ASAAS_QUOTA_PER_12H` | `25000` | Cota documentada; usada para estimar consumo. |
| `WEBHOOK_ENQUEUE_TIMEOUT_MS` | `1500` | Espera máxima pelo Redis ao receber um webhook. |
| `WEBHOOK_MAX_ATTEMPTS` | `10` | Tentativas de processamento antes de `FAILED`/`GAVE_UP`. |
| `WEBHOOK_RELAY_MAX_AGE_DAYS` | `30` | Idade máxima de eventos `RECEIVED` reenfileirados automaticamente. |
| `SYNC_BATCH_SIZE` | `50` | Máximo de consultas por ciclo do sync (máx. 200). |
| `ASAAS_BALANCE_SYNC_ENABLED` | `true` | Sincronização de saldos das subcontas (só com a chave da própria subconta). |

## 3. Atualização da VPS (PM2 + Redis no Docker)

### 3.0 Primeira atualização da VPS (a partir de `ff6805a`)

Vale uma única vez: na versão em produção (`ff6805a`) o `scripts/deploy-pm2.sh` ainda não existe,
o backend roda em modo watch (`npm run start:dev` = `nest start --watch`) e o painel em `next dev`.
Em modo watch, o `git merge` faria o backend recompilar e reiniciar **com o código novo antes de
`npm ci`, `prisma generate` e das migrations**. Por isso o backend é parado antes do merge. Nos
deploys seguintes, use apenas a seção 3.2.

Faça em horário de baixo movimento. Os comandos partem da raiz do repositório no servidor.

**1. Inspeção (somente leitura).** Anote os resultados:

```bash
git rev-parse HEAD                      # BASE: commit em produção (esperado: ff6805a...)
git status --short --untracked-files=no # arquivos versionados alterados à mão
git status --short                      # inclui não versionados (ex.: docker-compose.redis-local.yml)
pm2 jlist | node -e 'let r="";process.stdin.on("data",c=>r+=c).on("end",()=>{for(const p of JSON.parse(r))console.log(p.name,p.pm2_env.status,[].concat(p.pm2_env.args||[]).join(" "))})'
docker inspect asaas_split_redis --format 'projeto={{ index .Config.Labels "com.docker.compose.project" }} running={{.State.Running}} portas={{json .HostConfig.PortBindings}} cmd={{json .Config.Cmd}}'
docker inspect asaas_split_redis --format '{{range .Mounts}}{{.Name}} -> {{.Destination}}{{"\n"}}{{end}}'
docker volume ls --filter name=redis_data
curl -s http://127.0.0.1:3001/api/health
```

O script da seção 3.2 só deixa o Redis intocado se o contêiner estiver rodando, publicado em
`127.0.0.1:6381` e com `/data` no volume `canfy-cobrancas_redis_data`. Volume com outro nome:
ele recusa (nada é recriado); revise antes de seguir. Nunca use `docker compose down`, `-v` ou
`docker volume rm`.

**2. Backups** (diretório só do usuário):

```bash
mkdir -p ~/canfy-backups && chmod 700 ~/canfy-backups
cp -p docker-compose.redis-local.yml ~/canfy-backups/docker-compose.redis-local.manual.yml  # se existir
install -m 600 backend/.env ~/canfy-backups/backend.env.$(date -u +%Y%m%dT%H%M%SZ)
```

O dump do banco é feito pelo script no passo 6, imediatamente antes das migrations (precisa do
`pg_dump` instalado, de versão compatível com o servidor; sem ele o script para antes de migrar).

**3. Conferência do que vai mudar** (somente leitura):

```bash
git fetch --prune
git diff --stat HEAD origin/master
git show origin/master:docker-compose.redis-local.yml | diff -u - docker-compose.redis-local.yml
```

Compare a porta (`127.0.0.1:6381:6379`), o volume (`redis_data:/data`) e o `command`. O arquivo
versionado usa o comando padrão da imagem `redis:7-alpine` (sem AOF). Se o arquivo manual liga
AOF ou outra opção, registre a diferença antes de seguir: o Redis só é recriado (e passaria a
usar o arquivo versionado) se não estiver conforme. As filas guardadas no Redis são reconstruídas
pelo relay a partir de `webhook_logs`; a fonte de verdade é o Postgres.

**4. `backend/.env`:** defina `ASAAS_WEBHOOK_AUTO_CONFIGURE=verify` (só lê e alerta). Não altere
chaves, tokens nem demais variáveis.

**5. Janela de manutenção — código:**

```bash
pm2 stop mario-backend                    # somente se estiver em start:dev (passo 1)
mv docker-compose.redis-local.yml ~/canfy-backups/docker-compose.redis-local.untracked.yml  # se existir e não versionado
git stash push -m "ajustes locais VPS"    # somente se o passo 1 mostrou versionados alterados
git merge --ff-only origin/master
```

Com o backend parado, os webhooks do Asaas recebem erro (sem `200`) por alguns minutos e são reenviados (os eventos
ficam retidos por 14 dias; a fila só é interrompida após 15 falhas consecutivas — confira a seção
6 depois). O painel (`next dev`) pode ficar instável até ser reiniciado pelo script. O checkout
continua no ar com a versão anterior até o script recompilá-lo (ajustes da PR #21) e recarregá-lo;
durante esse build podem ocorrer erros pontuais de carregamento — daí o horário de baixo
movimento.

Se o `git merge` recusar por arquivos não versionados, nada foi alterado: mova-os (após backup) e
repita.

**6. Deploy** (substitua `<BASE>` pelo commit anotado no passo 1):

```bash
DEPLOY_BASE_COMMIT=<BASE> scripts/deploy-pm2.sh
```

`DEPLOY_BASE_COMMIT` faz o script calcular as mudanças a partir do que estava em produção (o
merge manual já avançou o código). Ele: confere/preserva o Redis; faz o `pg_dump`; roda `npm ci`
só onde o lockfile mudou ou `node_modules` falta; aplica as migrations pendentes
(`20261129200000_list_ordering_indexes` — dois `CREATE INDEX IF NOT EXISTS` — e
`20261202120000_asaas_integration_hardening`; ambas aditivas); compila e inicia o backend com
`start:prod`; espera a readiness; depois compila o painel (reiniciado com `start:standalone`) e
o checkout (recarregado com a mesma definição).

**7. Validação:**

- `curl -s http://127.0.0.1:3001/api/health/ready`:
  - `ok` → banco e Redis acessíveis;
  - `degraded` → backend no ar e webhooks sendo gravados no banco, mas **sem Redis**: nada é
    processado até o Redis voltar. O script termina com erro e não atualiza o painel;
  - `unavailable` (HTTP 503) → sem banco.
- `pm2 jlist` (comando do passo 1): `mario-backend online run start:prod`,
  `mario-frontend online run start:standalone`.
- Siga a seção 3.3 (ops/status, logs do Asaas, fila de webhooks).

**8. Rollback da primeira atualização** (só se necessário):

1. Antes de trocar o código, drene o inbox: `cd backend && node scripts/reconcile.cjs webhooks`
   não deve mostrar eventos `RECEIVED` em `byStatus` (o código antigo não tem relay).
2. `pm2 stop mario-backend` e `pm2 stop mario-frontend`.
3. `git checkout --detach <BASE>`; restaure o compose manual se havia um
   (`cp ~/canfy-backups/docker-compose.redis-local.manual.yml docker-compose.redis-local.yml`).
4. Dependências e build da versão antiga: `cd backend && npm ci && npx prisma generate && cd ..`,
   `cd frontend && npm ci && cd ..` e `cd checkout && npm run build && cd ..`.
5. Volte à definição antiga do PM2, que está no `ecosystem.config.js` do `<BASE>`, um app por vez:
   `pm2 delete mario-backend && pm2 start ecosystem.config.js --only mario-backend`, o mesmo para
   `mario-frontend`, `pm2 reload ecosystem.config.js --only mario-checkout` e, por fim, `pm2 save`.
6. **Não** reverta migrations (são aditivas e o código antigo funciona com elas), **não** restaure
   o dump sobre dados mais novos e **não** recrie o Redis.

### 3.1 Antes

1. Confirme que a pull request foi revisada e mesclada na branch que a VPS acompanha.
2. No servidor, na raiz do repositório:
   ```bash
   git status --short --untracked-files=no
   ```
   Se houver arquivos versionados alterados localmente (ex.: `docker-compose.prod.yml` editado à
   mão para publicar o Redis), guarde-os antes: `git stash push -m "ajustes locais VPS"`. O
   script de deploy recusa continuar com alterações locais — nada é descartado automaticamente.
3. Verifique o contêiner do Redis e de onde ele veio:
   ```bash
   docker inspect asaas_split_redis --format '{{ index .Config.Labels "com.docker.compose.project" }} {{json .HostConfig.PortBindings}}'
   ```
4. Em `backend/.env`, mantenha `REDIS_HOST=localhost` (ou `127.0.0.1`), `REDIS_PORT=6381`,
   `ASAAS_WEBHOOK_URL=https://cobranca.canfy.com.br/api/webhooks/asaas` e defina
   `ASAAS_WEBHOOK_AUTO_CONFIGURE=verify` (hoje está `false`; `verify` só lê e alerta).

### 3.2 Deploy

```bash
scripts/deploy-pm2.sh
```

O script (cada recusa acontece antes de qualquer alteração e explica o que fazer):

1. recusa alterações locais em arquivos versionados, arquivos não versionados que a atualização
   criaria (ex.: um `docker-compose.redis-local.yml` feito à mão) e backend online em modo watch;
   avança só por fast-forward;
2. Redis: se `asaas_split_redis` já está rodando em `127.0.0.1:6381` com `/data` no volume
   `canfy-cobrancas_redis_data`, **não o toca**. Volume diferente → recusa. Se precisa ser
   recriado (ex.: sem a porta), exige o mesmo projeto Compose (`canfy-cobrancas`), grava um
   snapshot (`redis-cli SAVE`) e roda `docker compose -p canfy-cobrancas -f
   docker-compose.redis-local.yml up -d redis` — mesmo volume, sem `down`, sem `-v`; Postgres e
   demais contêineres não são tocados;
3. faz `pg_dump` (formato custom) em `~/canfy-backups/` antes das migrations
   (`SKIP_DB_BACKUP=1` só se já houver backup recente);
4. `npm ci` só se o `package.json`/lockfile mudou ou falta `node_modules`; `prisma migrate deploy`
   (nunca reset), `prisma generate`, build;
5. `pm2 reload ecosystem.config.js --only mario-backend` e confere se o processo ficou `online`
   com os `args` do `ecosystem.config.js`;
6. espera `/api/health/ready` = `ok`. `degraded` (sem Redis) ou `unavailable` (sem banco)
   terminam com erro — não há rollback automático;
7. rebuilda e recarrega painel/checkout apenas se houver mudanças neles.

`DEPLOY_BASE_COMMIT=<commit>` informa o commit que estava em produção quando o código já foi
avançado manualmente (seção 3.0): as mudanças são calculadas a partir dele.

O `deploy.sh` (stack Docker completa) agora se recusa a rodar quando o `mario-backend` está no
PM2 — era ele que recriava o Redis sem a porta usada pelo backend.

> **Não** rode `docker compose up -d` com `docker-compose.yml` ou `docker-compose.prod.yml` na
> VPS híbrida: o primeiro publica o Redis em todas as interfaces; o segundo pode recriar o
> Postgres e o Redis sem as portas usadas pelo backend e sobe backend/nginx duplicados.

### 3.3 Verificação pós-deploy

1. Saúde:
   ```bash
   curl -s http://127.0.0.1:3001/api/health/ready
   ```
   Esperado: `{"status":"ok","database":"up","redis":"up",...}` (`degraded` = Redis fora).
2. Estado operacional (usuário ADMIN logado no painel; token JWT):
   ```bash
   curl -s http://127.0.0.1:3001/api/ops/status -H "Authorization: Bearer <token>"
   ```
   Confira `alerts`, `webhookRegistration.issues` (deve ficar `[]`), `webhookInbox.pending`,
   `asaas.governor[].rateLimited429` e `sync.lastChargeSync`.
3. Logs: `pm2 logs mario-backend --lines 200 | grep -E "ALERT|Sincronização|Relay"`.
4. No painel do Asaas (Integrações → Webhooks → Logs): eventos novos com resposta `200`.
   Se a fila estiver **interrompida**, veja a seção 6.
5. Após ~15 min, o sync não deve registrar `429` (`asaas.metrics.rateLimitedByKind` vazio).
6. Saldo das subcontas (diagnóstico do bug anterior — somente leitura):
   ```sql
   SELECT balance, count(*) AS subcontas,
          count(*) FILTER (WHERE api_key IS NOT NULL) AS com_chave_propria,
          max(balance_synced_at) AS sincronizado_em
     FROM subaccounts
    WHERE active AND deleted_at IS NULL AND wallet_id IS NOT NULL
    GROUP BY balance
   HAVING count(*) > 1 AND balance <> 0
    ORDER BY count(*) DESC;
   ```
   Várias subcontas com o **mesmo** saldo diferente de zero, igual ao saldo da conta principal no
   Asaas, confirmam que a versão anterior gravou o saldo da conta principal nelas (ela usava um
   parâmetro `walletId` que a API não possui). A nova versão só grava saldo consultado com a
   chave da própria subconta (`balance_synced_at` preenchido); as demais ficam como estão —
   nenhum valor é zerado nem reescrito sem evidência. Corrigir esses registros exige decisão
   manual.

### 3.4 Rollback

Rollback da primeira atualização: seção 3.0, passo 8. Nos demais:

1. Drene o inbox antes (`node scripts/reconcile.cjs webhooks` sem `RECEIVED` pendentes).
2. `git checkout --detach <commit anterior>` → `cd backend && npm ci && npx prisma generate &&
   npm run build` → `pm2 reload ecosystem.config.js --only mario-backend` (e painel/checkout se
   tiverem mudado: `npm run build` + reload de cada um).
3. **Não** reverta a migration: ela é aditiva e o código anterior funciona com o schema novo.
4. **Não** restaure backup antigo sobre dados mais novos (perderia pagamentos recebidos depois).

## 4. Conciliação (CLI, dry-run por padrão)

A partir de `backend/`, depois do build. Os relatórios não contêm nomes, documentos, e-mails nem
chaves. Nada roda automaticamente no deploy.

```bash
# Inbox de webhooks: contagens, eventos FAILED por código, pendente mais antigo
node scripts/reconcile.cjs webhooks --out /tmp/webhooks.json

# Reenfileirar explicitamente (primeiro sem --apply para ver a seleção)
node scripts/reconcile.cjs webhooks --requeue GAVE_UP
node scripts/reconcile.cjs webhooks --requeue GAVE_UP --apply

# Pagamentos de uma janela (datas de criação no Asaas)
node scripts/reconcile.cjs payments --from 2026-11-20 --to 2026-12-01 --out /tmp/payments.json
node scripts/reconcile.cjs payments --from 2026-11-20 --to 2026-12-01 --apply-safe

# Histórico de repasses (decisão: DONE→COMPLETED; PROCESSING/AWAITING_CREDIT→PENDING)
node scripts/reconcile.cjs split-status-normalize
node scripts/reconcile.cjs split-status-normalize --apply
```

Categorias de `payments`:

| Categoria | Significado | `--apply-safe` |
|---|---|---|
| `consistent` | Igual nos dois lados | — |
| `updatable` | O Asaas comprova uma transição permitida (ex.: `PENDING`→`RECEIVED`) | aplica pelas regras comuns e agenda o sync para repasses/métodos alternativos |
| `divergent` | Transição recusada pelas regras (ex.: estornado localmente, pago no Asaas) | não |
| `manualReview` / `inProgress` | Status sem mapeamento automático (dinheiro, estorno/chargeback em andamento) | não |
| `installmentGroup` | Parcelamento | concilia o grupo completo (fail-closed) |
| `splitDivergent` | Repasse local diferente do split devolvido pelo Asaas | aplica a evidência |
| `remoteOrphanCanfy` | Cobrança da Canfy no Asaas sem Payment local | não (revisão manual) |
| `remoteUnlinkedAttempt` | Cobrança criada no Asaas para tentativa local sem vínculo | não (o checkout recupera ao reabrir se o motivo for incerto) |
| `remoteWithoutLocal` | Cobrança criada fora da Canfy | não |
| `localWithoutRemote` | Payment local que não apareceu na lista do Asaas | não (o sync verifica) |
| `possibleDuplicate*` | Mais de uma cobrança/pagamento para o mesmo pedido | não (estorno é decisão comercial) |

`--apply-safe` nunca cria, cancela ou apaga cobranças, nunca altera valores e nunca vincula
órfãs. O original fica preservado em `payment_state_events` (`source = RECONCILIATION`).

Janela retroativa: use o período da interrupção da fila do Asaas (Logs de Webhooks do Asaas e
`webhook_logs`). Lembre que o Asaas retém eventos por **14 dias**.

## 5. Alertas

Em log (`pm2 logs mario-backend | grep ALERT`) e em `/api/ops/status`, com deduplicação e
reaviso a cada 60 min. Nenhum canal externo é usado.

| Chave | O que fazer |
|---|---|
| `WEBHOOK_CONFIG` / `WEBHOOK_QUEUE_INTERRUPTED` | Ver seção 6. |
| `WEBHOOK_CONFIG_WRITE_REFUSED` | Só com `ASAAS_WEBHOOK_AUTO_CONFIGURE=true`: o Asaas recusou a correção; ajuste no painel. |
| `REDIS_UNAVAILABLE` | `docker ps`, `docker start asaas_split_redis`; webhooks seguem gravados no banco. |
| `INBOX_BACKLOG` | Eventos pendentes há mais de 10 min: verifique Redis e logs do worker. |
| `WEBHOOK_GAVE_UP` | `node scripts/reconcile.cjs webhooks` e reenfileire após corrigir a causa. |
| `ASAAS_RATE_LIMITED:*` / `ASAAS_QUOTA_LOW:*` | O sync já pausou; o checkout continua com prioridade. Investigue consumo por rota em `/api/ops/status`. |
| `ASAAS_AUTH_FAILURE` | Chave da API inválida/revogada. Não troque chaves sem autorização. |
| `SYNC_STALE` | Sync sem ciclo há 15 min: verifique cooldown do Asaas e logs. |
| `SPLIT_WALLET_RESTRICTED` | Ver seção 7. |
| `PAYMENT_START_FAILURE_SPIKE` | ≥ 5 falhas do Asaas ao iniciar pagamentos em 15 min: ver `failure_reason` dos `payments`. |

## 6. Fila de webhooks interrompida no Asaas

O Asaas interrompe a fila após 15 falhas consecutivas (sem `200` em até 10 s, redirecionamento,
erro). O backend **não** reativa a fila sozinho. Procedimento:

1. Corrija a causa: `/api/health/ready` ok, URL `https://` correta (sem redirecionamento `301`
   no nginx), token igual ao `WEBHOOK_SECRET`.
2. Faça um envio de teste no painel do Asaas e confira a resposta `200` nos logs do Asaas.
3. Reative a fila no painel do Asaas (Integrações → Webhooks). Os eventos retidos (até 14 dias)
   são reenviados em ordem; duplicados são ignorados pelo `providerEventId`.
4. Depois, `node scripts/reconcile.cjs payments` em dry-run para a janela da interrupção.

## 7. Restrição de recebimento de split (carteira bloqueada)

Quando o Asaas recusa uma cobrança citando uma wallet de destino (ex.: "wallet bloqueada", "não
está apta a receber"), o backend:

- registra o motivo classificado no `failure_reason` da tentativa
  (ex.: `ASAAS_HTTP_400_INVALID_ACTION_SPLIT_WALLET_BLOCKED`);
- marca `split_restriction_code` **somente** na subconta cuja wallet o Asaas citou;
- limpa a marca quando o Asaas aceita uma cobrança com split para essa wallet ou liquida um
  repasse dela.

O backend **não** remove o split, não redireciona valores, não troca wallets nem altera
percentuais. A mensagem ao paciente continua a mesma. A causa precisa ser confirmada com o Asaas;
a documentação do Asaas descreve um "período de avaliação" para subcontas (limite de valor e de
prazo até a homologação), que é uma causa possível, mas não confirmada.

## 8. Checkout: tentativas com resultado incerto

O Asaas não documenta chave de idempotência para `POST /v3/payments`. Se a criação da cobrança
termina em timeout, erro de rede, `5xx` ou resposta ilegível, a cobrança **pode** ter sido criada.
A tentativa fica `FAILED` com `failure_reason = ASAAS_OUTCOME_UNKNOWN_*`. Recusas definitivas
(`4xx`) e chamadas recusadas localmente pelo governador (`ASAAS_LOCAL_THROTTLED`, nada enviado)
não são incertas.

Antes de criar qualquer cobrança nova para o pedido (de **qualquer** método), o checkout procura
as tentativas incertas no Asaas pelo `externalReference` (`canfy-payment-<id>`, filtro
documentado), até 2 por abertura:

| Resultado | Ação |
|---|---|
| Encontrada e paga | Vincula e marca o pedido como pago; nenhuma cobrança nova |
| Encontrada, aberta, mesmo método | Vincula e reaproveita |
| Encontrada, aberta, outro método | Vincula como método alternativo e segue |
| Não encontrada há menos de 10 min | **Bloqueia**: nenhuma cobrança nova; o paciente vê a mensagem de erro atual |
| Não encontrada há 10 min ou mais | Marca `ASAAS_OUTCOME_NOT_FOUND_*` e não consulta de novo |
| Erro na consulta | Bloqueia (nada é criado) |

A ausência imediata na listagem não prova que a cobrança não existe (o Asaas não documenta a
consistência da listagem); por isso a janela de 10 min, que é uma margem conservadora nossa, não
um prazo do Asaas. Tentativas `PENDING` sem id do Asaas seguem a mesma regra.

O webhook é a confirmação primária: um evento cujo `payment.externalReference` aponta para uma
tentativa sem vínculo (`FAILED`/`PENDING`) vincula a cobrança a ela (evento
`linked-by-external-reference` em `payment_state_events`) e o processamento segue normalmente —
inclusive pagamento recebido depois da janela. Na conciliação, essas cobranças aparecem como
`remoteUnlinkedAttempt`.
