'use strict';
/**
 * Conciliação com o Asaas (dry-run por padrão). Execute a partir de backend/
 * depois de `npm run build`:
 *
 *   node scripts/reconcile.cjs payments --from 2026-11-20 --to 2026-12-01
 *   node scripts/reconcile.cjs webhooks
 *   node scripts/reconcile.cjs split-status-normalize
 *
 * Nada é gravado sem --apply (webhooks, split-status-normalize) ou
 * --apply-safe (payments). Não inicia servidor, filas nem rotinas agendadas.
 */
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const entry = ['dist/cli/reconcile.js', 'dist/src/cli/reconcile.js']
  .map((file) => path.join(root, file))
  .filter((file) => fs.existsSync(file))
  .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)[0];

if (!entry) {
  console.error('Build não encontrado: execute npm run build em backend/.');
  process.exit(1);
}

process.chdir(root);
require(entry)
  .main(process.argv.slice(2))
  .then((code) => {
    process.exitCode = code;
  });
