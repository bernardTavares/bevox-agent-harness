# Payload BullMQ — schema canônico

Conforme ADR-006 + ADR-001 + ADR-003.

```jsonc
{
  // Identificação
  "execution_id": "01HXYZ...",                  // UUIDv7
  "execution_token": "hex64-...",                // assinatura
  "workspace_id": "01HXYZ...",                   // UUIDv7 — ADR-001/003
  "tenant_id": null,                              // alias legado; preferir workspace_id

  // Configuração
  "execution_mode": "manual_assisted | copilot | autonomous_supervised",  // ADR-006 obrigatório

  // Contexto
  "conversation_id": "01HXYZ...",
  "channel_id": "01HXYZ...",
  "customer_id": "01HXYZ...",                    // ADR-005: read-through ao backend

  // Mensagem-gatilho
  "trigger_message": {
    "id": "msg-...",
    "content": "...",
    "received_at": "2026-05-14T15:00:00Z"
  },

  // Modelagem
  "model_overrides": {
    "provider": "openai | gemini",                // ADR-021
    "model_id": "...",
    "max_rounds": 8
  },

  // Idempotência
  "idempotency_key": "evt-msg-receive-{message_id}",  // ADR-023: derivado de evento

  // Bounding de execução (J8/J9) — opcional
  "max_cost_usd": 0.50                            // J9: teto de custo por-execução (USD)
}
```

## Campos opcionais

- `skills: z.array(z.string()).max(50)`: tools permitidas nesta execução. Com
  nomes, toda outra tool registrada é negada; com `"*"`, todas são permitidas;
  vazia ou ausente, não há filtro. `account_denied_tools` nega nos três casos.
  Uma lista com nomes num harness sem nenhuma tool registrada faz a execução
  falhar.
- `max_cost_usd: z.number().positive().max(1000).optional()` (J9 / runtime-gap
  J8-J9): teto de custo por-execução em USD. Quando ausente, cai no default
  `HARNESS_MAX_COST_USD` do env (0 = sem teto). Quando o custo acumulado
  (centavos, via `calculateCostCents` no `onUsage`) cruza o teto, o surface
  loop aborta com `ExecutionAbortError("cost_ceiling")` → `/complete` com
  `strategy:"aborted_cost"`. Opcional → minor change (regra "Ao adicionar
  campo novo"). Best-effort em streaming (usage não somado — gap conhecido).
- `agent_config.agents` e `agent_config.routing` (contrato 1.1.0): perfis de
  agente da organização e o destino de cada intenção, sempre enviados juntos.
  `agents` é um mapa de 1 a 8 perfis (prompt, modelo, motor, ferramentas
  permitidas e regra de consulta à base); `routing` aponta cada intenção, ou
  `default`, para o nome de um perfil ou para `human`. Validados por
  `src/agents/profile/schema.ts`; conjunto inválido torna o despacho
  improcessável. Ausentes, a execução usa o agente registrado e o roteamento
  global. Opcional → minor change. Esquema completo: `AgentProfile` e
  `AgentRouting` em `openapi/agent-harness-v1.yaml`; comportamento em
  `docs/architecture/agentes-e-registro.md`.

## Validação

Harness valida com Zod no entrypoint do worker BullMQ. Campo ausente ou tipo
errado → job vai para `failed` queue com motivo estruturado.

## Erros comuns

- `execution_mode` ausente → vale `manual_assisted`: as mutações voltam como
  `proposals` e nada é executado. Para executar, mande `autonomous_supervised`
- `workspace_id` não-UUID → "ZodError: Invalid uuid" (Wave 7 fecha gap G3)
- `idempotency_key` aleatório → duplicação de execuções em retry

## Callback `/complete`: o que o contrato 1.3.0 acrescenta

O corpo do `/complete` é `CompletePayload` em `openapi/agent-harness-v1.yaml`.
O contrato 1.3.0 acrescenta dois pontos, os dois aditivos: quem consome o 1.2.0
continua válido.

### `knowledge_gaps`

Lista opcional das buscas na base de conhecimento que não acharam nada durante
a execução, com até 5 itens. Cada item tem três campos, todos obrigatórios:

| Campo | Tipo | Observação |
|---|---|---|
| `mode` | `auto` ou `tool` | `auto`: consulta automática de um perfil de agente (`knowledge.mode: auto`); `tool`: chamada da ferramenta `search-faq` |
| `query` | string, 1 a 1000 caracteres | texto buscado |
| `best_score` | número ou `null` | melhor pontuação de semelhança que a busca viu; `null` quando ela não viu nenhuma |

- O campo fica **ausente** quando nenhuma busca ficou sem resultado.
- Ele nunca vem com os desfechos de falha: `strategy` `failed`,
  `aborted_timeout` ou `aborted_cost`.
- **`query` é fala do cliente.** Trate como tal: não grave em log.

O que conta como busca sem resultado:

- a consulta automática de um perfil (`mode: "auto"`) que rodou e não achou
  nada a partir da pontuação mínima. `query` é o texto que ela buscou: as falas
  do cliente ainda sem resposta, cortadas em 1000 caracteres. Vale para os dois
  valores de `on_no_match`: com `handoff`, a lista vem no mesmo `/complete` do
  `handoff_reason: "no_knowledge_match"`;
- uma chamada de `search-faq` (`mode: "tool"`) que voltou com a lista vazia e a
  base no ar. `query` é o texto que o modelo buscou.

Não conta: a consulta que não pôde rodar (`knowledge_unavailable`), a chamada
de `search-faq` que voltou com `degraded: true` ou com erro, e a busca que
achou um item sensível.

A lista segue a ordem em que as buscas rodaram e para em 5: as seguintes não
entram. Uma busca repetida (mesmo `mode` e mesma `query`) entra uma vez só. Ela
vem com a resposta normal e com `strategy: "request-human"`.

`best_score` vem quase sempre `null`: a busca só devolve o que alcançou a
pontuação mínima, então uma busca sem resultado não viu pontuação nenhuma. Vem
um número em um caso só: quando o modelo pediu a `search-faq` uma pontuação
mínima acima da do processo e a busca viu trechos entre as duas. Trate os dois
casos.

```jsonc
{
  "response_text": "Não tenho essa informação aqui. Posso ajudar com outra dúvida?",
  "sentiment": "neutral",
  "strategy": "react",
  "usage": { "prompt_tokens": 0, "completion_tokens": 0 },
  "knowledge_gaps": [
    { "mode": "tool", "query": "Vocês aceitam cartão de crédito?", "best_score": null }
  ]
}
```

### `handoff_reason: "sensitive_topic"`

`handoff_reason` leva o texto que o agente informou na tool `request-human` ou
um dos motivos fixos que o próprio harness escreve. Eram dois
(`no_knowledge_match` e `knowledge_unavailable`); o 1.3.0 acrescenta
`sensitive_topic`: a busca achou um item marcado como sensível (`sensitive: true`
no `index.upsert`, abaixo), e o harness passa a conversa para uma pessoa. O
`/complete` vem com `strategy: "request-human"`, `response_text` vazia e
`handoff_reason: "sensitive_topic"`.

Vale para as duas leituras da base. Nas duas, achar é ter um trecho de item
sensível a partir da pontuação mínima; um trecho sensível abaixo dela não
conta.

- consulta automática de um perfil: a execução termina antes de o agente rodar,
  com qualquer valor de `on_no_match`. A pontuação mínima é a do perfil
  (`knowledge.min_score`) ou, sem ela, a do processo;
- ferramenta `search-faq`: a pontuação mínima é a do processo
  (`RAG_MIN_SCORE`), qualquer que seja o `minScore` que o modelo passou. A
  chamada não devolve conteúdo nenhum (`results: []` e `sensitive: true`, nem
  os trechos que não são sensíveis). Daí em diante nada mais roda na execução:
  o modelo não é chamado de novo e nenhuma ferramenta executa, nem
  `send-message` nem mutação de agenda. O que rodou antes fica como está, e o
  que o agente tiver respondido ou proposto é descartado.

Um trecho de item sensível nunca é devolvido pela `search-faq`: abaixo da
pontuação mínima do processo ele fica de fora sem aviso e a busca segue como
uma busca comum.

Nos dois casos o `/complete` não leva `proposals`, e pode levar as
`knowledge_gaps` das buscas que não acharam nada.

Quem trata `handoff_reason` como texto livre não precisa mudar nada. Quem
distingue os motivos fixos ganha um valor novo.

## Filas de conhecimento (contrato 1.3.0)

O conteúdo de FAQ é do backend; o harness guarda só uma cópia de busca dos
itens publicados. O contrato 1.3.0 define duas filas BullMQ, no **mesmo Redis
da fila de execução**, para manter essa cópia em dia. Não são rotas HTTP.

Contrato: seção "Filas de conhecimento" de `info.description` e os schemas
`KnowledgeRequest`, `KnowledgeIndexUpsertPayload`, `KnowledgeIndexDeletePayload`,
`KnowledgeIndexReconcilePayload` e `KnowledgeResult` em
`openapi/agent-harness-v1.yaml`.

| Fila (nome padrão) | Produz | Consome | Dado do job |
|---|---|---|---|
| `bevox.knowledge.requests` | backend | harness | `KnowledgeRequest`; o nome do job é o `kind` |
| `bevox.knowledge.results` | harness | backend | `KnowledgeResult`: um para cada pedido terminado, `done` ou `failed`; o nome do job também é o `kind` |

Os dois nomes são os padrões; cada lado pode trocá-los por variável de ambiente.
Nas duas filas quem decide é o dado do job (`data.kind`); o nome do job é só
informativo.

### Pedido (`KnowledgeRequest`)

```jsonc
{
  "request_id": "5d1c9e2a-3b4f-4a6d-8c7e-9f0a1b2c3d4e",       // UUID; volta igual no resultado
  "organization_id": "9b2e7c3a-4d5e-6f70-8192-a3b4c5d6e7f8",  // UUID
  "kind": "index.upsert",                                      // igual ao nome do job
  "payload": {
    "item_id": "2f6a8c1e-7b3d-4e5f-9a0b-1c2d3e4f5a6b",        // UUID
    "version_id": "7e4b2d9c-1a3f-4c6e-8b5d-0f9e8d7c6b5a",     // UUID
    "revision": 3,                                              // inteiro, 1 ou mais
    "question": "Qual é o horário de atendimento?",             // 1 a 500
    "answer": "Atendemos de segunda a sexta, das 9h às 18h.",  // 1 a 4000
    "keywords": ["horário", "atendimento"],                     // até 20, cada uma de 1 a 60
    "category": "Atendimento",                                  // 1 a 80, ou null
    "sensitive": false
  }
}
```

| `kind` | `payload` | Efeito na cópia de busca |
|---|---|---|
| `index.upsert` | os oito campos acima, todos obrigatórios | cria ou atualiza o documento do item |
| `index.delete` | `{ "item_id", "revision" }` | apaga o documento do item e guarda a revisão dele |
| `index.reconcile` | `{ "keep": [...] }`, até 2000 UUIDs | apaga todo documento `faq` da organização cujo item não está em `keep` (`keep` vazio apaga todos) e esquece a `revision` guardada dos que ficam |

- Cada item vira um documento, e só um: fonte `faq`, id externo igual ao
  `item_id`.
- Um pedido leva só o conteúdo publicado do item. Os objetos são fechados: uma
  chave a mais, ou o `payload` de outro `kind`, torna o pedido inválido.
- O harness é idempotente: repetir um pedido não faz mal.
- Opções recomendadas do job: `attempts: 3`,
  `backoff: { type: "exponential", delay: 5000 }`,
  `removeOnComplete: { age: 3600 }` (1 hora) e `removeOnFail: { age: 86400 }`
  (24 horas). Para um `index.reconcile`, `attempts: 1`: um reconcile repetido
  poderia rodar depois de pedidos mais novos.

### Ordem dos pedidos (`revision`)

Pedidos sobre o mesmo item podem ser executados fora de ordem: há mais de um
worker, e a nova tentativa de um pedido antigo pode rodar depois de um pedido
mais novo. Por isso `index.upsert` e `index.delete` levam a `revision` do item:
um inteiro, a partir de 1, que o backend aumenta a cada escrita no item, lido
quando o pedido é criado.

- O harness nunca volta atrás: um pedido com `revision` menor que a que a cópia
  de busca já guarda para o item não muda nada. O resultado dele é `done` com
  `applied: false`.
- Uma `revision` igual é aplicada: reenviar o mesmo estado não faz mal.
- `index.delete` guarda a `revision` do item apagado, para recusar um
  `index.upsert` mais antigo que chegue depois. Um `index.upsert` com `revision`
  igual ou maior traz o item de volta.
- `index.reconcile` esquece a `revision` guardada dos itens de `keep`. Os
  `index.upsert` enviados depois de um reconcile sempre são aplicados, com
  qualquer `revision`: é o que faz de uma ressincronização completa a palavra
  final (por exemplo, depois que o backend restaurou um backup). Como os
  pedidos podem ser executados fora de ordem, isso vale para os `index.upsert`
  enviados depois do resultado `done` do reconcile.

### Resultado (`KnowledgeResult`)

Leva `request_id`, `organization_id` e `kind` do pedido, mais `status`:

- `done` vem com `result` e nunca com `error`. Os campos de `result` são os do
  `kind` (tabela abaixo). `applied: false` quer dizer que a cópia de busca já
  guarda uma `revision` mais nova do item e que nada mudou: ainda é `done`.
- `failed` vem com `error` e nunca com `result`. `error` é
  `{ code, message }`: `code` é `invalid_payload`, `embedding_failed`,
  `store_failed` ou `internal`; `message` é uma frase fixa de até 200
  caracteres. Nenhum dos dois leva o conteúdo do item.

| `kind` | Campos de `result` |
|---|---|
| `index.upsert` | `item_id` (UUID), `version_id` (UUID), `chunks` (inteiro, 0 ou mais: os trechos que o documento do item tem depois do pedido), `reembedded` (booleano: os vetores foram calculados de novo), `applied` (booleano) |
| `index.delete` | `item_id` (UUID), `deleted` (booleano: havia conteúdo indexado e ele saiu), `applied` (booleano) |
| `index.reconcile` | `deleted` (inteiro, 0 ou mais: quantos documentos foram apagados) |

`result` é um objeto aberto: uma versão futura pode acrescentar um campo.

O harness publica `failed` quando a última tentativa falha. Para um pedido fora
do formato ele publica `failed` na hora, sem nova tentativa. Um pedido de que
não dá para ler `request_id`, `organization_id` e `kind` não tem resultado.

## Tarefas que chamam um modelo (contrato 1.4.0)

As mesmas duas filas levam três pedidos que não mexem na cópia de busca: eles
a leem e chamam um modelo de linguagem. O envelope é o mesmo (`request_id`,
`organization_id`, `kind`, `payload`), o nome do job é o `kind`, e a resposta
chega na fila de resultados. O contrato 1.4.0 é aditivo: quem consome o 1.3.0
continua válido.

Contrato: seção "Tarefas que chamam um modelo" de `info.description` e os
schemas `KnowledgeAiSuggestAnswerPayload`, `KnowledgeAiValidatePayload`,
`KnowledgeAiTriagePayload`, `KnowledgeAiSuggestAnswerResult`,
`KnowledgeAiValidateResult`, `KnowledgeAiTriageResult` e `KnowledgeUsage` em
`openapi/agent-harness-v1.yaml`.

| `kind` | `payload` (todos os campos obrigatórios; `null` onde pode faltar) | `result` quando `done` |
|---|---|---|
| `ai.suggest_answer` | `question` (1 a 500), `category` (1 a 80, ou null), `locale` (etiqueta de idioma, 2 a 35), `instructions` (0 a 8000: o que a organização escreveu para o próprio agente), `services` (até 50: `name`, `duration_minutes`, `price_amount` ou null, `currency` de 3 letras) | `suggestion` (1 a 4000), `missing` (até 5 frases: o que faltou), `used_item_ids` (até 5), `compared` |
| `ai.validate` | `item_id`, `version_id`, `question`, `answer` (ou null), `category` (ou null), `keywords`, `sensitive`, `locale` | `verdict` (`consistent` ou `findings`), `compared` (0 a 20), `findings` (até 20: `type` entre `contradiction`, `overlap` e `ambiguity`, `item_id`, `explanation` de 1 a 500) |
| `ai.triage` | `text` (1 a 1000: a busca que não achou nada), `locale`, `candidates` (até 200: `item_id`, `question`) | `{ outcome: "match", item_id }`, ou `{ outcome: "new", question, category }`, ou `{ outcome: "discard", reason }` com `reason` entre `not_a_question`, `personal_data` e `unclear` |

O que quem produz o pedido precisa saber:

- **O resultado leva conteúdo.** Os resultados dos pedidos `index.*` continuam
  sem conteúdo nenhum; os de `ai.*` levam o que a tarefa produziu.
- **`usage` no resultado**, quando o modelo respondeu, em `done` e em `failed`:
  `input_tokens`, `output_tokens`, `cost_usd_micros` (milionésimos de dólar; `null`
  para um modelo fora da tabela de preços) e `model`. Não vem num `ai.validate`
  sem nada para comparar (`compared: 0`: nenhum modelo é chamado) nem numa falha
  anterior à primeira resposta.
- **Códigos de erro novos:** `llm_failed` (o modelo não pôde ser chamado, ou
  falhou; inclui o processo sem modelo configurado para essas tarefas) e
  `llm_invalid_output` (o modelo respondeu fora do formato duas vezes no mesmo
  pedido).
- **Quando a resposta chega:** `invalid_payload`, `llm_invalid_output` e o
  `llm_failed` de um processo sem modelo saem na hora, qualquer que seja o
  `attempts` do job. Os outros só saem na última tentativa.
- **Opções do job:** para os pedidos que uma pessoa espera na tela
  (`ai.suggest_answer`, `ai.validate`), 1 ou 2 tentativas com espera curta. Para
  `ai.triage`, 3 tentativas, e a retenção do job definida por quem produz:
  apagado ao terminar e guardado no máximo 1 hora na falha, porque `text` é fala
  de cliente.
- **Prazo é de quem produz.** Uma tentativa costuma levar de poucos segundos a
  uns 15; no pior caso, com o provedor lento, alguns minutos. Um resultado pode
  chegar depois de o prazo de quem pediu ter vencido e deve ser ignorado.
- **Um harness 1.3.0 não responde** aos pedidos novos: só o prazo de quem pediu
  encerra o pedido.
- **O que a triagem garante:** um `match` só nomeia uma candidata do pedido; uma
  pergunta `new` que ainda traga um e-mail ou uma sequência de 7 dígitos ou mais
  volta como `discard` com `personal_data`.
- **Nada disso é instrução para o modelo:** `instructions`, perguntas, respostas
  e o texto da busca entram na chamada como dado delimitado.

## Perguntas de teste e rodadas de avaliação (contrato 1.5.0)

Dois pedidos longos, de minutos, que medem o quanto a base responde. O
envelope e a fila de resultados são os mesmos; o que muda é a fila de ida.
O contrato 1.5.0 é aditivo.

Contrato: seção "Perguntas de teste e rodadas de avaliação" de
`info.description` e os schemas `KnowledgeAiGenerateQuestionsPayload`,
`KnowledgeAiEvaluatePayload`, `KnowledgeAiEvaluateQuestion`,
`KnowledgeAiGenerateQuestionsResult` e `KnowledgeAiEvaluateResult` em
`openapi/agent-harness-v1.yaml`.

| `kind`                  | `payload`                                                                                                                                                                                                                                                                                                                                                          | `result` quando `done`                                                                                                                             |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ai.generate_questions` | `locale`; `items` (até 100: `item_id`, `question`, `answer` de 1 a 1500, `sensitive`, `want` de 1 a 8, `existing` com até 10 perguntas que já existem); `off_base` (`want` de 0 a 30, `existing` com até 60)                                                                                                                                                       | `questions` (até 300: `text`, `item_id` ou null para a pergunta que a base não responde) e `dropped` (quantas o modelo escreveu e ficaram de fora) |
| `ai.evaluate`           | `mode` (`full` ou `review`); `locale`; `agent_config` (o mesmo objeto do despacho de uma execução); `questions` (1 a 200: `question_id`, `text`, `expect` entre `answer` e `handoff`, `reference` de 1 a 4000 ou null, `item_id` ou null); só com `review`, `changes` (1 a 50: `item_id`, `version_id`, `question`, `answer`, `keywords`, `category`, `sensitive`) | `profile` (ou null), `answer_model`, `judge_model` (ou null) e `results`, uma entrada por pergunta, na ordem do pedido                             |

Regras do pedido que o YAML diz só em palavras e o harness confere:

- a soma de todo `want` de uma geração é no máximo 300, e um pedido que não
  pede nada é recusado;
- nenhum `question_id` repetido e nenhum `item_id` repetido em `changes`;
- `reference` vem exatamente quando `expect` é `answer`;
- `changes` vem sempre e só com `mode: "review"`;
- `agent_config` passa pelas regras do despacho: um conjunto de perfis
  inválido é `invalid_payload` na hora.

O que quem produz o pedido precisa saber:

- **A fila.** Os dois tipos vão para a fila longa (`bevox.knowledge.batch`,
  `KNOWLEDGE_BATCH_QUEUE_NAME`), que tem worker próprio. Posto na fila de
  pedidos, um deles é atendido do mesmo jeito, mas ocupa uma vaga dos pedidos
  curtos.
- **Uma tentativa.** Cada tentativa do job repete e paga a tarefa inteira:
  `attempts: 1`. O `usage` publicado é o da tentativa que respondeu.
- **Prazo é de quem produz.** Uma geração leva de segundos a poucos minutos;
  uma rodada com 200 perguntas, alguns minutos. Um harness 1.4.0 não consome a
  fila longa: só o prazo de quem pediu encerra o pedido.
- **O que a geração garante:** toda pergunta devolvida é de um item do pedido
  ou de nenhum, não repete a pergunta do próprio item nem as `existing`, e não
  passa do `want` de cada parte. Uma pergunta "de fora" que a busca na cópia
  acha é descartada.
- **Como a rodada responde:** a busca do agente (corte mínimo, regra do item
  sensível, orçamento de tokens) e, se achou trecho e se espera resposta, uma
  chamada com o texto do perfil e os trechos, sem ferramentas e sem memória; em
  seguida o juiz (`EVALS_JUDGE_MODEL`). O perfil é o da rota `default`; se ela
  leva a uma pessoa, o primeiro perfil com bloco `knowledge`; sem perfis, o
  texto da organização e os números da plataforma.
- **Cada entrada de `results`:** `evaluated` (false só em `review`, quando nada
  mudou para a pergunta; aí o resto é nulo), `outcome` (`answered` ou
  `handoff`), `handoff_cause` (`no_match` ou `sensitive`), `passed`, `judged`,
  `reason` (a frase do juiz, até 300), `answer` (até 2000), `retrieved_item_ids`
  (até 20), `reference_retrieved` e `best_score` (a melhor pontuação que a busca
  viu, qualquer que seja o corte).
- **Quando não há chamada a modelo:** a busca não achou nada ou achou item
  sensível (`handoff`), e quando se esperava `handoff` e a busca achou (não
  passa, e a resposta nem é gerada).
- **`review` não escreve nada:** as alterações são postas por cima do publicado
  em memória. A cópia de busca fica como estava.
- **Falhou, falhou inteira:** uma chamada que falha ou uma busca que não pôde
  ser feita encerra a rodada com o código, sem resultado parcial.
- **`usage`:** soma as respostas e os julgamentos; `usage.model` é o modelo que
  responde. `cost_usd_micros` é `null` se um dos dois modelos não está na tabela
  de preços.
- **Modelos com prefixo:** `EVALS_JUDGE_MODEL` e os modelos de perfil devem levar
  o prefixo do provedor (`openai/...`). Sem ele, quem responde é o modelo padrão
  do processo, e o resultado mostra o id como foi configurado.

## Auditor da base de conhecimento (contrato 1.6.0)

Dois pedidos que procuram problemas **entre** os itens da FAQ de uma
organização: itens que se contradizem, que se sobrepõem ou que ficam ambíguos
juntos. Chamam um modelo e não mexem na cópia de busca. O envelope e a fila
de resultados são os mesmos. O contrato 1.6.0 é aditivo.

Contrato: seção "Auditor da base de conhecimento" de `info.description` e os
schemas `KnowledgeAiAuditPayload`, `KnowledgeAiAuditChatPayload`,
`KnowledgeAiAuditFinding`, `KnowledgeAiAuditResult` e
`KnowledgeAiAuditChatResult` em `openapi/agent-harness-v1.yaml`.

| `kind`          | Fila    | `payload`                                                                                                                                                                                                                    | `result` quando `done`                                                                        |
| --------------- | ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| `ai.audit`      | longa   | `locale`; `published` (0 a 2000: `item_id` e `version_id`, sem texto); `in_review` (0 a 200 itens nunca publicados, com o texto: `item_id`, `version_id`, `question`, `answer` ou null, `keywords`, `category`, `sensitive`) | `audited`, `skipped`, `groups`, `groups_left_out`, `findings` (0 a 200) e `findings_left_out` |
| `ai.audit_chat` | pedidos | `locale`; `message` (1 a 1000); `history` (0 a 20 mensagens anteriores, a mais antiga primeiro: `role` entre `user` e `assistant`, `text` de 1 a 2000); `item_ids` (0 a 10 itens de que a pessoa fala)                       | `answer` (1 a 2000), `cited_item_ids` (0 a 20) e `proposal` (um achado, ou null)              |

Um achado (`findings[]` e `proposal`) é o mesmo objeto: `type`
(`contradiction`, `overlap`, `ambiguity`), `severity` (`high`, `medium`,
`low`), `items` (2 a 6, cada um com `item_id` e `version_id`, a versão que foi
lida), `explanation` (até 500) e `fix`: null, ou `rewrite` (`item_id`,
`question`, `answer`), ou `merge` (`keep_item_id`, `archive_item_ids` de 1 a 5,
`question`, `answer`).

Regras do pedido que o YAML diz só em palavras e o harness confere:

- nenhum `item_id` repetido numa lista, nem nas duas listas de `ai.audit`;
- `published` e `in_review` somam pelo menos 2 itens;
- dois ids que só diferem em maiúsculas e minúsculas são o mesmo id.

O que quem produz o pedido precisa saber:

- **O texto dos publicados não viaja.** O relatório lê cada publicado da cópia
  de busca, na versão que o pedido diz. O que a cópia não tem nessa versão
  (ainda não chegou, ou já é outra) fica fora e é contado em `skipped`. Mandar
  o relatório logo depois de publicar em lote dá um `skipped` alto.
- **`in_review` é só para item que nunca foi publicado.** A cópia não o tem,
  por isso ele leva o texto. A alteração pendente de um item publicado não
  entra: o que é auditado é o publicado.
- **Só os parecidos são comparados.** Cada item ganha até 5 vizinhos acima de
  um piso de semelhança (`KNOWLEDGE_AUDIT_MIN_SIMILARITY`), e cada grupo de
  parecidos é uma chamada ao modelo. `groups_left_out` diz quantos grupos
  passaram do teto de um relatório (`KNOWLEDGE_AUDIT_MAX_GROUPS`) e
  `findings_left_out`, quantos achados passaram de 200. Um relatório com esses
  dois em zero e `skipped` em zero olhou tudo o que havia para olhar.
- **A correção é uma proposta.** O harness não escreve nada. `fix` vem null
  quando o modelo não propôs, e também quando propôs o que não se pode
  aplicar: reescrever um item em revisão, mesclar ficando com um item em
  revisão, mesclar item sensível com não sensível, citar item que não é do
  achado, texto vazio ou acima do limite de um item. Uma mescla pode arquivar
  um item em revisão.
- **A versão de cada item do achado é a que foi lida.** Quem consome confere
  se ela ainda vale antes de mostrar ou aplicar o achado.
- **Fila e tentativas.** `ai.audit` vai para a fila longa, com uma tentativa:
  repetir paga todas as chamadas de novo. `ai.audit_chat` é curto e vai para a
  fila de pedidos.
- **Prazo é de quem produz.** Um relatório leva de segundos a vários minutos
  (até 200 chamadas, 4 por vez); uma mensagem, segundos. Um harness 1.5.0 não
  conhece os dois tipos e não responde nada: só o prazo de quem pediu encerra
  o pedido.
- **Falhou, falhou inteiro:** no relatório, uma chamada que falha encerra tudo
  com o código, sem achado parcial.
- **A conversa só enxerga o publicado.** O modelo vê os itens indicados que a
  cópia tem e os publicados mais parecidos com a mensagem, até 20. O histórico
  é o que o pedido manda: o harness não guarda conversa.
- **A proposta nunca derruba a resposta.** Proposta fora do formato, que cita
  item que o modelo não viu, ou item cuja versão a cópia não sabe, volta como
  `proposal: null`, com a resposta.
- **`cited_item_ids`** só traz itens que o modelo viu.
- **Nada disso é instrução para o modelo:** os itens, as mensagens anteriores e
  a mensagem nova entram na chamada como dado delimitado.
