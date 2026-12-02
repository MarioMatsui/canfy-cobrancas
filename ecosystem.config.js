module.exports = {
  apps: [
    {
      name: 'mario-backend',
      cwd: './backend',
      // Executa o build compilado (dist/), sem o compilador TypeScript em modo
      // watch. Requer `npm run build` em backend/ antes de `pm2 reload`.
      script: 'npm',
      args: 'run start:prod',
      autorestart: true,
      // Tempo para o encerramento gracioso (conclui o webhook em processamento).
      kill_timeout: 15000,
      max_restarts: 50,
      restart_delay: 3000,
      watch: false,
      env: {
        // Mantido como antes de propósito: com NODE_ENV=production o backend
        // passa a recusar origens *.trycloudflare.com no CORS (túnel atual) e
        // desativa o Swagger. Troque para 'production' somente depois de
        // configurar FRONTEND_URL com o domínio definitivo (ver README).
        NODE_ENV: 'development',
        PORT: 3001,
      },
    },
    {
      name: 'mario-frontend',
      cwd: './frontend',
      // Servidor de produção (standalone) do build gerado por `npm run build`
      // em frontend/. Antes: `next dev`, que compilava as rotas sob demanda e
      // servia o bundle de desenvolvimento (~14x mais JavaScript).
      script: 'npm',
      args: 'run start:standalone',
      autorestart: true,
      max_restarts: 50,
      restart_delay: 3000,
      watch: false,
      env: {
        NODE_ENV: 'production',
        PORT: 3002,
        HOSTNAME: '0.0.0.0',
      },
    },
    {
      name: 'mario-checkout',
      cwd: './checkout',
      script: 'npm',
      args: 'start',
      autorestart: true,
      max_restarts: 50,
      restart_delay: 3000,
      watch: false,
      env: {
        NODE_ENV: 'production',
        PORT: 4020,
        HOSTNAME: '0.0.0.0',
        NEXT_PUBLIC_API_URL: '/api',
      },
    },
    {
      name: 'mario-tunnel',
      script: process.env.HOME + '/.local/bin/cloudflared',
      args: 'tunnel --url http://localhost:3002',
      autorestart: true,
      max_restarts: 100,
      restart_delay: 5000,
      watch: false,
    },
  ],
};
