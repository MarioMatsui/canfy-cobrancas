#!/usr/bin/env bash
# Testes do scripts/deploy-pm2.sh sem servidor real: Git de verdade em
# repositórios temporários e stubs de docker, pm2, npm, npx, curl e pg_dump
# (registram as chamadas). Nada fora do diretório temporário é alterado.
#
#   bash scripts/tests/deploy-pm2.test.sh
set -Eeuo pipefail

SCRIPT_UNDER_TEST="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)/deploy-pm2.sh"
WORK="$(mktemp -d)"
LISTENER_PID=""
cleanup() {
  [ -n "$LISTENER_PID" ] && kill "$LISTENER_PID" 2>/dev/null || true
  rm -rf "$WORK"
}
trap cleanup EXIT

PASS=0
FAIL=0
ok() { PASS=$((PASS + 1)); printf '  ok   %s\n' "$1"; }
ko() { FAIL=$((FAIL + 1)); printf '  FAIL %s\n' "$1"; [ -f "$WORK/out" ] && sed 's/^/       | /' "$WORK/out" | tail -15; }

# Porta TCP local que representa o Redis publicado no host.
REDIS_PORT="$(node -e 'const s=require("net").createServer().listen(0,"127.0.0.1",()=>{console.log(s.address().port);s.close()})')"
node -e 'require("net").createServer((c)=>c.end()).listen(Number(process.argv[1]),"127.0.0.1")' "$REDIS_PORT" &
LISTENER_PID=$!
for _ in $(seq 1 50); do (exec 3<>"/dev/tcp/127.0.0.1/$REDIS_PORT") 2>/dev/null && break; sleep 0.1; done

# ---------------------------------------------------------------- stubs
STUBS="$WORK/bin"
mkdir -p "$STUBS"
cat >"$STUBS/docker" <<'EOF'
#!/usr/bin/env bash
echo "docker $*" >>"$CALLS"
case "$1" in
  inspect)
    [ "${DOCKER_EXISTS:-1}" = "1" ] || exit 1
    fmt=""; [ "$2" = "-f" ] && fmt="$3"
    case "$fmt" in
      *State.Running*) echo "${DOCKER_RUNNING:-true}" ;;
      *PortBindings*) echo "${DOCKER_BINDING-127.0.0.1:$REDIS_HOST_PORT}" ;;
      *Mounts*) echo "${DOCKER_VOLUME:-canfy-cobrancas_redis_data}" ;;
      *com.docker.compose.project*) echo "${DOCKER_PROJECT:-canfy-cobrancas}" ;;
    esac ;;
  exec)
    case "$*" in *"redis-cli SAVE"*) echo OK ;; *"redis-cli ping"*) echo PONG ;; esac ;;
  volume) exit 0 ;;
  compose) exit 0 ;;
esac
EOF
cat >"$STUBS/pm2" <<'EOF'
#!/usr/bin/env bash
# Estado: um arquivo por app em $PM2_STATE/<app> com "status|args".
echo "pm2 $*" >>"$CALLS"
case "$1" in
  describe) [ -f "$PM2_STATE/$2" ] ;;
  jlist)
    node -e '
      const fs = require("fs"); const dir = process.argv[1];
      const apps = fs.readdirSync(dir).map((name) => {
        const [status, args] = fs.readFileSync(dir + "/" + name, "utf8").split("|");
        return { name, pm2_env: { status, args: args.split(" ") } };
      });
      process.stdout.write(JSON.stringify(apps));' "$PM2_STATE" ;;
  reload)
    app="$4"
    if [ "${PM2_RELOAD_KEEPS_ARGS:-0}" = "1" ] && [ -f "$PM2_STATE/$app" ]; then
      echo "online|$(cut -d'|' -f2 "$PM2_STATE/$app")" >"$PM2_STATE/$app"
    else
      args="$(node -e 'process.stdout.write(require(process.argv[1]).apps.find(a=>a.name===process.argv[2]).args)' "$PWD/$2" "$app")"
      echo "online|$args" >"$PM2_STATE/$app"
    fi ;;
  save) ;;
esac
EOF
for tool in npm npx pg_dump; do
  printf '#!/usr/bin/env bash\necho "%s $* (cwd=${PWD##*/})" >>"$CALLS"\n' "$tool" >"$STUBS/$tool"
done
cat >"$STUBS/curl" <<'EOF'
#!/usr/bin/env bash
echo "curl $*" >>"$CALLS"
default='{"status":"ok","database":"up","redis":"up"}'
printf '%s' "${READY_BODY:-$default}"
EOF
chmod +x "$STUBS"/*

# ------------------------------------------------------------- repositório
# origin (bare) com: BASE (produção) -> NEW (versão a implantar).
ecosystem() { # $1 = args do backend, $2 = args do frontend
  cat <<EOF
module.exports = { apps: [
  { name: 'mario-backend', cwd: './backend', script: 'npm', args: '$1' },
  { name: 'mario-frontend', cwd: './frontend', script: 'npm', args: '$2' },
  { name: 'mario-checkout', cwd: './checkout', script: 'npm', args: 'start' },
] };
EOF
}

setup_repo() {
  rm -rf "$WORK/origin.git" "$WORK/seed" "$WORK/server" "$WORK/pm2" "$WORK/calls"
  git init -q --bare -b master "$WORK/origin.git"
  git clone -q "$WORK/origin.git" "$WORK/seed" 2>/dev/null
  (
    cd "$WORK/seed"
    git config user.email t@example.invalid && git config user.name test
    mkdir -p backend frontend checkout scripts
    echo '{}' >backend/package.json && echo '{}' >backend/package-lock.json
    echo '{}' >frontend/package.json && echo '{}' >frontend/package-lock.json
    echo '{}' >checkout/package.json && echo '{}' >checkout/package-lock.json
    echo 'v1' >frontend/page.txt && echo 'v1' >checkout/page.txt && echo 'v1' >backend/main.txt
    ecosystem 'run start:dev' 'run dev -- -p 3002' >ecosystem.config.js
    cp "$SCRIPT_UNDER_TEST" scripts/deploy-pm2.sh
    git add -A && git commit -qm base && git push -q origin master 2>/dev/null
    git tag base && git push -q origin base 2>/dev/null

    echo 'v2' >backend/main.txt && echo 'v2' >frontend/page.txt
    ecosystem 'run start:prod' 'run start:standalone' >ecosystem.config.js
    printf 'services:\n  redis:\n    image: redis:7-alpine\n' >docker-compose.redis-local.yml
    git add -A && git commit -qm new && git push -q origin master 2>/dev/null
  )
  git clone -q "$WORK/origin.git" "$WORK/server" 2>/dev/null
  (cd "$WORK/server" && git reset -q --hard base && git branch -q -u origin/master)
  mkdir -p "$WORK/server/backend/node_modules" "$WORK/server/frontend/node_modules" "$WORK/server/checkout/node_modules"
  echo 'REDIS_PORT=6381' >"$WORK/server/backend/.env"
  mkdir -p "$WORK/pm2"
  echo "online|run start:prod" >"$WORK/pm2/mario-backend"
  echo "online|run dev -- -p 3002" >"$WORK/pm2/mario-frontend"
  echo "online|start" >"$WORK/pm2/mario-checkout"
  : >"$WORK/calls"
}

run_deploy() {
  (
    cd "$WORK/server"
    # DATABASE_URL do ambiente (ex.: CI) teria precedência sobre backend/.env.
    env -u DATABASE_URL PATH="$STUBS:$PATH" CALLS="$WORK/calls" PM2_STATE="$WORK/pm2" HOME="$WORK" \
      REDIS_HOST_PORT="$REDIS_PORT" SKIP_DB_BACKUP=1 READY_ATTEMPTS=2 READY_INTERVAL=0 \
      "$@" bash scripts/deploy-pm2.sh
  ) >"$WORK/out" 2>&1
}
head_is() { [ "$(git -C "$WORK/server" rev-parse HEAD)" = "$(git -C "$WORK/server" rev-parse "$1")" ]; }
called() { grep -q -- "$1" "$WORK/calls"; }

echo "deploy-pm2.sh"

# 1. Arquivo não versionado no caminho de um arquivo novo: recusa antes do merge.
setup_repo
printf 'manual\n' >"$WORK/server/docker-compose.redis-local.yml"
if ! run_deploy && grep -q 'docker-compose.redis-local.yml' "$WORK/out" && head_is base &&
   [ "$(cat "$WORK/server/docker-compose.redis-local.yml")" = manual ] && ! called 'docker compose'; then
  ok "colisão com arquivo não versionado: recusa, arquivo intacto, código não avançado"
else ko "colisão com arquivo não versionado"; fi

# 2. Backend online em modo watch: recusa antes de tocar no código.
setup_repo
echo "online|run start:dev" >"$WORK/pm2/mario-backend"
if ! run_deploy && grep -q 'modo watch' "$WORK/out" && head_is base && ! called 'npx prisma'; then
  ok "backend em watch online: recusa antes do merge"
else ko "backend em watch online"; fi

# 3. Primeira atualização: backend parado (watch), merge manual, base informada.
setup_repo
echo "stopped|run start:dev" >"$WORK/pm2/mario-backend"
git -C "$WORK/server" merge -q --ff-only origin/master
if run_deploy DEPLOY_BASE_COMMIT=base &&
   grep -q 'online|run start:prod' "$WORK/pm2/mario-backend" &&
   grep -q 'online|run start:standalone' "$WORK/pm2/mario-frontend" &&
   called 'npm run build (cwd=frontend)' && ! called 'npm run build (cwd=checkout)' &&
   called 'npx prisma migrate deploy' && ! called 'npm ci'; then
  ok "primeira atualização: base informada recompila o frontend, aplica a definição nova e não reinstala sem mudança de lockfile"
else ko "primeira atualização com DEPLOY_BASE_COMMIT"; fi

# 4. Redis conforme: nenhum docker compose.
setup_repo
if run_deploy && ! called 'docker compose' && grep -q 'Redis já conforme' "$WORK/out"; then
  ok "Redis já conforme: contêiner não é recriado"
else ko "Redis já conforme"; fi

# 5. Redis sem a porta publicada: SAVE e recriação no mesmo projeto/volume.
setup_repo
if run_deploy DOCKER_BINDING="" &&
   grep -n 'redis-cli SAVE\|docker compose' "$WORK/calls" | head -2 | grep -q 'SAVE' &&
   called 'docker compose -p canfy-cobrancas -f docker-compose.redis-local.yml up -d redis'; then
  ok "Redis sem porta: SAVE antes e recriação com -p canfy-cobrancas"
else ko "Redis sem porta"; fi

# 6. Volume diferente: recusa sem recriar.
setup_repo
if ! run_deploy DOCKER_BINDING="" DOCKER_VOLUME="outro_redis_data" && ! called 'docker compose' &&
   grep -q "outro_redis_data" "$WORK/out"; then
  ok "volume divergente: recusa, sem docker compose"
else ko "volume divergente"; fi

# 7. Projeto Compose diferente: recusa sem recriar.
setup_repo
if ! run_deploy DOCKER_BINDING="" DOCKER_PROJECT="outro" && ! called 'docker compose'; then
  ok "projeto Compose divergente: recusa, sem docker compose"
else ko "projeto Compose divergente"; fi

# 8. Readiness degradada: erro, sem atualizar frontend.
setup_repo
if ! run_deploy READY_BODY='{"status":"degraded","database":"up","redis":"down"}' &&
   grep -q 'DEGRADADO' "$WORK/out" && ! called 'npm run build (cwd=frontend)'; then
  ok "readiness degradada: termina com erro e não segue para o frontend"
else ko "readiness degradada"; fi

# 9. Banco indisponível: erro específico.
setup_repo
if ! run_deploy READY_BODY='{"status":"unavailable","database":"down","redis":"up"}' &&
   grep -q 'unavailable' "$WORK/out"; then
  ok "readiness unavailable: termina com erro"
else ko "readiness unavailable"; fi

# 10. PM2 que não aplica a definição nova no reload: erro com instrução.
setup_repo
echo "online|run start:debug" >"$WORK/pm2/mario-backend"
if ! run_deploy PM2_RELOAD_KEEPS_ARGS=1 && grep -q 'pm2 delete mario-backend' "$WORK/out" &&
   ! called 'npm run build (cwd=frontend)'; then
  ok "definição do PM2 não aplicada: erro com instrução de delete/start"
else ko "definição do PM2 não aplicada"; fi

# 11. Lockfile alterado: npm ci só no app afetado.
setup_repo
(
  cd "$WORK/seed"
  echo '{"lockfileVersion":3}' >backend/package-lock.json
  git commit -qam lock && git push -q origin master 2>/dev/null
)
if run_deploy && called 'npm ci (cwd=backend)' && ! called 'npm ci (cwd=frontend)'; then
  ok "lockfile alterado: npm ci somente no backend"
else ko "lockfile alterado"; fi

# 12. Backup: URL do Prisma (?schema=public) aceita pelo pg_dump, sem exibir a senha.
DOTENV_DIR="$(cd "$(dirname "$SCRIPT_UNDER_TEST")/.." && pwd)/backend/node_modules/dotenv"
if [ -d "$DOTENV_DIR" ]; then
  setup_repo
  cp -r "$DOTENV_DIR" "$WORK/server/backend/node_modules/dotenv"
  echo 'DATABASE_URL="postgresql://canfy:s3gr3do@db.local:5432/canfy?schema=public&sslmode=require"' >>"$WORK/server/backend/.env"
  if run_deploy SKIP_DB_BACKUP=0 &&
     called 'pg_dump --format=custom --no-owner --file=.*-[0-9a-f]\{7\}\.dump --dbname=postgresql://canfy:s3gr3do@db.local:5432/canfy?sslmode=require ' &&
     ! grep -q 'schema=public' "$WORK/calls" && ! grep -q 's3gr3do' "$WORK/out" &&
     [ "$(grep -n 'pg_dump\|prisma migrate deploy' "$WORK/calls" | head -1 | grep -c pg_dump)" = 1 ]; then
    ok "backup: pg_dump antes das migrations, sem parâmetros do Prisma e sem exibir a URL"
  else ko "backup com URL do Prisma"; fi

  setup_repo
  cp -r "$DOTENV_DIR" "$WORK/server/backend/node_modules/dotenv"
  echo 'DATABASE_URL=s3gr3do-sem-esquema' >>"$WORK/server/backend/.env"
  if ! run_deploy SKIP_DB_BACKUP=0 && grep -q 'DATABASE_URL inválida' "$WORK/out" &&
     ! grep -q 's3gr3do' "$WORK/out" && ! called 'pg_dump' && ! called 'prisma migrate'; then
    ok "backup: DATABASE_URL inválida interrompe antes das migrations, sem exibi-la"
  else ko "backup com DATABASE_URL inválida"; fi
else
  echo "  skip backup (backend/node_modules/dotenv ausente; rode npm ci em backend/)"
fi

echo "$PASS ok, $FAIL falha(s)"
[ "$FAIL" -eq 0 ]
