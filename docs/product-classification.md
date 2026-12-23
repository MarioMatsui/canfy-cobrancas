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

O vocabulário é a tabela `phytocannabinoids` (os 11 padrão mais os cadastrados pelo administrador). A identificação usa o símbolo (`CBD`, `CBN`…) e o nome completo, com fronteira de letra — `CBD` não casa dentro de `CBDV`/`CBDA`, `THC` não casa dentro de `THCV`/`THCA`.

Um composto só é associado quando o cadastro **afirma a presença**:

- quantidade positiva ligada ao composto: `750mg CBN`, `CBD 1500 mg`, `1,25 mg CBD`, `CBD: 5%`;
- composição declarada: `Contém CBD e CBG`, `Canabinoides: CBD, CBN`, `formulado com CBG`;
- composto unido a outro afirmado (`CBD + CBN`, `CBD:CBG 1:1`) ou citado no nome do produto.

Não associam:

- **ausência declarada** (`ABSENT`): `THC Free`, `Sem THC`, `Zero THC`, `0% THC`, `THC 0mg`, `Non-THC`, `THC: ND`, `não contém THC`, `livre de THC`;
- **limite ou traço** (`INCONCLUSIVE`): `THC < 0,3%`, `até 0,2% de THC`, `pode conter traços de THC`;
- outros isômeros (`Delta-8 THC`, `Delta-10`), que não são o THC do cadastro;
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

## Auditoria e preenchimento dos legados

O binário é `node scripts/classify-products.cjs` (exige `npm run build`). **Sem `--apply` nada é gravado.**

```bash
# 1. Auditoria somente leitura pela API de integração (chave com escopo catalog:read).
#    Não exige a migration nem o backend novo: usa apenas nome, descrição, SKU e fitocanabinoides já publicados.
CANFY_CATALOG_AUDIT_KEY=... node scripts/classify-products.cjs api --url https://cobranca.canfy.com.br/api --report auditoria.json

# 2. Simulação contra o banco (depois da migration).
node scripts/classify-products.cjs db --report simulacao.json

# 3. Gravação, em lotes, uma transação por produto.
node scripts/classify-products.cjs db --apply --batch 100 --report aplicacao.json

# Reversão de tudo o que a automação gravou (dados manuais permanecem).
node scripts/classify-products.cjs revert-auto          # mostra o que seria desfeito
node scripts/classify-products.cjs revert-auto --apply
```

O relatório JSON traz o resumo (produtos com/sem fitocanabinoides estruturados, com informação explícita no nome/descrição, classificados por espectro, conflitos, não informados, associações a criar por composto, termos não mapeados) e, por produto, as evidências, os casos ambíguos e os conflitos.

Garantias do `db --apply`, cobertas por teste contra PostgreSQL real (`src/test-integration/product-catalog-classification.int-spec.ts`):

- grava somente `products.spectrum` quando a origem é `AUTO` e associações de origem `AUTO`;
- não altera `updated_at`, nome, descrição, SKU nem preço;
- é idempotente: reexecutar não altera nada;
- preserva espectro manual, associações manuais e supressões;
- conferência de consistência: uma nova simulação após a gravação deve indicar `wouldChange: 0` e `linksToAdd: 0`.

Ordem de implantação: migration (`npx prisma migrate deploy`) → backend → simulação e revisão do relatório → gravação autorizada → MsgDesk. A migration é aditiva (colunas com nulo/padrão, um índice, uma tabela); backend antigo continua funcionando sobre o schema novo, e clientes que não enviam os novos parâmetros recebem as mesmas respostas, com campos adicionais.

## Contrato

`GET /api/integrations/v1/catalog/products` (escopo `catalog:read`) — mudanças aditivas:

| Item | Descrição |
| --- | --- |
| `spectrum` (query) | `FULL_SPECTRUM`, `BROAD_SPECTRUM`, `ISOLATE` ou `UNKNOWN` (produtos sem espectro). Outro valor → 400. |
| `phytocannabinoidIds` (query) | Já existente. UUIDs em parâmetro repetido ou separados por vírgula; máximo 30. |
| `phytocannabinoidMode` (query) | Já existente. `any` (padrão) ou `all`. |
| `data[].spectrum` | Valor do espectro ou `null`. |
| `data[].phytocannabinoids` | `[{ id, name, fullName }]` (a origem AUTO/MANUAL não é publicada). |
| `facets.phytocannabinoids` | `[{ id, name, fullName, count }]` — somente compostos associados a pelo menos um produto do conjunto visível. |
| `facets.spectra` | `[{ value, count }]` para os quatro valores, no conjunto visível. |

Os filtros são aplicados no banco, antes da paginação, e combinam com todos os demais. `summary` e `facets` descrevem o conjunto visível (todo o catálogo, ou somente ativos e elegíveis quando `eligible=true`) e não mudam com os filtros de busca. Com `eligible=true`, compostos e contagens de produtos inativos ou inelegíveis não aparecem.
