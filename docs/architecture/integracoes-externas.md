# Integrações Externas do Agent Harness

O Agent Harness depende de cinco sistemas externos: fila de jobs (BullMQ/Redis), provedores de LLM (OpenAI e Gemini), serviço de calendário (HTTP REST), plataforma Bevox (callbacks HTTP) e o próprio Redis como session store. Este documento descreve cada integração, seus contratos e o papel que desempenham no ciclo de vida de uma execução.

Veja também: [bootstrap e ciclo de vida](./bootstrap-e-ciclo-de-vida.md) | [fluxo de execução](./fluxo-de-execucao.md)

---

## Diagrama de integrações

```
                          ┌─────────────────────────────────────┐
                          │          Agent Harness               │
                          │                                      │
      BullMQ/Redis ───────►  bullmq-consumer                    │
      (fila de jobs)      │       │                             │
                          │       ▼                             │
                          │  execution-handler                   │
                          │       │                             │
              ┌───────────┼───────┼─────────────┐              │
              │           │       │             │               │
              ▼           │       ▼             ▼               │
        LLM Gateway       │  Calendar        Bevox             │
      (OpenAI/Gemini) ◄───┘   Client        Callbacks          │
                          │       │             │               │
                          │       └──────┬──────┘               │
                          │              ▼                      │
                          │       Session Store                 │
                          │        (Redis)                      │
                          └─────────────────────────────────────┘
```

---

## BullMQ Consumer

**Arquivo:** `src/integration/bullmq-consumer.ts`

### Visão geral

O BullMQ Consumer é o ponto de entrada de execuções no harness. Ele instancia um `Worker` do BullMQ conectado ao Redis e fica aguardando jobs na fila configurada. Cada job recebido é encaminhado para `handleExecution`, que conduz o ciclo completo de uma execução de agente.

### Configuração da fila

O nome da fila é lido de `config.harness.queueName` (variável de ambiente `HARNESS_QUEUE_NAME`). A conexão Redis utiliza `config.redis.url`. Não há concorrência configurada explicitamente — o BullMQ usa o padrão (1 job por vez por worker).

### Ciclo de vida do worker

| Função | Responsabilidade |
|---|---|
| `startConsumer(ctx)` | Cria o `Worker`, registra listener de erro e salva referência em `activeWorker` |
| `stopConsumer()` | Chama `activeWorker.close()` e limpa a referência |
| `getActiveWorker()` | Retorna o worker ativo ou `null` |

O `startConsumer` recebe um `ExecutionContext` que contém todas as dependências compartilhadas (session store, LLM gateway, calendar client, etc.) e o repassa a `handleExecution` a cada job.

### Processamento de jobs e retry

O callback do worker chama `handleExecution(payload, ctx)`. Em caso de erro, a exceção é relançada (`throw err`), o que permite que o BullMQ aplique a política de retry configurada na publicação do job (backoff, tentativas máximas, etc.) — o harness em si não define essa política, ela fica a cargo do publicador.

### Payload schema

O payload do job chega como `job.data` (tipado como `unknown`). A validação e o parsing são responsabilidade de `handleExecution` e do runtime de execução.

---

## LLM Gateway

**Arquivo:** `src/integration/llm-gateway.ts`

### Visão geral

O LLM Gateway abstrai a comunicação com provedores de modelos de linguagem atrás de uma interface uniforme (`LLMGateway`). O harness suporta dois provedores nativamente — OpenAI e Gemini — e pode ser estendido para outros.

### Interface pública

```typescript
interface LLMGateway {
  complete(options: LLMRequestOptions): Promise<LLMResponse>
}
```

`LLMRequestOptions` aceita:

| Campo | Tipo | Descrição |
|---|---|---|
| `messages` | `LLMMessage[]` | Histórico de mensagens (`system`, `user`, `assistant`, `tool`) |
| `tools` | `LLMTool[]` | Ferramentas disponíveis (JSON Schema) |
| `responseSchema` | `Record<string, unknown>` | Saída estruturada (incompatível com `tools`) |
| `maxTokens` | `number` | Máximo de tokens gerados (padrão: 2048) |
| `temperature` | `number` | Temperatura de amostragem (padrão: 0) |

`LLMResponse` retorna:

| Campo | Tipo | Descrição |
|---|---|---|
| `content` | `string \| null` | Texto gerado |
| `tool_calls` | `LLMToolCall[]` | Chamadas de ferramenta solicitadas pelo modelo |
| `usage` | `{ input_tokens, output_tokens, total_tokens }` | Contagem de tokens |
| `model` | `string` | Identificador do modelo usado |
| `provider` | `string` | Nome do provider (`openai` ou `gemini`) |
| `latency_ms` | `number` | Latência medida pelo harness |

### Roteamento por provider e modelo

A factory `createLLMGateway(agentConfig)` resolve o provider e o modelo a partir de `agentConfig.default_model`. O formato esperado é `provider/model` (ex.: `openai/gpt-4o`, `gemini/gemini-1.5-pro`). Quando ausente, usa as variáveis de ambiente `DEFAULT_LLM_PROVIDER` e `DEFAULT_LLM_MODEL`.

```
agentConfig.default_model  ──►  resolveProvider()  ──►  "openai" → OpenAIAdapter
                                                    └──►  "gemini" → GeminiAdapter
                                                    └──►  desconhecido → OpenAIAdapter (fallback + warn)
```

### LlmClientBridge (adapters internos)

Cada adapter implementa `LLMGateway.complete()` com a lógica específica do provider:

- **OpenAIAdapter**: chama `POST https://api.openai.com/v1/chat/completions`. Suporta `tools` (com `tool_choice: auto`) e `responseSchema` (via `response_format: json_schema`). Requer `OPENAI_API_KEY`.
- **GeminiAdapter**: chama `POST https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent`. Mensagens `system` são convertidas em turnos `user`/`model` com prefixo `[SYSTEM]`. Suporta `tools` via `functionDeclarations` e `responseSchema` via `responseMimeType: application/json`. Requer `GEMINI_API_KEY`.

### Usage tracking

Ambos os adapters retornam `usage` com contagens de tokens normalizadas (`input_tokens`, `output_tokens`, `total_tokens`) independente das diferenças de nomenclatura entre as APIs (`prompt_tokens`/`completion_tokens` no OpenAI vs. `promptTokenCount`/`candidatesTokenCount` no Gemini). A latência em milissegundos é medida internamente com `Date.now()`.

---

## Calendar Client

**Arquivo:** `src/integration/calendar-client.ts`

### Visão geral

O Calendar Client é um HTTP client thin que encapsula chamadas REST ao serviço de calendário da Bevox. Todos os métodos são funções assíncronas exportadas diretamente (não há classe).

### Base URL e timeouts

A base URL é lida de `config.calendar.baseUrl` (variável `CALENDAR_BASE_URL`). Todas as requisições usam `AbortSignal.timeout(10000)` — timeout de **10 segundos**. Erros HTTP são convertidos em `Error` com status code e corpo da resposta.

### Métodos disponíveis

| Função | Método HTTP | Endpoint | Descrição |
|---|---|---|---|
| `checkHealth()` | GET | `/health` | Verifica se o serviço está acessível |
| `getAvailability(calendarId, date, serviceId?)` | GET | `/api/v1/calendars/{id}/availability?date=&serviceId=` | Retorna horários disponíveis |
| `createAppointment(calendarId, body, token?)` | POST | `/api/v1/calendars/{id}/appointments` | Cria um agendamento |
| `cancelAppointment(appointmentId, reason, token?)` | POST | `/api/v1/appointments/{id}/cancel` | Cancela um agendamento |
| `listAppointments(calendarId, dateFrom?, dateTo?, token?)` | GET | `/api/v1/calendars/{id}/appointments?dateFrom=&dateTo=` | Lista agendamentos de um calendário |
| `rescheduleAppointment(appointmentId, newDate, newStartTime, token?)` | PATCH | `/api/v1/appointments/{id}` | Reagenda um compromisso |
| `addToWaitlist(calendarId, body, token?)` | POST | `/api/v1/calendars/{id}/waitlist` | Adiciona à lista de espera |

### Autenticação

Os métodos que aceitam `token` opcional enviam o header `Authorization: Bearer {token}`. O token é o token de sessão do usuário final, não um token de serviço. O `checkHealth` e o `getAvailability` não requerem autenticação.

---

## Bevox Callbacks

**Arquivo:** `src/integration/bevox-callback.ts`

### Visão geral

O módulo de callbacks é responsável por notificar a plataforma Bevox sobre o progresso e resultado de cada execução. Utiliza um helper interno `post()` que adiciona automaticamente o header de autenticação `X-Execution-Token` e aplica timeout de 10 segundos em todas as chamadas.

### Autenticação

Todas as chamadas enviam o header `X-Execution-Token: {token}`, onde `token` é o token de execução recebido no payload do job. A base URL é configurada por `config.bevox.callbackBaseUrl`.

### Os 4 endpoints

#### 1. Atualização de status — `updateStatus`

```
POST /api/v1/executions/{executionId}/status
Body: { status: "running" | "dead_letter", attempt?: number, action?, failedReason?, attemptsMade? }
```

O harness envia dois status:

- `running`, no **início** de cada tentativa (depois da deduplicação), com `attempt` (contrato 1.2.0, inteiro ≥ 1): o número da tentativa que começa, `attemptsMade + 1` do job BullMQ (1 quando o consumer não informa). Um workflow que suspende envia `running` de novo, com a mesma tentativa.
- `dead_letter`, uma única vez, pelo listener `failed` do consumer: na última tentativa de uma falha transitória, ou num payload improcessável cujo id e token puderam ser recuperados. Leva `action: "retry_exhausted"`, `failedReason` e `attemptsMade`; a chave idempotente vai no header `Idempotency-Key`. Abort de tempo ou de custo nunca vira `dead_letter`.

O fim da execução, sucesso ou falha, não passa por `/status`: vai em `/complete`.

#### 2. Envio de traces — `sendTraces`

```
POST /api/v1/executions/{executionId}/traces
Body: { traces: [TraceEntry] }   (1 a 100 entradas)
```

Os passos de cada tentativa são registrados por um gravador por execução (`src/observability/trace-recorder.ts`), criado depois da deduplicação (payload inválido ou entrega duplicada não envia nada). Ele numera os passos e os envia **em lotes, em segundo plano** (20 passos, 2 s ou o fim da tentativa; uma nova tentativa de envio e depois descarte), com timeout de 5 s por chamada. Registrar nunca espera nem lança erro: uma falha do gravador ou do backend não muda a execução. O último lote sai **depois** do `/complete`; o backend aceita `/traces` até 10 minutos após o fim.

Passos registrados pelo handler (`src/runtime/execution-trace-steps.ts`):

| `type` | Quando | `name` | `content` |
|---|---|---|---|
| `llm` | cada chamada ao modelo (fora do streaming) | papel da chamada | papel e modelo; mais `model`, `usage`, `cost_usd_micros` (custo em milionésimos de dólar), `duration_ms` |
| `classification` | depois do MessageAnalyzer | `analyzer` | intenção, sentimento e urgência (vocabulários fechados) |
| `retrieval` | depois da consulta de conhecimento de um perfil | `knowledge` | status e número de trechos; `output` só com ids e score de cada fonte |
| `tool_call` | cada chamada de ferramenta, inclusive "tool not found", "permission denied" e a recusa depois de um item sensível | nome da ferramenta | `ok`, `failed`, `tool not found`, `permission denied` ou `sensitive handoff`; `input` = parâmetros, `output` = resultado ou erro |
| `observation` | cada passo do motor de raciocínio | estratégia do motor | índice do passo, sucesso ou falha, ferramenta chamada, sinal de parada |
| `outcome` | junto de cada `/complete` e no tratamento de erro | estratégia enviada no `/complete` | a estratégia; em falha, a classe do erro ou o motivo do abort (nunca a mensagem) |

Regras de conteúdo:

- A mensagem do cliente, o prompt e a resposta ao cliente **nunca** entram em `content`, `input` ou `output`. Por isso `llm` não leva entrada nem saída, e `observation` não usa o resumo do motor, a saída da ferramenta nem o raciocínio.
- Ferramentas da categoria `messaging` (`send-message`, `request-human`), e um nome que nenhuma ferramenta tem, levam cada texto de parâmetros e resultado trocado por `[text: N chars]`. Números e booleanos ficam.
- As demais ferramentas passam como vieram: o gravador mascara campos sensíveis pelo nome e corta o tamanho.
- `TRACE_CONTENT=none` (padrão `summary`) tira `input` e `output` de todos os passos; o `content` vira o nome do tipo.

Um `TraceEntry` contém (contrato 1.2.0; os quatro primeiros são obrigatórios, os demais opcionais):

| Campo | Tipo | Valores possíveis |
|---|---|---|
| `step` | `number` | Ordem do passo dentro da tentativa (inteiro ≥ 0) |
| `type` | `string` | `"thought"`, `"action"`, `"observation"`, `"classification"`, `"retrieval"`, `"llm"`, `"tool_call"`, `"outcome"` |
| `content` | `string` | Resumo do passo, até 2.000 caracteres |
| `timestamp` | `string` | ISO 8601 |
| `name` | `string` | Nome do passo, da ferramenta ou papel da chamada ao modelo, até 120 caracteres |
| `attempt` | `number` | Tentativa do passo (inteiro ≥ 1); ausente vale 1 |
| `duration_ms` | `number` | Inteiro ≥ 0 |
| `model` | `string` | Modelo chamado, até 120 caracteres |
| `usage` | `{ prompt_tokens?, completion_tokens? }` | Inteiros ≥ 0 |
| `cost_usd_micros` | `number` | Custo estimado em milionésimos de dólar (1 centavo = 10.000), inteiro ≥ 0 |
| `input`, `output` | qualquer JSON | Resumos mascarados e cortados |
| `is_error` | `boolean` | Passo terminou em erro |

#### 3. Streaming de resposta — `sendStream`

```
POST /api/v1/executions/{executionId}/stream
Body: { chunk: string, index: number }
```

Chamado durante a geração da resposta final para enviar chunks incrementais ao frontend. O `index` é um contador sequencial iniciado em zero.

#### 4. Conclusão da execução — `sendComplete`

```
POST /api/v1/executions/{executionId}/complete
Body: CompletePayload
```

Chamado **uma única vez** ao final da execução bem-sucedida. O `CompletePayload` contém:

| Campo | Tipo | Obrigatório |
|---|---|---|
| `response` | `string` | Sim — resposta final ao usuário |
| `sentiment` | `string` | Não |
| `strategy` | `string` | Não |
| `usage` | `{ prompt_tokens, completion_tokens }` | Não |
| `handoff_reason` | `string` | Não — só com `strategy: "request-human"` |
| `knowledge_gaps` | `{ mode, query, best_score }[]` | Não — contrato 1.3.0 |

`knowledge_gaps` leva as buscas na base que não acharam nada durante a execução (até 5; `mode` é `auto` para a consulta automática do perfil e `tool` para a `search-faq`). O campo só existe quando houve alguma, e nunca vai com os desfechos de falha. O texto de `query` é fala do cliente: sai só neste callback.

`handoff_reason: "sensitive_topic"` (1.3.0) é escrito pelo próprio harness quando uma busca acha um item de FAQ marcado como sensível: a resposta vai vazia e a conversa passa para uma pessoa. Ver `docs/architecture/rag.md`, "Sensitive items".

### Filas de conhecimento (contrato 1.3.0; tarefas de modelo no 1.4.0; fila longa no 1.5.0; auditor no 1.6.0)

Além dos callbacks HTTP, o harness consome `bevox.knowledge.requests` e produz `bevox.knowledge.results`, no mesmo Redis da fila de execução. Por elas o backend mantém em dia a cópia de busca dos itens de FAQ publicados. Não são rotas HTTP. Formatos, ordem e garantias: seção "Filas de conhecimento" de `openapi/agent-harness-v1.yaml` e `docs/architecture/rag.md`.

Desde o contrato 1.4.0 as mesmas filas levam três pedidos que chamam um modelo e não mexem na cópia: `ai.suggest_answer`, `ai.validate` e `ai.triage`. O resultado deles leva o que a tarefa produziu (uma sugestão, as explicações, a pergunta limpa) e `usage` com os tokens, o modelo e o custo estimado. O texto de `ai.triage` é fala de cliente: nunca vai para log, e quem produz o pedido define a retenção curta do job. Formatos: seção "Tarefas que chamam um modelo" do contrato; funcionamento: `docs/architecture/rag.md`, "Tasks that call a model".

Desde o contrato 1.5.0 há uma terceira fila, `bevox.knowledge.batch`, para dois pedidos longos: `ai.generate_questions` (escreve perguntas de teste para a FAQ de uma organização) e `ai.evaluate` (uma rodada de avaliação: responde cada pergunta de teste só com a base e julga a resposta). Ela tem worker próprio, para uma rodada de minutos não segurar os pedidos que mantêm a cópia de busca em dia; os resultados voltam pela mesma fila de resultados. Uma rodada nunca escreve a cópia de busca, nem quando avalia alterações pendentes: elas são postas por cima em memória. Formatos: seção "Perguntas de teste e rodadas de avaliação" do contrato; funcionamento: `docs/architecture/rag.md`, "Test questions and evaluation rounds".

Desde o contrato 1.6.0 as filas levam os dois pedidos do auditor da base de conhecimento, que procura problemas entre os itens de uma organização (contradição, sobreposição, ambiguidade). `ai.audit` é o relatório: viaja na fila longa, recebe a lista dos itens publicados (id e versão, sem texto; o harness lê o texto da cópia de busca) e os itens em revisão com o texto, compara só os itens parecidos e devolve os achados, cada um com os itens e as versões que leu, a gravidade, a explicação e, quando há, uma correção sugerida. `ai.audit_chat` é uma mensagem de uma pessoa ao auditor: viaja na fila de pedidos e devolve a resposta, os itens citados e, às vezes, uma proposta no formato de um achado. Nenhum dos dois escreve a cópia de busca, e a correção é só uma proposta: quem decide é o backend. Formatos: seção "Auditor da base de conhecimento" do contrato; funcionamento: `docs/architecture/rag.md`, "The auditor of the knowledge base".

### Ordem dos callbacks numa execução típica

```
updateStatus("running", { attempt })
  → sendTraces([...])                    [0..N lotes, em segundo plano]
  → sendStream(chunk, index)             [0..N vezes]
  → sendComplete({ response_text, ... })
  → sendTraces([..., outcome])           [último lote, depois do /complete]
```

Em caso de falha, o tratamento de erro envia `sendComplete` com `strategy` `failed`, `aborted_timeout` ou `aborted_cost`; o último lote de traces sai depois dele. `updateStatus("dead_letter")` só vem do consumer, quando as tentativas se esgotam.

---

## Session Store

**Arquivo:** `src/session/session-store.ts`
**Tipos:** `src/session/types.ts`

### Visão geral

O `SessionStore` é um repositório Redis-backed que mantém o estado de cada execução ativa. É instanciado durante o bootstrap e injetado no `ExecutionContext`, sendo compartilhado por todos os módulos do pipeline.

### Padrão de chave

```
harness:session:{executionId}
```

### TTL

Cada chave expira automaticamente após **24 horas** (`SESSION_TTL_SECONDS = 86400`). O TTL é renovado a cada operação `create` e `update`.

### Estrutura de dados

`Session` (como armazenada no Redis):

```typescript
interface Session {
  id: string;           // execution_id
  state: SessionState;
  createdAt: string;    // ISO 8601
  updatedAt: string;    // ISO 8601
}
```

`SessionState` (estado da execução):

| Campo | Tipo | Descrição |
|---|---|---|
| `executionId` | `string` | Identificador único da execução |
| `accountId` | `number` | Conta Bevox |
| `conversationId` | `number` | Conversa associada |
| `contactId` | `number?` | Contato (opcional) |
| `status` | `SessionStatus` | `pending`, `running`, `completed`, `failed` |
| `startedAt` | `string` | ISO 8601 |
| `completedAt` | `string?` | ISO 8601, preenchido ao final |
| `meta` | `Record<string, unknown>?` | Metadados arbitrários do pipeline |

### Métodos

| Método | Assinatura | Comportamento |
|---|---|---|
| `create` | `(executionId, state) → Session` | Cria nova entrada com `createdAt` e `updatedAt` = agora, TTL 24h |
| `get` | `(executionId) → Session \| null` | Lê e desserializa do Redis; retorna `null` se não existir |
| `update` | `(executionId, patch) → Session \| null` | Merge parcial de `SessionState`, atualiza `updatedAt`, renova TTL; retorna `null` se não existir |
| `delete` | `(executionId) → void` | Remove a chave imediatamente |

### Ciclo de vida da sessão

```
Job recebido ──► create(executionId, { status: "pending" })
                      │
                      ▼
              update({ status: "running" })
                      │
                      ├── [módulos do pipeline escrevem em meta]
                      │
                      ▼
              update({ status: "completed", completedAt })
                      │
                      ▼
              delete(executionId)   ← ou expira após 24h
```

---

## Batimento

**Arquivo:** `src/observability/heartbeat.ts`

### Visão geral

Cada instância anuncia que está viva no Redis da fila (a conexão `ctx.redis` do bootstrap). Não há rota HTTP: o harness continua sem porta, e quem quer saber quais instâncias estão vivas lê o Redis. O formato do valor é `HarnessHeartbeat` no contrato 1.2.0; o guia de leitura para quem consome está em `skills/bevox-agent-harness-consumer/references/heartbeat.md`.

### Chaves e tempos

| Chave | Tipo | Conteúdo |
|---|---|---|
| `harness:heartbeat:<instance_id>` | string, `EX 45` | JSON com `instance_id`, `version`, `contract_version`, `started_at`, `beat_at` |
| `harness:heartbeat:index` | sorted set | `instance_id` com score = último batimento em ms |

- `startHeartbeat()` é chamado em `src/index.ts` logo depois do bootstrap e grava na hora; depois regrava a cada 15 s numa transação (`MULTI`: `SET ... EX 45`, `ZADD` no índice e `ZREMRANGEBYSCORE` das entradas com mais de uma hora).
- Viva = a chave existe. O índice só diz onde procurar.
- `instance_id` é um UUID sorteado na subida; `version` vem do `package.json` (`src/config/harness-version.ts`) e `contract_version` de `src/integration/contract-version.ts`, que um teste amarra ao `info.version` do YAML.
- O valor não leva nome de máquina, endereço, organização nem dado de execução.

### Falhas e desligamento

- Uma escrita que falha não lança erro nem derruba o processo: gera um `warn` na primeira falha, nenhum nas seguintes e um `info` quando volta a gravar. Sem gravar, a chave expira em até 45 s e a instância deixa de aparecer.
- No desligamento, o passo 0 de `src/bootstrap/shutdown.ts` para o batimento antes de drenar o worker: cancela o timer, espera uma escrita em andamento e apaga a chave e a entrada do índice. Uma falha aqui só gera aviso; o resto do desligamento segue.

---

## Referências cruzadas

- [Bootstrap e ciclo de vida](./bootstrap-e-ciclo-de-vida.md) — como o `ExecutionContext` (que contém todas as integrações) é montado na inicialização.
- [Fluxo de execução](./fluxo-de-execucao.md) — como as integrações são acionadas sequencialmente durante o processamento de um job.
