#!/usr/bin/env bash
# Deploy da arquitetura híbrida em produção:
#   - backend (mario-backend), frontend e checkout no PM2 do host;
#   - Redis no Docker, publicado em 127.0.0.1:6381 (docker-compose.redis-local.yml).
#     O Postgres e os demais contêineres não são tocados.
#
# Uso (na raiz do repositório, no servidor):
#   scripts/deploy-pm2.sh                         # atualiza pelo upstream da branch atual
#   SKIP_DB_BACKUP=1 scripts/deploy-pm2.sh        # só se já houver backup recente
#   DEPLOY_BASE_COMMIT=<commit> scripts/deploy-pm2.sh
#       # commit que está realmente em produção, quando o código já foi avançado
#       # manualmente (primeira atualização: docs/operacao-asaas.md, seção 3.0)
#
# Garantias:
#   - só avança por fast-forward; recusa alterações locais em arquivos versionados
#     e arquivos não versionados que a atualização sobrescreveria;
#   - recusa rodar com o backend online em modo watch (start:dev), que recarregaria
#     o código novo antes das migrations;
#   - nunca executa "docker compose down", "-v", "--no-cache" nem apaga volumes;
#   - Redis já conforme (porta e volume corretos) não é tocado; quando precisa ser
#     recriado, grava um snapshot (SAVE) antes e reutiliza o mesmo volume;
#   - migrations apenas com "prisma migrate deploy" (nunca reset);
#   - reinicia somente os processos PM2 cujo código mudou (backend sempre) e
#     confere a definição em execução;
#   - termina com erro se o backend não ficar "ok" (Redis inacessível = degraded);
#   - não executa conciliação com escrita (somente manual, ver docs/operacao-asaas.md).
set -Eeuo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

REDIS_CONTAINER="asaas_split_redis"
REDIS_HOST_PORT="${REDIS_HOST_PORT:-6381}"
REDIS_VOLUME="${REDIS_VOLUME:-canfy-cobrancas_redis_data}"
BACKUP_DIR="${BACKUP_DIR:-$HOME/canfy-backups}"
READY_URL="${READY_URL:-http://127.0.0.1:3001/api/health/ready}"
READY_ATTEMPTS="${READY_ATTEMPTS:-45}"
READY_INTERVAL="${READY_INTERVAL:-2}"

log() { printf '\n==> %s\n' "$*"; }
fail() { printf '\nERRO: %s\n' "$*" >&2; exit 1; }

# Campo de um processo do PM2 (status | args), lido de "pm2 jlist".
pm2_field() {
  pm2 jlist 2>/dev/null | node -e '
    let raw = ""; process.stdin.on("data", (c) => (raw += c)).on("end", () => {
      let list = []; try { list = JSON.parse(raw); } catch {}
      const proc = list.find((p) => p.name === process.argv[1]);
      if (!proc) return;
      const env = proc.pm2_env || {};
      const value = process.argv[2] === "args"
        ? (Array.isArray(env.args) ? env.args.join(" ") : String(env.args || ""))
        : String(env[process.argv[2]] || "");
      process.stdout.write(value);
    });' "$1" "$2"
}

# args esperados para um app segundo o ecosystem.config.js versionado.
ecosystem_args() {
  node -e '
    const app = require(process.argv[1]).apps.find((a) => a.name === process.argv[2]);
    if (!app) process.exit(1);
    process.stdout.write(Array.isArray(app.args) ? app.args.join(" ") : String(app.args || ""));
  ' "$ROOT/ecosystem.config.js" "$1"
}

# 0. Pré-condições -----------------------------------------------------------
command -v git >/dev/null || fail "git não encontrado."
command -v docker >/dev/null || fail "docker não encontrado."
command -v pm2 >/dev/null || fail "pm2 não encontrado."
command -v npm >/dev/null || fail "npm não encontrado."
command -v node >/dev/null || fail "node não encontrado."
command -v curl >/dev/null || fail "curl não encontrado."
pm2 describe mario-backend >/dev/null 2>&1 || fail "processo PM2 mario-backend não encontrado (este script é para a arquitetura PM2)."
[ -f backend/.env ] || fail "backend/.env não encontrado."
case "$REDIS_VOLUME" in
  *_redis_data) REDIS_PROJECT="${REDIS_VOLUME%_redis_data}" ;;
  *) fail "REDIS_VOLUME deve terminar em _redis_data (atual: $REDIS_VOLUME)." ;;
esac

if [ -n "$(git status --porcelain --untracked-files=no)" ]; then
  git status --short --untracked-files=no
  fail "há alterações locais em arquivos versionados. Revise-as (ex.: git diff) e guarde-as com 'git stash' antes do deploy; nada foi alterado."
fi

# Backend em modo watch (nest start --watch) recarregaria o código novo assim
# que os arquivos mudassem — antes de npm ci, prisma generate e migrations.
BACKEND_STATUS="$(pm2_field mario-backend status)"
BACKEND_ARGS="$(pm2_field mario-backend args)"
if [ "$BACKEND_STATUS" = "online" ] && printf '%s' "$BACKEND_ARGS" | grep -Eq 'start:dev|--watch'; then
  fail "mario-backend está online em modo watch ('$BACKEND_ARGS'). Atualizar o código agora o recarregaria antes das migrations. Siga a primeira atualização em docs/operacao-asaas.md (seção 3.0); nada foi alterado."
fi

# 1. Código --------------------------------------------------------------------
log "Atualizando código (fast-forward)"
OLD_COMMIT="$(git rev-parse HEAD)"
git fetch --prune
UPSTREAM="$(git rev-parse '@{u}')" || fail "a branch atual não tem upstream configurado."

# Arquivos que a atualização adiciona e já existem no disco sem versionamento
# (ex.: docker-compose.redis-local.yml criado à mão): o git recusaria o merge.
COLLISIONS=()
while IFS= read -r path; do
  [ -n "$path" ] && [ -e "$path" ] && COLLISIONS+=("$path")
done < <(git diff --name-only --diff-filter=A HEAD "$UPSTREAM")
if [ "${#COLLISIONS[@]}" -gt 0 ]; then
  printf '  %s\n' "${COLLISIONS[@]}" >&2
  fail "os arquivos acima existem localmente sem versionamento e seriam substituídos pela atualização. Faça backup (ex.: cp <arquivo> $BACKUP_DIR/), compare com 'git show $UPSTREAM:<arquivo> | diff -u - <arquivo>' e mova-os para fora do repositório; nada foi alterado."
fi

git merge --ff-only "$UPSTREAM" || fail "não foi possível avançar por fast-forward; resolva manualmente."
NEW_COMMIT="$(git rev-parse HEAD)"

BASE_COMMIT="$OLD_COMMIT"
if [ -n "${DEPLOY_BASE_COMMIT:-}" ]; then
  BASE_COMMIT="$(git rev-parse --verify "${DEPLOY_BASE_COMMIT}^{commit}" 2>/dev/null)" ||
    fail "DEPLOY_BASE_COMMIT não é um commit válido."
  git merge-base --is-ancestor "$BASE_COMMIT" "$NEW_COMMIT" ||
    fail "DEPLOY_BASE_COMMIT não é ancestral do código atual."
fi
echo "Commit: ${BASE_COMMIT:0:7} -> ${NEW_COMMIT:0:7}"
changed() { [ "$BASE_COMMIT" != "$NEW_COMMIT" ] && ! git diff --quiet "$BASE_COMMIT" "$NEW_COMMIT" -- "$@"; }
needs_install() { [ ! -d "$1/node_modules" ] || changed "$1/package.json" "$1/package-lock.json"; }

# 2. Redis (Docker) ------------------------------------------------------------
log "Conferindo Redis em 127.0.0.1:${REDIS_HOST_PORT} (volume $REDIS_VOLUME)"
if docker inspect "$REDIS_CONTAINER" >/dev/null 2>&1; then
  RUNNING="$(docker inspect -f '{{.State.Running}}' "$REDIS_CONTAINER")"
  BINDING="$(docker inspect -f '{{range $p, $b := .HostConfig.PortBindings}}{{if eq $p "6379/tcp"}}{{range $b}}{{.HostIp}}:{{.HostPort}} {{end}}{{end}}{{end}}' "$REDIS_CONTAINER" | xargs)"
  MOUNTED="$(docker inspect -f '{{range .Mounts}}{{if eq .Destination "/data"}}{{.Name}}{{end}}{{end}}' "$REDIS_CONTAINER")"
  LABEL_PROJECT="$(docker inspect -f '{{ index .Config.Labels "com.docker.compose.project" }}' "$REDIS_CONTAINER" 2>/dev/null || true)"
  [ "$LABEL_PROJECT" = "<no value>" ] && LABEL_PROJECT=""

  if [ "$MOUNTED" != "$REDIS_VOLUME" ]; then
    fail "o contêiner $REDIS_CONTAINER usa o volume '${MOUNTED:-nenhum}' em /data, não '$REDIS_VOLUME'. Não vou recriá-lo; ajuste REDIS_VOLUME ou revise o contêiner (docs/operacao-asaas.md)."
  fi
  if [ "$RUNNING" = "true" ] && [ "$BINDING" = "127.0.0.1:${REDIS_HOST_PORT}" ]; then
    echo "Redis já conforme (porta e volume); contêiner não alterado."
  else
    [ -n "$LABEL_PROJECT" ] ||
      fail "o contêiner $REDIS_CONTAINER precisa ser recriado (porta: '${BINDING:-nenhuma}') mas não foi criado pelo docker compose. Não vou recriá-lo; veja docs/operacao-asaas.md."
    [ "$LABEL_PROJECT" = "$REDIS_PROJECT" ] ||
      fail "o contêiner $REDIS_CONTAINER pertence ao projeto Compose '$LABEL_PROJECT', não '$REDIS_PROJECT'. Não vou recriá-lo."
    if [ "$RUNNING" = "true" ]; then
      docker exec "$REDIS_CONTAINER" redis-cli SAVE | grep -q OK ||
        fail "não foi possível gravar o snapshot do Redis (SAVE) antes de recriá-lo; nada foi alterado."
    fi
    echo "Recriando somente o Redis (porta atual: '${BINDING:-nenhuma}'), mesmo volume."
    docker compose -p "$REDIS_PROJECT" -f docker-compose.redis-local.yml up -d redis
  fi
else
  docker volume inspect "$REDIS_VOLUME" >/dev/null 2>&1 ||
    echo "AVISO: volume $REDIS_VOLUME não existe; será criado vazio."
  docker compose -p "$REDIS_PROJECT" -f docker-compose.redis-local.yml up -d redis
fi

for i in $(seq 1 30); do
  if docker exec "$REDIS_CONTAINER" redis-cli ping 2>/dev/null | grep -q PONG &&
     (exec 3<>"/dev/tcp/127.0.0.1/${REDIS_HOST_PORT}") 2>/dev/null; then
    echo "Redis respondendo no host em 127.0.0.1:${REDIS_HOST_PORT}."
    break
  fi
  [ "$i" -eq 30 ] && fail "Redis não respondeu em 127.0.0.1:${REDIS_HOST_PORT}."
  sleep 2
done

ENV_REDIS_PORT="$(grep -E '^[[:space:]]*REDIS_PORT=' backend/.env | tail -1 | cut -d= -f2- | tr -d "\"' \r" || true)"
if [ -n "$ENV_REDIS_PORT" ] && [ "$ENV_REDIS_PORT" != "$REDIS_HOST_PORT" ]; then
  echo "AVISO: backend/.env usa REDIS_PORT=$ENV_REDIS_PORT, mas o Redis está publicado em $REDIS_HOST_PORT."
fi

# 3. Backup do banco (antes das migrations) -------------------------------------
cd "$ROOT/backend"
if [ "${SKIP_DB_BACKUP:-0}" != "1" ]; then
  log "Backup lógico do banco (pg_dump)"
  command -v pg_dump >/dev/null || fail "pg_dump não encontrado. Instale o cliente PostgreSQL ou rode com SKIP_DB_BACKUP=1 após um backup manual."
  mkdir -p "$BACKUP_DIR"
  chmod 700 "$BACKUP_DIR"
  BACKUP_FILE="$BACKUP_DIR/canfy-$(date -u +%Y%m%dT%H%M%SZ)-${BASE_COMMIT:0:7}.dump"
  # DATABASE_URL lido do backend/.env sem ser exibido (uma DATABASE_URL já
  # exportada no shell tem precedência, como no prisma migrate deploy, então o
  # dump e as migrations usam o mesmo banco). Parâmetros próprios do
  # Prisma (ex.: ?schema=public) são removidos: o pg_dump (libpq) recusa a URL
  # inteira com "invalid URI query parameter". Sem --schema, o dump inclui
  # todos os schemas do banco.
  DATABASE_URL="$(node -e "
    require('dotenv').config({ path: '.env', quiet: true });
    const raw = process.env.DATABASE_URL || '';
    if (!raw) process.exit(0);
    let url;
    try { url = new URL(raw); } catch { process.exit(2); } // sem exibir a URL
    for (const key of ['schema', 'connection_limit', 'pool_timeout', 'pgbouncer', 'statement_cache_size', 'socket_timeout'])
      url.searchParams.delete(key);
    process.stdout.write(url.toString());")" || fail "DATABASE_URL inválida em backend/.env."
  [ -n "$DATABASE_URL" ] || fail "DATABASE_URL ausente em backend/.env."
  ( umask 077 && pg_dump --format=custom --no-owner --file="$BACKUP_FILE" --dbname="$DATABASE_URL" ) ||
    fail "pg_dump falhou (versão do cliente diferente da do servidor?). Nada foi migrado."
  unset DATABASE_URL
  echo "Backup: $BACKUP_FILE"
fi

# 4. Backend --------------------------------------------------------------------
log "Backend: dependências, migrations e build"
if needs_install .; then npm ci; else echo "Dependências do backend inalteradas (npm ci não necessário)."; fi
npx prisma migrate deploy
npx prisma generate
npm run build
cd "$ROOT"

# Recarrega um app pelo ecosystem.config.js e confere a definição em execução.
apply_pm2() {
  local app="$1" expected status args
  expected="$(ecosystem_args "$app")" || fail "$app não está no ecosystem.config.js."
  log "Recarregando $app no PM2"
  pm2 reload ecosystem.config.js --only "$app"
  for i in $(seq 1 10); do
    status="$(pm2_field "$app" status)"
    args="$(pm2_field "$app" args)"
    [ "$status" = "online" ] && [ "$args" = "$expected" ] && return 0
    sleep 1
  done
  fail "$app não ficou online com a definição do ecosystem.config.js (esperado: '$expected'; em execução: '${args:-?}', status '${status:-?}'). Para aplicar a definição: pm2 delete $app && pm2 start ecosystem.config.js --only $app && pm2 save."
}

apply_pm2 mario-backend

STATUS=""
for i in $(seq 1 "$READY_ATTEMPTS"); do
  BODY="$(curl -sS --max-time 5 "$READY_URL" 2>/dev/null || true)"
  STATUS="$(printf '%s' "$BODY" | node -e '
    let raw = ""; process.stdin.on("data", (c) => (raw += c)).on("end", () => {
      try { process.stdout.write(String(JSON.parse(raw).status || "")); } catch {}
    });')"
  if [ "$STATUS" = "ok" ]; then
    echo "Backend pronto: $BODY"
    break
  fi
  [ "$i" -eq "$READY_ATTEMPTS" ] && break
  sleep "$READY_INTERVAL"
done
case "$STATUS" in
  ok) ;;
  degraded)
    fail "backend no ar, mas DEGRADADO: sem conexão com o Redis. Webhooks continuam sendo gravados no banco e serão processados quando o Redis voltar. Verifique REDIS_HOST/REDIS_PORT em backend/.env e o contêiner $REDIS_CONTAINER. Frontend/checkout não foram atualizados." ;;
  unavailable)
    fail "backend sem acesso ao banco (status unavailable). Veja pm2 logs mario-backend --lines 100." ;;
  *)
    fail "backend não respondeu em $READY_URL (pm2 logs mario-backend --lines 100)." ;;
esac

# 5. Frontend e checkout (somente se mudaram) ------------------------------------
if changed frontend; then
  log "Frontend alterado: build e reload"
  if needs_install frontend; then (cd frontend && npm ci); fi
  (cd frontend && npm run build)
  apply_pm2 mario-frontend
else
  echo "Frontend sem alterações."
fi
if changed checkout; then
  log "Checkout alterado: build e reload"
  if needs_install checkout; then (cd checkout && npm ci); fi
  (cd checkout && npm run build)
  apply_pm2 mario-checkout
else
  echo "Checkout sem alterações."
fi

pm2 save >/dev/null
log "Deploy concluído (${BASE_COMMIT:0:7} -> ${NEW_COMMIT:0:7})"
echo "Próximos passos: docs/operacao-asaas.md (verificação pós-deploy e conciliação em dry-run)."
