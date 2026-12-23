# Classificação do catálogo: espectro e fitocanabinoides

O Canfy Cobranças continua sendo a única fonte oficial do catálogo. O espectro e os fitocanabinoides de cada produto são dados **comerciais** derivados do cadastro (nome, descrição e SKU): não são resultado de análise laboratorial e não substituem o COA.

## Onde fica a lógica

| Arquivo (`backend/src/modules/products/classification/`) | Papel |
| --- | --- |
| `catalog-text.ts` | Normalização: HTML → texto, remoção de acentos e ™®©, minúsculas, traços e aspas unificados, `Δ` → `delta`. |
| `spectrum-classifier.ts` | `classifySpectrum({ name, description, sku })` → espectro, situação (`CLASSIFIED`, `CONFLICT`, `UNKNOWN`), fonte que decidiu e todas as evidências, inclusive as descartadas. |
| `phytocannabinoid-detector.ts` | `detectPhytocannabinoids({ name, description }, catálogo)` → por composto: `PRESENT`, `ABSENT`, `INCONCLUSIVE` ou `CONFLICT`, com o trecho que sustenta a conclusão. |
| `phytocannabinoid-links.ts` | Plano de sincronização das associações (o que criar, remover, promover a manual, suprimir). |
| `classification-report.ts` | Relatório do catálogo (auditoria e simulação do preenchimento). |
| `product-lock.ts` | Bloqueio da linha do produto (`SELECT ... FOR UPDATE`) usado por toda gravação de cadastro e classificação. |

São funções puras e determinísticas. Não há serviço externo, IA, scraping nem leitura de PDF de COA.

## Espectro

Valores: `FULL_SPECTRUM`, `BROAD_SPECTRUM`, `ISOLATE`. Sem informação explícita o campo fica **nulo** ("Não informado"); nunca há valor padrão.

Fontes, em ordem de confiança:

1. **Campo rotulado na descrição** — `Espectro: Broad Spectrum`, `Tipo de extrato: Isolado`, `Spectrum = Full`. Só depois de um rótulo são aceitos valores curtos (`Amplo`, `Completo`, `Full`, `Broad`, `Isolado`).
2. **Nome do produto** — `Full Spectrum`, `Broad Spectrum`, `Isolate`, `Isolado`, `Espectro Completo/Total/Integral`, `Espectro Amplo`, `Amplo Espectro`.
3. **Texto livre da descrição** — os mesmos termos por extenso, quando afirmam algo sobre o produto.
4. **SKU** — apenas termos por extenso (`...-FULL-SPECTRUM-...`); abreviações como `FS`, `BS` ou `ISO` não classificam.

Regras:

- Campo rotulado e nome são fontes fortes. Se divergem entre si (ou dentro de si), a situação é `CONFLICT` e **nada é gravado**: o caso aparece no relatório para decisão manual.
- Texto livre e SKU só decidem quando nenhuma fonte forte informa o espectro.
- Menções negadas, comparativas ou explicativas são descartadas (ficam no relatório como `NEGATED_OR_COMPARATIVE`): "não é full spectrum", "diferente do isolado", "Full Spectrum vs Broad Spectrum", "o que é broad spectrum?".
- "Isolado" ligado a um ingrediente de um produto que declara outro espectro não reclassifica o produto ("Broad Spectrum + CBG Isolate" continua Broad Spectrum).
- "Isolado" em português fora do nome só vale junto de contexto de extrato ("CBD isolado", "extrato isolado"); "local isolado", "caso isolado" são ignorados.
- Usos de "espectro"/"spectrum" que as regras não reconhecem são listados em `unmappedTerms` para revisão, sem classificar.
- **Nunca** entram na decisão: concentração, quantidade de canabinoides, presença ou ausência de THC, marca, fornecedor, tipo, modalidade ou COA.

Persistência: `products.spectrum` (enum, nulo permitido) e `products.spectrum_source` (`AUTO` ou `MANUAL`). Com origem `AUTO` o valor é recalculado a cada salvamento do produto; com origem `MANUAL` a automação nunca altera o valor.

## Fitocanabinoides

O vocabulário é a tabela `phytocannabinoids` (os padrão mais os cadastrados pelo administrador). A identificação usa o símbolo (`CBD`, `CBN`…) e o nome completo, com fronteira de letra — `CBD` não casa dentro de `CBDV`/`CBDA`, `THC` não casa dentro de `THCV`/`THCA`. Símbolos cadastrados com espaço ou hífen (`D8 THC`) são reconhecidos como uma unidade.

Sinônimos aceitos (calibrados com o catálogo real, ver "Auditoria do catálogo real"):

- `D9`, `Delta 9`, `Delta-9 THC`, `Δ9-THC` → THC;
- `D8`, `Delta 8`, `Delta-8 THC` → o composto cadastrado como `D8 THC` (ou `D8`, `Delta 8`…), **somente se ele existir** no cadastro de fitocanabinoides; o mesmo vale para `D10`. Sem esse cadastro, a menção não associa nada — e nunca é tratada como THC.
- Siglas com dígito exigem fronteira de letra **e** de dígito: `D9` não casa em `D90` nem em códigos como `3D9`.

Um composto só é associado quando o cadastro **afirma a presença**:

- quantidade positiva ligada ao composto: `750mg CBN`, `CBD 1500 mg`, `1,25 mg CBD`, `CBD: 5%`;
- composição declarada: `Contém CBD e CBG`, `Canabinoides: CBD, CBN`, `formulado com CBG`;
- composto unido a outro afirmado (`CBD + CBN`, `CBD:CBG 1:1`) ou citado no nome do produto.

Não associam:

- **ausência declarada** (`ABSENT`): `THC Free`, `Sem THC`, `Zero THC`, `0% THC`, `THC 0mg`, `Non-THC`, `THC: ND`, `não contém THC`, `livre de THC`;
- **limite ou traço** (`INCONCLUSIVE`): `THC < 0,3%`, `até 0,2% de THC`, `pode conter traços de THC`;
- outros isômeros (`Delta-8 THC`, `Delta-10`) nunca associam o THC do cadastro (só o próprio composto, quando cadastrado — ver acima);
- menção apenas em endereço (URL) de produto ou no nome da marca;
- menção solta na descrição sem afirmar composição ("o CBD é estudado para…");
- substâncias que não são fitocanabinoides (melatonina, terpenos, vitaminas);
- qualquer inferência a partir do espectro (Full Spectrum **não** implica THC).

Texto que afirma e nega o mesmo composto é `CONFLICT`: não associa e vai para o relatório.

Persistência: `product_phytocannabinoids.source` (`AUTO` ou `MANUAL`) e a tabela `product_phytocannabinoid_suppressions`.

- Associações `MANUAL` (todas as anteriores a este recurso e as feitas pelo administrador) nunca são removidas pela automação — nem quando o texto declara ausência; nesse caso o relatório aponta `TEXT_DECLARES_ABSENT_BUT_LINKED`.
- A automação só cria associações `AUTO` e só remove as `AUTO` que o cadastro deixou de sustentar.
- O que o administrador retira de um produto fica suprimido: não é associado de novo ainda que o texto cite o composto. Recolocar manualmente desfaz a supressão.
- Nome, descrição, SKU, preços, fornecedor e elegibilidade nunca são alterados pela classificação.

## Quando a classificação roda

- **Produtos novos e editados**: dentro da mesma transação de `ProductsService.create` e `ProductsService.update`, único caminho de escrita de produtos (painel admin). Não há job nem fila.
- **Produtos legados**: procedimento controlado abaixo.
- **Correção manual**: no formulário do produto (campo Espectro: Automático, Full Spectrum, Broad Spectrum, Isolado, Não informado) ou pela API admin — `spectrum` (valor ou `null`) fixa como `MANUAL`; `spectrumSource: "AUTO"` devolve à classificação automática. `GET /products/:id` traz `spectrumDetection` (o que o cadastro sustenta) para comparação.

## Concorrência

Toda gravação de cadastro e de classificação de um produto começa por **bloquear a linha do produto** (`SELECT ... FOR UPDATE`, `product-lock.ts`) e só depois lê o que vai usar para decidir — nome, descrição, SKU, origem do espectro, associações e supressões. Vale para:

- `ProductsService.update` (as duas rotas: edição completa e PATCH só de espectro/fitocanabinoides): a leitura do produto, que antes acontecia fora da transação, passou para dentro dela, depois do bloqueio. As consultas de fornecedor e de SKU duplicado usam a mesma transação/conexão (com o bloqueio em mãos, pedir outra conexão ao pool esgotaria o pool sob edições simultâneas);
- `classify-products db --apply`: a leitura em lote serve só para o relatório e para pular quem já está em dia; para cada produto a alterar, a decisão é refeita dentro da transação, com a linha bloqueada e os dados relidos;
- `classify-products revert-run --apply`.

Duas operações sobre o mesmo produto nunca decidem com dados anteriores à gravação da outra: a segunda espera e enxerga o que a primeira confirmou. Produto excluído no intervalo é ignorado pelo lote (`productsGone` no resultado).

Cenários reproduzidos contra PostgreSQL real (`src/test-integration/product-classification-concurrency.int-spec.ts`). A técnica segura a linha com uma transação auxiliar, enfileira as operações na ordem desejada (conferindo em `pg_stat_activity` que cada uma está à espera do bloqueio) e as libera. **Antes da proteção, 7 dos 13 cenários falhavam:**

| Cenário | Antes | Depois |
| --- | --- | --- |
| Nome e descrição editados ao mesmo tempo (duas ordens) | classificação calculada com o texto antigo: associação que faltava, espectro nulo | corresponde ao cadastro final |
| Correção manual do espectro × edição do nome (duas ordens) | quando a correção gravava primeiro, a edição regravava o espectro como `AUTO`, desfazendo-a | correção manual preservada nas duas ordens |
| Dez edições simultâneas sem ordem controlada (3 rodadas) | classificação divergente do cadastro final | igual à de um salvamento isolado do mesmo cadastro |
| Lote × edição do nome | o lote gravava espectro e associação do texto antigo | classificação do texto novo |
| Lote × administrador que retira um composto | o composto retirado (e suprimido) era recriado pelo lote | não é recriado |
| Lote × exclusão do produto | o lote abortava com violação de chave estrangeira, sem processar os demais | segue; o produto conta em `productsGone` |
| Lote × correção manual do espectro | já era seguro (a gravação exige origem `AUTO`) | continua seguro |
| Dois lotes ao mesmo tempo | já era seguro | continua seguro |
| Remoção de um composto × edição da descrição (duas ordens) | já era seguro | continua seguro |

Limite conhecido (comportamento anterior a este recurso, não alterado): o formulário do painel envia a lista completa de fitocanabinoides que tinha ao ser aberto. Se uma associação for criada por outra operação depois de o formulário ter sido aberto e antes de ele ser salvo, o salvamento a remove e a registra como retirada pelo administrador. Vale a regra geral "o último salvamento vence" de todos os campos do formulário. Por isso o preenchimento dos legados deve ser feito em horário de pouco uso do painel; no catálogo real de 23/12/2026 a simulação indica **zero** associações a criar, o que elimina esse efeito no preenchimento inicial.

## Auditoria e preenchimento dos legados

O binário é `node scripts/classify-products.cjs` (exige `npm run build`; execute a partir de `backend/`). **Sem `--apply` nada é gravado.** Os comandos de banco usam a `DATABASE_URL` exportada ou, na falta dela, leem **somente essa chave** de `backend/.env`.

```bash
# 1. Auditoria somente leitura pela API de integração (chave com escopo catalog:read).
#    Não exige a migration nem o backend novo: usa nome, descrição, SKU e fitocanabinoides já publicados.
CANFY_CATALOG_AUDIT_KEY=... node scripts/classify-products.cjs api --url https://cobranca.canfy.com.br/api --report auditoria.json
#    Em ambiente cujo proxy de saída injeta o cabeçalho X-Canfy-Integration-Key (segredo de rede restrito a
#    host e caminho), o processo não recebe a chave:
node scripts/classify-products.cjs api --url https://cobranca.canfy.com.br/api --injected-key --report auditoria.json

# 2. Simulação contra o banco (depois da migration).
node scripts/classify-products.cjs db --report simulacao.json

# 3. Gravação, em lotes, uma transação por produto. Imprime o identificador da execução.
node scripts/classify-products.cjs db --apply --batch 100 --report aplicacao.json

# 4. Execuções gravadas e reversão de UMA execução.
node scripts/classify-products.cjs runs
node scripts/classify-products.cjs revert-run --run <id>            # mostra o que seria desfeito e o que seria preservado
node scripts/classify-products.cjs revert-run --run <id> --apply
```

O relatório JSON traz o resumo (produtos com/sem fitocanabinoides estruturados, cobertura antes e depois, classificados por espectro, conflitos, não informados, associações a criar por composto, termos não mapeados) e, por produto, as evidências, os casos ambíguos e os conflitos.

### Segurança da auditoria pela API (`api`)

- **Destino fixo**: só HTTPS (HTTP apenas para `localhost`, em testes); a URL informada não pode trazer usuário/senha, query nem fragmento; o caminho é sempre `<base>/integrations/v1/catalog/products`, qualquer que seja o sufixo informado. Destino inválido é recusado antes de qualquer requisição.
- **Redirecionamentos não são seguidos** (`redirect: 'manual'`): um 3xx encerra a auditoria com erro, sem reenviar a chave a outro endereço e sem exibir o `Location`.
- **A chave** vai somente no cabeçalho `X-Canfy-Integration-Key`, nunca na URL; não aparece em logs, relatórios nem mensagens de erro. Com `--injected-key` o processo sequer a conhece. Somente `GET`, com limite de tempo de 30 s por página.
- **Paginação conferida**: percorre todas as páginas em ordem estável; falha se o total informado mudar durante a leitura ou se o corpo vier fora do formato; se a quantidade de produtos únicos diferir do total, faz uma segunda passagem em ordem inversa e une os resultados; persistindo a diferença, encerra com "Paginação inconsistente". O relatório registra `pagination { reportedTotal, uniqueProducts, walks, pagesRequested, duplicatedAcrossPages, recoveredByReverseWalk, consistent }`.
- A chave de auditoria é de uso exclusivo do procedimento; nem o Canfy Cobranças nem o MsgDesk passam a depender dela.

### Garantias do `db --apply`

Cobertas por teste contra PostgreSQL real (`src/test-integration/product-catalog-classification.int-spec.ts` e `product-classification-concurrency.int-spec.ts`):

- grava somente `products.spectrum` quando a origem é `AUTO` e associações de origem `AUTO`;
- não altera `updated_at`, nome, descrição, SKU nem preço;
- é idempotente: reexecutar não altera nada (e não cria nova execução);
- preserva espectro manual, associações manuais e supressões;
- decide com a linha do produto bloqueada (ver "Concorrência");
- registra cada alteração no diário da execução, na mesma transação da alteração;
- conferência de consistência: uma nova simulação após a gravação deve indicar `wouldChange: 0` e `linksToAdd: 0`.

### Reversão por execução (`revert-run`)

O comando anterior `revert-auto` foi **removido**: ele apagava todo espectro e toda associação de origem `AUTO`, de qualquer época — inclusive a classificação legítima de produtos criados ou editados pelo painel depois do preenchimento.

No lugar dele, cada `db --apply` que altera algo é uma **execução** (`product_classification_runs`) e cada alteração é uma linha do diário (`product_classification_changes`): produto, tipo (`SPECTRUM`, `LINK_ADDED`, `LINK_REMOVED`), composto, espectro anterior e novo, e o `updated_at` do produto naquele momento. `revert-run --run <id>` desfaz somente as alterações daquela execução que **ainda são o estado vigente**, produto a produto, com a linha bloqueada:

| Situação do produto depois da execução | O que a reversão faz |
| --- | --- |
| Nada mudou | volta ao estado anterior: espectro anterior; associações criadas pela execução removidas; associações removidas pela execução recriadas |
| Salvo pelo painel (`updated_at` diferente do registrado) | **nada**: aquele salvamento reclassificou o produto (`PRODUCT_SAVED_AFTER_RUN`) |
| Espectro corrigido manualmente, ou alterado por execução posterior | o espectro fica como está (`STATE_CHANGED_AFTER_RUN`) |
| Associação assumida como `MANUAL` | a associação fica |
| Composto retirado e suprimido pelo administrador | não é recriado |
| Produto excluído | ignorado |
| Produto criado depois da execução | não faz parte do diário: intocado |

Sem `--apply` o comando só relata (contagens e a lista dos produtos preservados, com o motivo). Reexecutar não tem efeito: cada alteração é desfeita uma única vez (`reverted_at`).

Limites, por construção:

- Desfaz **somente** alterações do `db --apply`. A classificação feita no salvamento de um produto pelo painel não é uma execução e não é revertida por este comando (para devolvê-la à automação ou corrigi-la, use o formulário do produto).
- A proteção "salvo depois" depende de `updated_at`, que todo salvamento pelo painel atualiza. Uma alteração feita diretamente no banco, sem atualizar `updated_at`, não é percebida como salvamento posterior; nesse caso valem só as conferências de estado (o valor atual ainda é o que a execução gravou e continua `AUTO`).
- Um produto preservado por ter sido salvo depois é preservado **por inteiro** (não há reversão parcial dele).
- Depois de revertida, a execução continua listada em `runs` (com `revertedAt`); o diário não é apagado. Excluir um produto apaga as linhas dele no diário (chave estrangeira em cascata).
- Reverter não impede uma nova classificação: o próximo salvamento do produto pelo painel, ou um novo `db --apply`, classifica de novo.

Testes (PostgreSQL real): execução com sete produtos, seguida de salvamento, correção manual, exclusão, promoção a manual e cadastro de produto novo; simulação sem gravação; reversão; repetição sem efeito; duas execuções revertidas separadamente; `updated_at` e dados comerciais intactos.

## Auditoria do catálogo real (23/12/2026)

Auditoria **somente leitura** pela API de integração de produção (`api --injected-key`), antes de qualquer migration ou preenchimento. Nada foi gravado.

**Paginação**: total informado 251; produtos únicos 251; 2 páginas, 1 passagem; nenhum repetido; consistente. Nenhum nome de produto repetido no catálogo.

**Fitocanabinoides**

| Indicador | Valor |
| --- | --- |
| Produtos | 251 (todos ativos e elegíveis; 250 internacionais, 1 nacional) |
| Com fitocanabinoides já cadastrados | 250 (99,6%) |
| Sem nenhum | 1 (produto de teste, sem descrição) |
| Produtos que receberiam novas associações automáticas | 0 |
| Associações a criar / a remover | 0 / 0 |
| Conflitos (texto afirma e nega) | 0 |
| Cobertura antes → depois | 99,6% → 99,6% |
| Texto insuficiente para identificar qualquer composto | 10 produtos |

Distribuição (associações cadastradas / reproduzidas pelas regras): CBD 226/216, CBN 60/60, CBG 57/57, THC 45/40, CBC 9/9, D8 THC 9/9, THCV 6/6, CBDA 6/6, CBGA 2/2, CBDV 1/1, HHC 1/1. Das 422 associações cadastradas manualmente, as regras reproduzem 407 (96,4%) e **não propõem nenhuma que o cadastro não tenha**; 236 dos 251 produtos têm correspondência exata.

As 15 associações que as regras não reproduzem ficam assim por decisão (precisão antes de cobertura); todas já estão cadastradas manualmente e são preservadas:

- 5 produtos com "≤ 0,75 mg THC" (limite, não composição);
- 8 produtos sem composto no nome nem na descrição (o único "cbd" está no endereço do produto);
- 1 produto em que só a marca e o endereço citam CBD;
- 1 produto com "5mg Delta9 THC por gummy, com CBC e CBD" (CBD citado sem quantidade nem declaração de composição).

Calibração feita a partir dessas evidências (antes dela as regras reproduziam 397 associações, 94,1%): `D9`/`Delta 9` como THC ("15 mg D9 + 15 mg CBD") e `D8`/`Delta8` como o composto cadastrado `D8 THC` (9 produtos). Nenhuma regra foi afrouxada para os quatro grupos acima.

**Espectro**

| Indicador | Valor |
| --- | --- |
| Classificados | 250 (99,6%): Full Spectrum 151, Broad Spectrum 82, Isolado 17 |
| Sem espectro identificável | 1 (produto de teste) |
| Conflitos | 0 |
| Termos não mapeados | nenhum |
| Fonte que decidiu | campo `Espectro:` da descrição nos 250; o nome também informa o espectro em 180, sempre concordando |
| Cobertura antes → depois | 0% → 99,6% (250 produtos seriam gravados pelo preenchimento) |

Pontos do **cadastro** que merecem revisão humana antes do preenchimento (o classificador segue o campo explícito; não corrige o cadastro):

- produto marcado `Espectro: Broad Spectrum` com 150 mg de THC no nome e THC associado;
- produtos de D8 THC marcados `Full Spectrum`;
- produtos "THC Free" e um de THCV marcados `Isolado` pelo campo;
- um produto chamado "teste" ativo no catálogo.

## Runbook de publicação

Mecanismo real, conforme o repositório: backend, painel e checkout rodam no **PM2 do servidor** (`ecosystem.config.js`: `mario-backend`, `mario-frontend`, `mario-checkout`), o Redis em Docker; a atualização é feita **no servidor** por `scripts/deploy-pm2.sh` (avança por fast-forward até o upstream da branch que o servidor acompanha, faz `pg_dump`, `prisma migrate deploy`, `prisma generate`, build e `pm2 reload`). Não há deploy automático por CI: os workflows só validam. Guia geral: [operacao-asaas.md](operacao-asaas.md), seções 3.1 a 3.4. O que este documento não pode afirmar — a branch que o servidor acompanha, o commit em produção, a definição efetiva do PM2 — é conferido no passo 1.

Cada passo que altera produção exige autorização expressa.

1. **Verificação e backup** (somente leitura). No servidor, na raiz do repositório:
   ```bash
   git rev-parse HEAD && git status --short --untracked-files=no && git rev-parse --abbrev-ref '@{u}'
   pm2 jlist | node -e 'let r="";process.stdin.on("data",c=>r+=c).on("end",()=>{for(const p of JSON.parse(r))console.log(p.name,p.pm2_env.status,[].concat(p.pm2_env.args||[]).join(" "))})'
   curl -s http://127.0.0.1:3001/api/health/ready
   cd backend && npx prisma migrate status
   ```
   Esperado: sem alterações locais; `mario-backend online run start:prod`; `status ok`; uma única migration pendente depois do merge (`20261223120000_product_spectrum_classification`). O `pg_dump` é feito pelo script do passo 2, imediatamente antes da migration (`~/canfy-backups/canfy-<data>-<commit>.dump`); confirme que `pg_dump` existe e é compatível com o servidor (`pg_dump --version`). Não use `SKIP_DB_BACKUP=1`.
2. **Publicação do Canfy Cobranças** (compatível com clientes atuais). Merge da PR na branch que o servidor acompanha e, no servidor, `scripts/deploy-pm2.sh`. O painel é recompilado pelo script (o formulário de produtos mudou); o checkout não muda.
3. **Migration, na ordem do script**: backup → `prisma migrate deploy` → `prisma generate` → build → `pm2 reload mario-backend` → espera `/api/health/ready = ok` → painel. Durante o build, o backend **anterior** atende sobre o schema novo: a migration só acrescenta (colunas nulas ou com padrão, um índice, três tabelas, três tipos) e nenhuma linha existente é alterada. Conferência depois do script:
   ```bash
   cd backend && npx prisma migrate status          # "Database schema is up to date"
   ls -la ~/canfy-backups | tail -2 && pg_restore --list ~/canfy-backups/<arquivo>.dump | head -5
   ```
   ```sql
   SELECT count(*) FILTER (WHERE spectrum IS NOT NULL) AS com_espectro, count(*) AS produtos FROM products;      -- 0 | total
   SELECT source, count(*) FROM product_phytocannabinoids GROUP BY source;                                       -- só MANUAL
   SELECT (SELECT count(*) FROM product_classification_runs) AS execucoes,
          (SELECT count(*) FROM product_phytocannabinoid_suppressions) AS supressoes;                            -- 0 | 0
   ```
   (Produtos salvos pelo painel depois do passo 2 já aparecem classificados; é o comportamento novo.)
4. **Simulação** (não grava): `cd backend && node scripts/classify-products.cjs db --report ~/canfy-backups/classificacao-simulacao.json`.
5. **Revisão das classificações propostas**. Compare o resumo com a auditoria acima (espectro: ~250 a gravar; associações: 0 a criar, 0 a remover; conflitos: 0). Diferenças indicam mudança no cadastro desde a auditoria: revise produto a produto no relatório. Decida antes os pontos de cadastro listados em "Auditoria do catálogo real" (corrigir a descrição ou fixar o espectro manualmente no painel).
6. **Preenchimento, somente com autorização**, em horário de pouco uso do painel:
   ```bash
   node scripts/classify-products.cjs db --apply --batch 100 --report ~/canfy-backups/classificacao-aplicacao.json
   ```
   Anote a linha `Execução: <id>`.
7. **Verificação pós-preenchimento**:
   ```bash
   node scripts/classify-products.cjs runs
   ```
   ```sql
   SELECT spectrum, spectrum_source, count(*) FROM products GROUP BY 1, 2 ORDER BY 1, 2;
   SELECT kind, count(*) FROM product_classification_changes WHERE run_id = '<id>' GROUP BY kind;
   SELECT count(*) FROM product_classification_changes c JOIN products p ON p.id = c.product_id
    WHERE c.run_id = '<id>' AND p.updated_at <> c.product_updated_at;   -- 0, salvo produtos editados depois
   ```
   As contagens por espectro devem bater com `applied` do relatório e com a simulação do passo 4.
8. **Idempotência**: repita o passo 4. Esperado: `wouldChange: 0`, `linksToAdd: 0`, `linksToRemove: 0`. Um novo `db --apply` deve responder "nenhuma alteração, nada gravado" e não criar execução.
9. **Validação pela API real** (somente leitura, chave `catalog:read`):
   ```bash
   node scripts/classify-products.cjs api --url https://cobranca.canfy.com.br/api --injected-key --report auditoria-pos.json   # ou com CANFY_CATALOG_AUDIT_KEY
   ```
   Paginação consistente e total igual ao do banco. Em seguida, uma consulta por filtro (`?spectrum=BROAD_SPECTRUM&limit=1`, `?spectrum=UNKNOWN&limit=1`, `?phytocannabinoidIds=<CBD>,<CBN>&phytocannabinoidMode=all&limit=1`): `pagination.total` igual às contagens do passo 7, `data[].spectrum` presente, `facets.spectra` e `facets.phytocannabinoids` presentes. Uma consulta sem os parâmetros novos deve devolver o mesmo total de antes.
10. **Publicação do MsgDesk**: merge da PR do MsgDesk (a publicação de produção do MsgDesk é feita pela Netlify a partir da `main`; confira o Deploy Preview da PR antes). O MsgDesk novo funciona com o backend anterior (os filtros simplesmente não aparecem), mas só passa a oferecê-los depois dos passos 2 a 8.
11. **Teste funcional com dados reais**, por perfil autorizado (owner/admin, atendente, médico): os filtros Espectro e Fitocanabinoides aparecem; cada opção de espectro mostra o total do passo 7 (no perfil restrito, somente ativos e elegíveis); "Todos" × "Qualquer um" com dois compostos; combinação com tipo, modalidade, marca, COA e busca; paginação; barra de progresso em cada consulta; ficha do produto com espectro e fitocanabinoides; perfis restritos não veem produtos, compostos nem contagens de itens inativos ou pendentes; celular.
12. **Rollback**, do mais leve ao mais pesado:
    - *MsgDesk*: republicar o deploy anterior na Netlify (ou reverter o merge). Não depende do Canfy.
    - *Preenchimento*: `revert-run --run <id>` (simulação), conferir, `--apply`. Preserva correções manuais e produtos salvos depois (ver "Reversão por execução").
    - *Código do Canfy*: [operacao-asaas.md](operacao-asaas.md), seção 3.4 (`git checkout --detach <commit anterior>`, build, reload). **Não** reverter a migration: é aditiva e o código anterior funciona com ela. Com o código anterior, os salvamentos deixam de manter a classificação e o filtro `spectrum` volta a ser recusado (400) — reverta o MsgDesk antes, ou ele deixa de oferecer os filtros sozinho (as facets somem).
    - *Banco*: restaurar o `pg_dump` só como último recurso e nunca sobre dados mais novos (perderia pagamentos recebidos depois).

## Contrato

`GET /api/integrations/v1/catalog/products` e `GET /api/integrations/v1/catalog/products/:id` (escopo `catalog:read`).

**Já existiam antes deste recurso** (sem mudança de formato nem de comportamento):

| Item | Descrição |
| --- | --- |
| `data[].phytocannabinoids` | `[{ id, name, fullName }]`. O catálogo **já publicava** os fitocanabinoides de cada produto. O serviço interno passou a carregar também a origem (`AUTO`/`MANUAL`), que é dado administrativo; o controlador de integração devolve explicitamente só os três campos de sempre. |
| `phytocannabinoidIds` (query) | UUIDs em parâmetro repetido ou separados por vírgula; máximo 30. |
| `phytocannabinoidMode` (query) | `any` (padrão) ou `all`. |
| Demais campos de `data[]`, `pagination`, `summary`, `facets.brands`, `facets.suppliers` | Inalterados. |

**Acrescentados por este recurso** (somente acréscimos):

| Item | Descrição |
| --- | --- |
| `spectrum` (query) | `FULL_SPECTRUM`, `BROAD_SPECTRUM`, `ISOLATE` ou `UNKNOWN` (produtos sem espectro). Outro valor → 400. |
| `data[].spectrum` | Valor do espectro ou `null`. |
| `facets.phytocannabinoids` | `[{ id, name, fullName, count }]` — somente compostos associados a pelo menos um produto do conjunto visível. |
| `facets.spectra` | `[{ value, count }]` para os quatro valores, no conjunto visível. |
| API administrativa (`/products`) | `spectrum`, `spectrumSource`, `phytocannabinoids[].source` nas respostas; `spectrumDetection` em `GET /products/:id`; `spectrum` e `spectrumSource` aceitos em `POST`/`PATCH`. |

Mudanças de comportamento (não de formato):

- Ao salvar um produto, os compostos que o nome/descrição afirmam são associados automaticamente (`AUTO`), e um composto que o administrador retira fica suprimido para a automação.
- A ordenação da listagem ganhou o `id` como desempate. A ordem entre valores diferentes é a mesma; entre valores iguais (nomes ou datas repetidos) ela passa a ser determinística, o que impede um produto de repetir ou faltar entre páginas.

Os filtros são aplicados no banco, antes da paginação, e combinam com todos os demais. `summary` e `facets` descrevem o conjunto visível (todo o catálogo, ou somente ativos e elegíveis quando `eligible=true`) e não mudam com os filtros de busca. Com `eligible=true`, compostos e contagens de produtos inativos ou inelegíveis não aparecem.

### Consumidores conferidos

| Consumidor | Como consome | Efeito |
| --- | --- | --- |
| MsgDesk (versão em produção e a nova) | `/integrations/v1/catalog/products` no servidor; a versão em produção não valida campos desconhecidos e lê `phytocannabinoids[].name/fullName`. | Nenhuma regressão: só campos novos. A versão nova oferece os filtros quando `facets.spectra`/`facets.phytocannabinoids` existem e funciona sem eles (testado com backend anterior simulado). |
| Calculadora Canfy (`calculadora-canfy`, `lib/catalogo-api.mjs`, `public/assets/catalog.js`) | Mesma rota com `fulfillmentType=INTERNATIONAL&active=true&eligible=true&page&limit=200`, sem ordenação explícita; aproveita só os campos que usa (de `phytocannabinoids`, o `name`); deduz o espectro do texto por conta própria; **recusa o catálogo inteiro** se a quantidade de ids únicos diferir do total. | Nenhuma regressão: parâmetros e campos usados inalterados; `spectrum` é ignorado. O desempate por `id` protege justamente a conferência de ids únicos dela. |
| Painel administrativo (`frontend/src/app/(panel)/products/page.tsx`) | `/products` (JWT). Envia sempre a lista completa de fitocanabinoides do formulário. | Alterado nesta entrega (campo Espectro). Os campos novos das respostas são opcionais para o formulário. |

Teste de contrato: `product-catalog-classification.int-spec.ts` compara os nomes de campos da resposta com os observados na API de produção antes deste recurso (todos presentes; diferença = somente `spectrum`, `facets.phytocannabinoids`, `facets.spectra`).
