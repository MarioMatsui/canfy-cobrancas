# Modalidade Canfy (produto avulso sem fornecedor externo)

Terceira modalidade operacional e financeira de item, ao lado de **Nacional** e
**Internacional**. Um item Canfy é um produto avulso operado pela própria Canfy:
não tem fornecedor externo, não gera repasse comercial nem repasse de frete a
terceiros, e o resultado comercial e o frete Canfy permanecem na conta principal.

Nacional, Internacional, produtos do catálogo e consultas médicas funcionam
exatamente como antes. Isso é coberto por testes de regressão contra uma linha
de base capturada com o código anterior à mudança.

## 1. Regras de negócio

| Regra | Comportamento |
|---|---|
| Onde pode ser usada | Somente em **item avulso** (`productName`, sem `productId`) de pedido `PRODUCT`. |
| Como é escolhida | Sempre de forma **explícita**: `items[].fulfillmentType = "CANFY"`. A ausência de fornecedor **nunca** implica Canfy. Item avulso sem fornecedor e sem `CANFY` continua rejeitado. |
| Fornecedor | Proibido. Um item `CANFY` com `supplierSubaccountId` é rejeitado como contraditório; o fornecedor **não** é descartado em silêncio. |
| Catálogo | Produto do catálogo (`productId`) nunca pode ser Canfy. |
| Consulta médica | Não aceita item Canfy nem frete Canfy. |
| Tipo de produto | `productType` continua obrigatório. |
| Moeda | BRL (sem conversão cambial). |
| Ativação | A **criação** de itens Canfy exige a configuração `canfy_fulfillment_enabled = "true"` (valor exato). Ausente ou qualquer outro valor bloqueia. Consultar, pagar, reconciliar e receber webhooks de cobranças Canfy já existentes nunca depende da chave. |
| Modalidade explícita divergente | Em item com fornecedor (avulso ou catálogo), `fulfillmentType` é opcional. Se for informado e divergir da modalidade do fornecedor, a requisição é **rejeitada**. Se for omitido, vale o comportamento legado: a modalidade vem do fornecedor. |

## 2. Fretes

Existem três fretes independentes, cada um gravado como **uma** linha agregada em
`shipments` quando a modalidade está presente no pedido.

| Frete | Campo | Ausente | Destino |
|---|---|---|---|
| Nacional | `nationalShippingAmount` | 0 | Rateado entre os fornecedores nacionais, proporcional aos itens de cada um. |
| Internacional | `internationalShippingAmount` | `international_shipping_default` (150,00) | Rateado entre os fornecedores internacionais, proporcional aos itens de cada um. |
| **Canfy** | `canfyShippingAmount` | **0** (não herda nenhum padrão) | **Conta principal**. Nunca é rateado e nunca gera split. |

Validações do frete Canfy:

- aceita valores manuais e o **0 explícito**;
- rejeita valores negativos, `NaN`, infinitos e valores com mais de 2 casas decimais (no DTO e no serviço);
- é somado **uma única vez** ao total, mesmo com vários itens Canfy;
- frete Canfy positivo sem item Canfy é rejeitado; 0 sem item Canfy é ignorado, como já acontece com as outras modalidades;
- é rejeitado em consultas médicas.

O algoritmo de rateio dos fretes Nacional e Internacional não mudou, incluindo o
tratamento do centavo remanescente, que fica no último fornecedor.

## 3. Fórmulas (backend, `Prisma.Decimal`, 2 casas)

```
subtotal          = Σ itens (todas as modalidades, inclusive Canfy)
base fornecedor   = Σ itens daquele fornecedor            (itens Canfy não têm fornecedor)
base médico       = subtotal                               (inclui itens Canfy; frete fora)
repasse comercial = base × % (ou valor fixo)
margem            = subtotal − Σ repasses comerciais
desconto          ≤ margem                                 (frete Canfy não amplia a margem)
frete total       = nacional + internacional + Canfy
total             = subtotal − desconto + frete total      (> 0)
repasse fornecedor= comercial + frete N/I rateado
conta principal   = total − Σ repasses
```

Invariantes verificadas a cada criação. A violação aborta a criação antes da
transação.

1. `frete total = frete de fornecedores (N+I) + frete da conta principal (Canfy)`
2. `Σ shippingValue dos splits = frete de fornecedores`: todo frete N/I é distribuído e nenhum frete Canfy é distribuído.
3. Splits que não são de fornecedor (médico) têm `shippingValue = 0`.
4. `Σ repasses = Σ repasses comerciais + frete de fornecedores`. Substitui a antiga regra `= comercial + frete total`.
5. `conta principal ≥ 0`.
6. `conta principal = margem − desconto + frete Canfy`. É a equivalência pedida para o saldo residual bruto.

As invariantes 5 e 6 decorrem algebricamente das anteriores. Elas foram mantidas
como checagens defensivas.

## 4. Exemplos comprovados por teste (fornecedor 70%, médico 5%)

Os cenários estão em `backend/src/modules/charges/__tests__/charges.canfy.spec.ts`,
na paridade com o painel e no teste de integração com PostgreSQL real.

| Cenário | Entrada | Repasses | Total | Conta principal |
|---|---|---|---|---|
| A | Canfy R$ 100 | nenhum | 100,00 | 100,00 |
| B | Canfy R$ 100 + frete Canfy 30 | nenhum | 130,00 | 130,00 |
| C | B + médico 5% | médico 5,00 | 130,00 | 125,00 |
| D | Nacional 100 (frete 20) + Canfy 100 (frete 30) | nacional 90,00 | 250,00 | 160,00 |
| E | Nacional 100 (20) + Internacional 100 (150) + Canfy 100 (30) + médico | nacional 90,00 · internacional 220,00 · médico 15,00 | 500,00 | 175,00 |
| F | E + desconto R$ 20 | iguais a E | 480,00 | 155,00 |

No cenário F, a conta principal soma a margem após o desconto e o frete Canfy:
125,00 + 30,00.

## 5. Contrato para o MsgDesk (`POST /api/integrations/v1/charges`)

### 5.1 Campos novos

| Campo | Tipo | Obrigatório | Valores | Observação |
|---|---|---|---|---|
| `items[].fulfillmentType` | string | não | `NATIONAL`, `INTERNATIONAL`, `CANFY` | `CANFY` exige item avulso sem `supplierSubaccountId`. `NATIONAL`/`INTERNATIONAL`, se enviados, devem coincidir com o fornecedor. |
| `canfyShippingAmount` | number | não | ≥ 0, até 2 casas | Só pode ser positivo com item `CANFY`. Omitido equivale a 0. |

O `ValidationPipe` global usa `forbidNonWhitelisted`, portanto qualquer outro
campo desconhecido continua sendo rejeitado com 400.

### 5.2 Exemplo: venda mista (cenário E)

```json
{
  "orderKind": "PRODUCT",
  "customerName": "Nome do paciente",
  "customerCpfCnpj": "00000000000",
  "items": [
    { "productName": "Óleo nacional", "productType": "OIL", "supplierSubaccountId": "<uuid fornecedor nacional>", "unitPrice": 100, "quantity": 1 },
    { "productName": "Óleo importado", "productType": "OIL", "supplierSubaccountId": "<uuid fornecedor internacional>", "unitPrice": 100, "quantity": 1 },
    { "productName": "Produto Canfy", "productType": "OIL", "fulfillmentType": "CANFY", "unitPrice": 100, "quantity": 1 }
  ],
  "nationalShippingAmount": 20,
  "internationalShippingAmount": 150,
  "canfyShippingAmount": 30,
  "doctorSubaccountId": "<uuid médico>"
}
```

A resposta tem o mesmo formato de hoje: `totals.subtotal = "300.00"`,
`totals.shipping = "200.00"` (já inclui o frete Canfy) e `totals.total = "500.00"`.

### 5.3 Exemplo: somente Canfy

```json
{
  "orderKind": "PRODUCT",
  "customerName": "Nome do paciente",
  "customerCpfCnpj": "00000000000",
  "items": [{ "productName": "Produto Canfy", "productType": "OIL", "fulfillmentType": "CANFY", "unitPrice": 100, "quantity": 1 }],
  "canfyShippingAmount": 30
}
```

### 5.4 Erros esperados (HTTP 400)

| Situação | Mensagem (trecho) |
|---|---|
| `CANFY` com fornecedor | `a modalidade Canfy não pode ter fornecedor externo` |
| `CANFY` em produto do catálogo | `produtos do catálogo não podem usar a modalidade Canfy` |
| `CANFY` em consulta | `a modalidade Canfy não se aplica a consultas médicas` |
| Chave desligada | `a modalidade Canfy está desabilitada (configuração canfy_fulfillment_enabled)` |
| Item avulso sem fornecedor e sem `CANFY` | `informe o fornecedor (ou selecione explicitamente a modalidade Canfy)` |
| Modalidade explícita divergente | `a modalidade informada (X) diverge da modalidade do fornecedor` |
| Frete Canfy positivo sem item Canfy | `Frete Canfy informado, mas o pedido não possui item Canfy` |
| Frete Canfy inválido | erro de validação do DTO em `canfyShippingAmount`, ou `Frete Canfy inválido` |
| Frete Canfy em consulta | `Consulta médica não deve possuir frete` |

### 5.5 Compatibilidade

- **Payloads atuais do MsgDesk não mudam de comportamento.** Eles não enviam
  `fulfillmentType` nem `canfyShippingAmount`; antes, o DTO de integração nem
  aceitava `fulfillmentType`.
- **Hash de idempotência.** Os campos novos são opcionais e não têm valor
  padrão no DTO, por isso o hash das requisições legadas não muda. Um teste fixa
  o hash calculado com o código anterior. Payloads realmente diferentes geram
  hashes diferentes: `CANFY` versus sem `CANFY`, frete Canfy 0 versus ausente, e
  modalidade explícita versus omitida. Reenviar a mesma `Idempotency-Key` com
  payload diferente continua retornando 409.

### 5.6 Leituras (`GET /api/integrations/v1/charges` e `/charges/:id`)

- `items[].fulfillmentType` pode valer `"CANFY"`, sempre com `items[].supplier = null`.
- `totals.shipping` é o frete total, que inclui o frete Canfy. As respostas de
  integração não discriminam fretes por modalidade, tanto antes quanto agora.
- Fornecedores e produtos (`/suppliers`, `/products`) **nunca** retornam `CANFY`.
  Isso é garantido por CHECK no banco e por verificação no serviço.

### 5.7 Pendências no MsgDesk

Verificado em leitura, sem nenhuma alteração no repositório do MsgDesk. Nada
disso quebra o MsgDesk atual.

1. `src/lib/sales/salesService.ts` (`formatFulfillment`) exibe **"Não informado"**
   para `CANFY`. É apenas cosmético e deve ganhar o rótulo "Canfy".
2. O tipo TypeScript da modalidade do item aceita só `NATIONAL | INTERNATIONAL`.
   O cliente faz um cast do JSON sem validar o schema
   (`src/lib/canfy/client.server.ts`), então não há falha em tempo de execução.
3. O formulário de cobrança do MsgDesk não oferece a opção Canfy nem o campo de
   frete Canfy. Para vender Canfy pelo MsgDesk, é preciso enviar
   `fulfillmentType: "CANFY"` sem fornecedor e, quando houver, `canfyShippingAmount`.
4. `supplier` já é tratado como opcional (com checagem de nulo) na listagem de vendas.

## 6. Pagamento (Asaas)

O payload do Asaas **não muda**. Os repasses são montados a partir dos
`ChargeSplit` persistidos.

- Cobrança sem nenhum repasse (por exemplo, só Canfy e sem médico) vai com `split: []`.
  Esse já era o comportamento de consultas sem médico.
- Nenhum split é criado para a conta principal. A wallet da própria conta emissora
  nunca é enviada, pois o Asaas proíbe isso.
- Pix, cartão à vista e parcelado (`totalFixedValue`), reconciliação, webhooks e
  estornos funcionam sem alteração. Com zero repasses, nenhum `SplitResult` é criado.

**Validação externa pendente.** A documentação do Asaas não descreve
explicitamente `split: []` na **criação**. Esse envio já ocorre hoje em consultas
sem médico, mas deve ser confirmado no sandbox ou na primeira cobrança real antes
do uso amplo (ver checklist).

## 7. Banco de dados

Há duas migrations, ambas aditivas, sem `UPDATE` e sem reclassificação de histórico.

- `20261210120000_canfy_fulfillment_enum` acrescenta `CANFY` a `FulfillmentType` e
  `ShipmentType`. Ela fica isolada porque o PostgreSQL não permite usar o valor novo
  na mesma transação em que ele foi adicionado.
- `20261210120100_canfy_fulfillment_guards` cria três CHECKs:
  - `subaccounts_fulfillment_type_external_check`: subconta só `NULL`, `NATIONAL` ou `INTERNATIONAL`;
  - `products_fulfillment_type_external_check`: produto só `NATIONAL` ou `INTERNATIONAL`;
  - `charge_items_canfy_without_supplier_check`: item `CANFY` sem `supplier_subaccount_id`.

Nenhuma coluna nova. O frete Canfy é a linha `shipments(type = 'CANFY',
quote_source = 'MANUAL')`. `charge_items.supplier_subaccount_id` já era anulável.

## 8. Implantação, ativação e reversão

> Nada disso deve ser executado sem autorização expressa.

### Antes do deploy

1. Confirmar que existe backup (o `scripts/deploy-pm2.sh` executa `pg_dump`).
2. Confirmar que o PostgreSQL é versão 12 ou superior (`SELECT version();`).
3. Avaliar o volume das tabelas. Cada `ADD CONSTRAINT ... CHECK` valida a tabela
   inteira com bloqueio exclusivo:
   `SELECT count(*) FROM charge_items; SELECT count(*) FROM subaccounts; SELECT count(*) FROM products;`

### Deploy

Fazer um único deploy (backend, painel e checkout), **com a chave ausente**. Nesse estado:

- a criação Canfy fica bloqueada;
- a opção não aparece no painel;
- o restante do sistema se comporta como antes.

O checkout público precisa estar na versão nova **antes** da ativação. A versão
anterior rejeita `CANFY` e mostraria a tela de erro.

### Verificação pós-deploy (com a chave ainda desligada)

- [ ] `GET /api/health/ready` OK e `npx prisma migrate status` sem pendências.
- [ ] Cobrança **Nacional** criada pelo painel com valores esperados (total, repasse, conta principal).
- [ ] Cobrança **Internacional** com frete vazio usa o padrão de 150,00.
- [ ] Cobrança **Internacional** com frete digitado **0** fica com frete 0. Essa é a correção do bug do painel.
- [ ] Cobrança **mista** Nacional + Internacional confere com a versão anterior.
- [ ] Consulta médica confere.
- [ ] Checkout público abre as cobranças acima.
- [ ] Criação pelo MsgDesk segue funcionando, sem mudança de payload.

### Ativação

Enviar `POST /api/settings` com
`{"key":"canfy_fulfillment_enabled","value":"true","description":"Permite itens avulsos da modalidade Canfy"}`.

Em seguida:

- [ ] Criar **uma** cobrança Canfy de baixo valor e conferir que a cobrança foi
      criada no Asaas com `split: []` (cobrança só Canfy). Também pode ser
      validado antes no sandbox.
- [ ] Conferir no checkout o item e o total, com o frete Canfy incluído.
- [ ] Após o pagamento, conferir o webhook, o status PAID, nenhum `SplitResult` e
      o valor líquido integral na conta principal.
- [ ] Conferir uma cobrança mista (cenário E) no Asaas: os splits devem conter
      somente as wallets de fornecedores e do médico.

### Suspensão

Definir a chave como `false` ou removê-la. Isso bloqueia novas criações na hora,
sem deploy. As cobranças Canfy existentes continuam consultáveis, pagáveis e
reconciliáveis.

### Reversão de código

- **Só** volte para uma versão anterior se
  `SELECT count(*) FROM charge_items WHERE fulfillment_type = 'CANFY'` e
  `SELECT count(*) FROM shipments WHERE type = 'CANFY'` retornarem **0**.
- Havendo linhas Canfy, **corrija para frente**. Foi comprovado em teste que o
  Prisma Client da versão anterior falha com `Value 'CANFY' not found in enum
  'FulfillmentType'` ao ler essas linhas, inclusive em listagens. Escritas
  Nacional e Internacional continuam funcionando.
- As migrations **nunca** devem ser revertidas. O valor do enum não é removido e
  nada é reclassificado. Os CHECKs são compatíveis com o código anterior, que
  nunca grava `CANFY`.
