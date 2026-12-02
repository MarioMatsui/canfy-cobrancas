# Canfy Cobranças — Sistema de Gestão de Cobranças e Splits Asaas

Sistema completo para criação de cobranças e divisão automática de pagamentos (split) integrado à
plataforma **Asaas**. Inclui painel administrativo web, API REST, banco de dados, processamento de
webhooks e sincronização periódica com o Asaas.

---

## Sumário

1. [Visão geral](#visão-geral)
2. [Stack técnica](#stack-técnica)
3. [Estrutura do repositório](#estrutura-do-repositório)
4. [Setup local (desenvolvimento)](#setup-local-desenvolvimento)
5. [Variáveis de ambiente](#variáveis-de-ambiente)
6. [Deploy em produção](#deploy-em-produção)
7. [Operação no servidor (PM2)](#operação-no-servidor-pm2)
8. [Como configurar domínio próprio](#como-configurar-domínio-próprio)
9. [Webhooks Asaas](#webhooks-asaas)
10. [Solução de problemas](#solução-de-problemas)

---

## Visão geral

O sistema permite:

- **Cadastro de subcontas** (médicos, fornecedores) ligadas a `walletId` do Asaas
- **Criação de cobranças avulsas** (Pix, Boleto, Cartão ou Link com múltiplas formas)
- **Splits automáticos** — divisão percentual entre subcontas e a conta principal
- **Painel administrativo** com Dashboard, Cobranças, Splits, Webhooks, Usuários e Configurações
- **Webhooks** para receber notificações de pagamento em tempo real
- **Sincronização automática** a cada 5 minutos (caso algum webhook falhe)
- **Gestão de usuários** com 2 papéis: `ADMIN` (único que pode criar/listar/excluir usuários) e `ATTENDANT` (acesso operacional completo — cobranças, subcontas, splits, webhooks)

> **Importante:** Splits automáticos só funcionam em **cobranças avulsas** (`POST /payments`).
> Links de pagamento (`POST /paymentLinks`) NÃO suportam split — limitação da própria API do Asaas.

---

## Stack técnica

| Camada     | Tecnologia                              |
|------------|-----------------------------------------|
| Backend    | NestJS 11 + TypeScript + Node.js 20+    |
| Frontend   | Next.js 14 + React + TailwindCSS        |
| Banco      | PostgreSQL 16 + Prisma ORM              |
| Cache/Fila | Redis 7 + Bull                          |
| Auth       | JWT (Passport)                          |
| Integração | API Asaas v3 (produção)                 |
| Deploy     | PM2 + Cloudflare Tunnel (atual)         |

---

## Estrutura do repositório

```
.
├── backend/              # API NestJS (porta 3001)
│   ├── src/
│   │   ├── modules/
│   │   │   ├── auth/         # Autenticação JWT, login
│   │   │   ├── users/        # Gestão de usuários e papéis
│   │   │   ├── subaccounts/  # Subcontas Asaas (médicos/fornecedores)
│   │   │   ├── charges/      # Criação e listagem de cobranças
│   │   │   ├── splits/       # Histórico de splits realizados
│   │   │   ├── webhooks/     # Recebimento de eventos Asaas
│   │   │   ├── sync/         # Cron de sincronização (5 min)
│   │   │   └── dashboard/    # Métricas do painel
│   │   ├── common/           # Guards, interceptors, filters
│   │   └── asaas/            # Cliente HTTP do Asaas
│   ├── prisma/               # Schema e migrations
│   └── .env.example
├── frontend/             # Painel Next.js (porta 3002)
│   └── src/
│       ├── app/              # Rotas (App Router)
│       ├── components/       # Componentes UI
│       └── lib/              # API client, helpers
├── docker-compose.yml        # Postgres + Redis (dev)
├── docker-compose.prod.yml   # Stack completa produção
├── ecosystem.config.js       # Configuração PM2
├── deploy.sh                 # Script de deploy via Docker
└── nginx/                    # Config nginx (opcional)
```

---

## Setup local (desenvolvimento)

### Pré-requisitos

- Node.js 20 ou superior
- Docker + Docker Compose
- Conta no Asaas (sandbox ou produção)

### Passo a passo

```bash
# 1. Clonar o repositório
git clone https://github.com/MarioMatsui/canfy-cobrancas.git
cd canfy-cobrancas

# 2. Subir Postgres + Redis localmente
docker compose up -d

# 3. Configurar e instalar o backend
cd backend
cp .env.example .env
# Edite o .env com suas chaves (veja seção "Variáveis de ambiente")
npm install
npx prisma migrate deploy
npx prisma generate
npm run start:dev
# Backend rodando em http://localhost:3001

# 4. Em outro terminal, configurar o frontend
cd frontend
cp .env.example .env.local
npm install
npm run dev
# Frontend rodando em http://localhost:3000
```

### Criar primeiro usuário admin

O endpoint `POST /auth/register` só pode ser chamado por um usuário `ADMIN` já autenticado — ou seja,
não há como criar o primeiro admin pela API. Insira-o diretamente no banco:

```bash
cd backend

# 1. Gere salt + hash da senha (mesmo algoritmo usado pelo AuthService: PBKDF2-SHA512)
node -e "
const crypto = require('crypto');
const password = 'SUA_SENHA_AQUI';
const salt = crypto.randomBytes(32).toString('hex');
const hash = crypto.pbkdf2Sync(password, salt, 100000, 64, 'sha512').toString('hex');
console.log('salt:', salt);
console.log('password (hash):', hash);
"
```

```sql
-- 2. Insira o usuário usando os valores gerados acima
INSERT INTO users (id, email, password, salt, name, role, created_at, updated_at)
VALUES (gen_random_uuid(), 'admin@exemplo.com', '<hash>', '<salt>', 'Admin', 'ADMIN', now(), now());
```

Depois disso, use o painel (**Usuários**) ou `POST /auth/register` logado como esse admin para criar os demais.

---

## Variáveis de ambiente

### Backend (`backend/.env`)

```env
# Banco de dados
DATABASE_URL=postgresql://postgres:postgres@localhost:5437/asaas_split

# Redis (para fila de webhooks)
REDIS_HOST=localhost
REDIS_PORT=6381

# Servidor
PORT=3001
NODE_ENV=production

# Asaas — chave de produção (pegar em https://www.asaas.com/integracao)
ASAAS_API_KEY=$aact_prod_XXXXXXXXXXXXXX
ASAAS_API_URL=https://www.asaas.com/api/v3
# Para sandbox: https://api-sandbox.asaas.com/v3
# Opcional: retorno automatico da fatura Asaas. O dominio precisa estar
# cadastrado nos dados comerciais da conta Asaas; se omitido, a invoiceUrl
# continua funcionando normalmente sem callback automatico.
# ASAAS_PAYMENT_CALLBACK_BASE_URL=https://pagar.canfy.com.br

# JWT — gere uma string aleatória forte
JWT_SECRET=string-aleatoria-de-pelo-menos-32-caracteres
JWT_EXPIRES_IN=7d

# Webhook (token enviado pelo Asaas no header "asaas-access-token")
# Obrigatorio: 32-255 caracteres, sem espacos e diferente da ASAAS_API_KEY.
WEBHOOK_SECRET=token-aleatorio-seguro-com-pelo-menos-32-caracteres

# Webhook no Asaas: verify (padrao) apenas consulta e alerta; true tambem corrige
# divergencias (nunca reativa fila interrompida); false desativa. Ver docs/operacao-asaas.md.
ASAAS_WEBHOOK_AUTO_CONFIGURE=verify
# Opcional: se omitido, a URL e derivada de FRONTEND_URL.
# ASAAS_WEBHOOK_URL=https://cobranca.canfy.com.br/api/webhooks/asaas
# Opcional: usado somente se a conta Asaas nao fornecer e-mail comercial.
# ASAAS_WEBHOOK_EMAIL=operacao@canfy.com.br

# URLs das interfaces
FRONTEND_URL=https://cobranca.canfy.com.br
CHECKOUT_FRONTEND_URL=https://pagar.canfy.com.br
```

### Frontend (`frontend/.env.local`)

```env
NEXT_PUBLIC_API_URL=https://cobranca.canfy.com.br/api
# Em desenvolvimento: http://localhost:3001/api
```

---

## Deploy em produção

### Opção A — Servidor Linux + PM2 (atual)

Esta é a configuração que está rodando hoje. Recomendada para começar.

```bash
# 1. Instalar dependências do servidor
sudo apt update
sudo apt install -y nodejs npm postgresql redis docker.io docker-compose
sudo npm install -g pm2

# 2. Clonar repositório
git clone https://github.com/MarioMatsui/canfy-cobrancas.git
cd canfy-cobrancas

# 3. Subir Postgres + Redis via Docker
docker compose up -d

# 4. Configurar e buildar backend
cd backend
cp .env.example .env
# Edite o .env com valores de produção
npm install
npx prisma migrate deploy
npx prisma generate
npx nest build

# 5. Configurar e buildar frontend
cd ../frontend
cp .env.example .env.local
# Edite o .env.local — NEXT_PUBLIC_API_URL=/api (o valor é fixado no build)
npm install
npm run build        # next build + prepara o servidor standalone

# 6. Iniciar com PM2
cd ..
pm2 start ecosystem.config.js
pm2 save
pm2 startup   # gera comando para iniciar no boot — execute o comando que aparecer
```

> **Builds de produção:** o `ecosystem.config.js` executa os builds gerados nos passos 4 e 5 —
> backend com `npm run start:prod` (`dist/`) e frontend com `npm run start:standalone` (servidor
> standalone do Next na porta 3002). Por isso, **todo deploy precisa rodar os builds antes do
> `pm2 reload`** (ver "Atualizar para nova versão"). Antes, o painel rodava com `next dev`
> (compilação sob demanda e bundle de desenvolvimento) e o backend com `nest start --watch`.
>
> O backend continua com `NODE_ENV=development` no PM2 porque, em `production`, o CORS deixa de
> aceitar origens `*.trycloudflare.com` (túnel temporário atual) e o Swagger é desativado. Quando o
> painel estiver no domínio definitivo, configure `FRONTEND_URL` com esse domínio e troque para
> `NODE_ENV=production` — isso também retira o Swagger (`/api/docs`) do ar em produção.
>
> **Rate limit atrás de proxy:** o backend resolve o IP real do cliente a partir de
> `X-Forwarded-For` enviado por proxies locais (cloudflared, rewrite do Next, nginx). O padrão
> confia apenas em endereços de loopback e de redes privadas; ajuste com `TRUST_PROXY`
> (`false`, número de saltos ou lista de endereços) se a topologia for diferente.

### Opção B — Docker Compose

```bash
cp .env.production.example .env.production
# Edite o .env.production
./deploy.sh
```

> O `deploy.sh` sobe a stack Docker completa e se recusa a rodar quando o `mario-backend` está no
> PM2 (arquitetura atual). Para forçar: `./deploy.sh --full-docker`.

---

## Operação no servidor (PM2)

```bash
pm2 status                       # Ver status dos processos
pm2 logs mario-backend           # Ver logs do backend
pm2 logs mario-frontend          # Ver logs do frontend
pm2 restart mario-backend        # Reiniciar backend
pm2 restart all                  # Reiniciar tudo
pm2 stop all                     # Parar tudo
pm2 monit                        # Monitor em tempo real
```

### Atualizar para nova versão

Na arquitetura atual (PM2 + Redis no Docker), use o script, que preserva o Redis em
`127.0.0.1:6381`, faz backup antes das migrations e valida `/api/health/ready`:

```bash
cd /caminho/do/projeto
scripts/deploy-pm2.sh
```

Detalhes, verificação pós-deploy e rollback: [docs/operacao-asaas.md](docs/operacao-asaas.md).
**Primeira atualização** da VPS que ainda roda o backend em `start:dev` (sem este script): siga a
seção 3.0 desse documento — o backend precisa ser parado antes do `git merge`.
Procedimento manual equivalente (sem o ajuste do Redis):

```bash
cd /caminho/do/projeto
git pull --ff-only

# Backend
cd backend
npm ci
npx prisma migrate deploy
npx prisma generate
npm run build
pm2 reload mario-backend

# Frontend (NEXT_PUBLIC_API_URL é lido do .env.local no momento do build)
cd ../frontend
npm ci
npm run build
pm2 reload mario-frontend

# Checkout
cd ../checkout
npm ci
npm run build
pm2 reload mario-checkout
```

> Na primeira vez após esta mudança, recarregue a configuração do PM2 para que os novos
> comandos passem a valer: `pm2 delete mario-backend mario-frontend && pm2 start ecosystem.config.js && pm2 save`.

---

## Como configurar domínio próprio

Hoje o sistema acessa via túnel temporário do Cloudflare. Para usar `cobranca.canfy.com.br`:

### 1. No DNS do `canfy.com.br` (Registro.br, Cloudflare, etc):

Crie um registro **A** apontando para o IP do servidor:

```
Tipo: A
Nome: cobranca
Valor: <IP_DO_SERVIDOR>
TTL: 3600
```

### 2. No servidor, instale Nginx e Certbot:

```bash
sudo apt install -y nginx certbot python3-certbot-nginx
```

### 3. Crie a config do Nginx em `/etc/nginx/sites-available/cobranca.canfy.com.br`:

```nginx
server {
    listen 80;
    server_name cobranca.canfy.com.br;

    # Frontend (Next.js)
    location / {
        proxy_pass http://localhost:3002;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }

    # Backend (API)
    location /api/ {
        proxy_pass http://localhost:3001/;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }
}
```

### 4. Ative o site e gere o certificado HTTPS:

```bash
sudo ln -s /etc/nginx/sites-available/cobranca.canfy.com.br /etc/nginx/sites-enabled/
sudo nginx -t
sudo systemctl reload nginx
sudo certbot --nginx -d cobranca.canfy.com.br
```

### 5. Atualize o `frontend/.env.local`:

```
NEXT_PUBLIC_API_URL=https://cobranca.canfy.com.br/api
```

E rebuilde:

```bash
cd frontend && npm run build && pm2 reload mario-frontend
```

### 6. Pare o túnel temporário (opcional):

```bash
pm2 stop mario-tunnel
pm2 delete mario-tunnel
```

---

## Webhooks Asaas

O sistema recebe eventos de pagamento via webhook em:

```
POST https://cobranca.canfy.com.br/api/webhooks/asaas
```

### Configurar no Asaas:

Com `ASAAS_WEBHOOK_AUTO_CONFIGURE=verify` (padrão), o backend consulta o webhook da conta a cada
15 minutos, sem alterá-lo, e registra alertas se a fila estiver interrompida, houver penalizações,
a URL/HTTPS/token divergir ou faltarem eventos. Com `true`, além disso cria ou corrige o webhook
somente quando há diferença real — exige HTTPS na API de produção, une eventos sem remover os
manuais e **nunca** reativa uma fila interrompida (isso é feito no painel do Asaas depois de
corrigida a causa). Com `false`, nada é consultado.

Requisitos:

1. use um `WEBHOOK_SECRET` exclusivo de 32 a 255 caracteres, sem espaços e diferente da API key;
2. deixe `FRONTEND_URL=https://cobranca.canfy.com.br` ou informe
   `ASAAS_WEBHOOK_URL=https://cobranca.canfy.com.br/api/webhooks/asaas`;
3. para criar o webhook automaticamente (modo `true`), se a conta não retornar e-mail comercial,
   informe `ASAAS_WEBHOOK_EMAIL`.

O endpoint valida o token, **grava o evento no Postgres** e só então devolve **HTTP 200**; o
processamento é assíncrono (Bull/Redis). Se o Redis estiver fora, o evento fica no banco e é
processado quando ele voltar. O `providerEventId` impede processamento duplicado do mesmo evento.
Detalhes, alertas e conciliação: [docs/operacao-asaas.md](docs/operacao-asaas.md).

### Eventos processados:

- `PAYMENT_CONFIRMED` — pagamento confirmado pelo Asaas
- `PAYMENT_RECEIVED` — valor disponível na conta
- `PAYMENT_OVERDUE` — cobrança vencida
- `PAYMENT_REFUNDED` / `PAYMENT_CHARGEBACK` — pagamento estornado
- `PAYMENT_SPLIT_DONE` / `PAYMENT_SPLIT_CANCELLED` / `PAYMENT_SPLIT_DIVERGENCE_BLOCK(_FINISHED)` —
  liquidação, cancelamento e bloqueio de repasses

Outros eventos são aceitos e logados, mas não alteram o status da cobrança.

---

## Solução de problemas

### Backend não inicia

```bash
pm2 logs mario-backend --lines 50
# Causas comuns:
# - DATABASE_URL incorreta
# - Postgres não está rodando (docker compose up -d)
# - Migration pendente (npx prisma migrate deploy)
```

### Frontend mostra "Network Error" no login

- Verifique `NEXT_PUBLIC_API_URL` no frontend
- Verifique se o backend está respondendo: `curl http://localhost:3001/api/health`
- Confirme CORS no backend (`FRONTEND_URL` no `.env`)

### Cobrança paga mas não atualizou no painel

- O Webhook é o caminho principal e deve atualizar a cobrança assim que o Asaas entregar o evento.
- Como fallback, o sync a cada 5 minutos reconcilia também os registros do modelo novo `Payment`.
- Verifique `pm2 logs mario-backend` para confirmar o provisionamento do Webhook e o processamento.
- No painel Asaas, confira **Integrações → Logs de Webhooks** se houver falha de entrega.

### Split não aconteceu

- Confirme que é uma cobrança **avulsa** (não link de pagamento)
- Verifique se a subconta tem `walletId` válido em **Subcontas**
- Cheque os logs: `pm2 logs mario-backend | grep -i split`

---

## Suporte

Em caso de dúvidas técnicas durante o período de suporte combinado, entre em contato com o
desenvolvedor responsável.

Para suporte da API Asaas: https://docs.asaas.com/

---

## Licença

Software proprietário desenvolvido para uso exclusivo do cliente.
Todos os direitos reservados.
