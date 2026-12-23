'use strict';
/**
 * Classificação do catálogo: espectro e fitocanabinoides (dry-run por padrão).
 * Execute a partir de backend/ depois de `npm run build`:
 *
 *   CANFY_CATALOG_AUDIT_KEY=... node scripts/classify-products.cjs api --url https://host/api --report auditoria.json
 *   node scripts/classify-products.cjs api --url https://host/api --injected-key --report auditoria.json
 *   node scripts/classify-products.cjs db --report previa.json
 *   node scripts/classify-products.cjs db --apply --report aplicado.json
 *   node scripts/classify-products.cjs runs
 *   node scripts/classify-products.cjs revert-run --run <id> [--apply] [--report reversao.json]
 *
 * Nada é gravado sem --apply. `api` nunca grava. Não inicia servidor, filas nem rotinas agendadas.
 */
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const entry = ['dist/cli/classify-products.js', 'dist/src/cli/classify-products.js']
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
  })
  .catch((error) => {
    // Mensagem curta: sem pilha, sem parâmetros de consulta e sem endereço de banco.
    console.error('Falha: ' + String((error && error.message) || error).split('\n').filter(Boolean).slice(-1)[0]);
    process.exitCode = 1;
  });
