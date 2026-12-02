#!/usr/bin/env bash
# Deploy da arquitetura híbrida em produção:
#   - backend (mario-backend), frontend e checkout no PM2 do host;
#   - Redis no Docker, publicado em 127.0.0.1:6381 (docker-compose.redis-local.yml).
#     O Postgres e os demais contêineres não são tocados.
#
# Uso (na raiz do repositório, no servidor):
#   scripts/deploy-pm2.sh            # atualiza pelo upstream da branch atual
#   SKIP_DB_BACKUP=1 scripts/deploy-pm2.sh   # só se já houver backup recente
#
# Garantias:
#   - só avança por fast-forward; recusa alterações locais em arquivos versionados;
#   - nunca executa "docker compose down", "-v", "--no-cache" nem apaga volumes;
#   - no Docker, só (re)cria o serviço redis, preservando o volume de dados;
#   - migrations apenas com "prisma migrate deploy" (nunca reset);
#   - não executa conciliação com escrita (somente manual, ver docs/operacao-asaas.md).
set -Eeuo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

REDIS_CONTAINER="asaas_split_redis"
REDIS_HOST_PORT="6381"
BACKUP_DIR="${BACKUP_DIR:-$HOME/canfy-backups}"
READY_URL="${READY_URL:-http://127.0.0.1:3001/api/health/ready}"

log() { printf '\n==> %s\n' "$*"; }
fail() { printf '\nERRO: %s\n' "$*" >&2; exit 1; }

# 0. Pré-condições -----------------------------------------------------------
command -v git >/dev/null || fail "git não encontrado."
command -v docker >/dev/null || fail "docker não encontrado."
command -v pm2 >/dev/null || fail "pm2 não encontrado."
command -v npm >/dev/null || fail "npm não encontrado."
pm2 describe mario-backend >/dev/null 2>&1 || fail "processo PM2 mario-backend não encontrado (este script é para a arquitetura PM2)."
[ -f backend/.env ] || fail "backend/.env não encontrado."

if [ -n "$(git status --porcelain --untracked-files=no)" ]; then
  git status --short --untracked-files=no
  fail "há alterações locais em arquivos versionados. Revise-as (ex.: git diff) e guarde-as com 'git stash' antes do deploy; nada foi alterado."
fi

# 1. Código --------------------------------------------------------------------
log "Atualizando código (fast-forward)"
OLD_COMMIT="$(git rev-parse HEAD)"
git fetch --prune
git merge --ff-only '@{u}' || fail "não foi possível avançar por fast-forward; resolva manualmente."
NEW_COMMIT="$(git rev-parse HEAD)"
echo "Commit: ${OLD_COMMIT:0:7} -> ${NEW_COMMIT:0:7}"
changed() { [ "$OLD_COMMIT" != "$NEW_COMMIT" ] && ! git diff --quiet "$OLD_COMMIT" "$NEW_COMMIT" -- "$@"; }

# 2. Redis (Docker) ------------------------------------------------------------
log "Garantindo Redis em 127.0.0.1:${REDIS_HOST_PORT}"
PROJECT_ARGS=()
if docker inspect "$REDIS_CONTAINER" >/dev/null 2>&1; then
  PROJECT="$(docker inspect "$REDIS_CONTAINER" --format '{{ index .Config.Labels "com.docker.compose.project" }}' 2>/dev/null || true)"
  if [ -z "$PROJECT" ] || [ "$PROJECT" = "<no value>" ]; then
    fail "o contêiner $REDIS_CONTAINER existe mas não foi criado pelo docker compose. Não vou recriá-lo; veja docs/operacao-asaas.md (seção Redis)."
  fi
  # Mesmo projeto do contêiner atual => mesmo volume de dados.
  PROJECT_ARGS=(-p "$PROJECT")
fi
# Arquivo autocontido: não exige as variáveis do backend nem toca em outros serviços.
docker compose "${PROJECT_ARGS[@]}" -f docker-compose.redis-local.yml up -d redis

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
  BACKUP_FILE="$BACKUP_DIR/canfy-$(date -u +%Y%m%dT%H%M%SZ)-${OLD_COMMIT:0:7}.dump"
  # DATABASE_URL lido do backend/.env sem ser exibido.
  DATABASE_URL="$(node -e "require('dotenv').config({path:'.env',quiet:true});process.stdout.write(process.env.DATABASE_URL||'')")"
  [ -n "$DATABASE_URL" ] || fail "DATABASE_URL ausente em backend/.env."
  ( umask 077 && pg_dump --format=custom --no-owner --file="$BACKUP_FILE" --dbname="$DATABASE_URL" ) ||
    fail "pg_dump falhou (versão do cliente diferente da do servidor?). Nada foi migrado."
  unset DATABASE_URL
  echo "Backup: $BACKUP_FILE"
fi

# 4. Backend --------------------------------------------------------------------
log "Backend: dependências, migrations e build"
npm ci
npx prisma migrate deploy
npx prisma generate
npm run build

log "Recarregando mario-backend no PM2"
cd "$ROOT"
pm2 reload ecosystem.config.js --only mario-backend

for i in $(seq 1 45); do
  if BODY="$(curl -fsS "$READY_URL" 2>/dev/null)"; then
    echo "Backend pronto: $BODY"
    break
  fi
  [ "$i" -eq 45 ] && fail "backend não ficou pronto em $READY_URL (pm2 logs mario-backend --lines 100)."
  sleep 2
done

# 5. Frontend e checkout (somente se mudaram) ------------------------------------
if changed frontend; then
  log "Frontend alterado: build e reload"
  (cd frontend && npm ci && npm run build)
  pm2 reload ecosystem.config.js --only mario-frontend
else
  echo "Frontend sem alterações."
fi
if changed checkout; then
  log "Checkout alterado: build e reload"
  (cd checkout && npm ci && npm run build)
  pm2 reload ecosystem.config.js --only mario-checkout
else
  echo "Checkout sem alterações."
fi

pm2 save >/dev/null
log "Deploy concluído (${OLD_COMMIT:0:7} -> ${NEW_COMMIT:0:7})"
echo "Próximos passos: docs/operacao-asaas.md (verificação pós-deploy e conciliação em dry-run)."
