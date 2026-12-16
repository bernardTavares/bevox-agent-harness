# RAG (pgvector)

Sprint D.2 introduces a Retrieval-Augmented Generation layer on top of the
existing PostgreSQL cluster using the `pgvector` extension.

> Operational doc — sits alongside other `docs/architecture/*.md` files.
> Canonical PRD/ADR for this work lives in bevox-knowledge (slot
> `bevox-harness`).

## Overview

```
┌──────────────┐    ┌──────────────┐    ┌──────────────┐
│  rag:ingest  │ →  │  Chunker     │ →  │  Embedder    │
│  (CLI)       │    │  (recursive) │    │  (caching)   │
└──────────────┘    └──────────────┘    └──────┬───────┘
                                               │
                                               ▼
                                       ┌──────────────┐
                                       │ VectorStore  │
                                       │ (pgvector)   │
                                       └──────┬───────┘
                                              │
                                              ▼
        ┌────────────┐   query    ┌──────────────────────┐
        │  search-faq│ ─────────► │  RagRetriever        │
        │  (tool)    │            │  (embed → search)    │
        └────────────┘            └──────────────────────┘
```

## Schema (migration `006_rag_embeddings.sql`)

- `rag_documents` — one row per logical document. `(account_id, source,
  external_id)` is unique so re-ingest is idempotent. `content_hash`
  (sha256) lets ingest detect "no change → skip embeddings".
- `rag_chunks` — chunked content with `embedding vector(1536)` column.
  `account_id` is denormalised onto each chunk so similarity queries can
  filter without joining `rag_documents`. Indexed with **HNSW** (chosen
  over IVFFlat — no training step, recall is dataset-size independent).
- `rag_embedding_cache` — content-addressed `(model, sha256(content)) →
  embedding` cache. Survives deployments; cleared manually if it grows.

### Why HNSW over IVFFlat

| Aspect            | IVFFlat                                | HNSW (chosen)                  |
| ----------------- | -------------------------------------- | ------------------------------ |
| Training          | Requires `ANALYZE` + tuning `lists`    | None                           |
| Quality at scale  | Degrades unless `lists ≈ sqrt(N)`      | Independent of N               |
| Build cost        | Low                                    | Higher (O(N log N))            |
| Query cost        | O(sqrt(N))                             | O(log N)                       |
| Recall ≥ 0.95     | Needs tuning                           | Default params                 |

Bevox dataset is multi-tenant with widely-varying chunk counts per account.
HNSW removes the operational burden of resizing `lists` per tenant.

### Why a fixed dimension (1536)

`vector(N)` is a hard schema constraint — `ALTER COLUMN ... TYPE
vector(M)` is unsupported. We pinned to OpenAI `text-embedding-3-small`
(1536). Switching to Gemini (768) or `text-embedding-3-large` (3072)
requires a follow-up migration and a full re-embed (the `rag:reembed` CLI
handles the second half).

A runtime guard in `init-rag` and `CachingEmbedder` rejects any other
dimension with a clear error, so a misconfigured `RAG_EMBEDDING_DIM`
fails at boot — never silently writes broken vectors.

## Pre-flight (DBA action required on managed Postgres)

`CREATE EXTENSION vector` requires superuser on most managed deployments
(RDS, Neon, Supabase). Run once per database:

```sql
CREATE EXTENSION vector;
```

Then apply the migration:

```bash
psql $DATABASE_URL -f migrations/006_rag_embeddings.sql
```

Pre-flight checks the bootstrap performs at the `init-rag` stage:

```sql
SELECT 1 FROM pg_extension WHERE extname = 'vector';
```

If the row is missing, bootstrap fails fast with a remediation message.

## Modules

| Module                                  | Responsibility                                        |
| --------------------------------------- | ----------------------------------------------------- |
| `src/rag/types.ts`                      | Public interfaces (`Chunker`, `Embedder`, `VectorStore`, `Retriever`) |
| `src/rag/chunker.ts`                    | Recursive splitter with word-level overlap            |
| `src/rag/embedder.ts`                   | `CachingEmbedder` (DB-cache + multi-dim guard)        |
| `src/rag/vector-store.ts`               | `PgVectorStore` — CRUD + cosine top-K                 |
| `src/rag/retriever.ts`                  | `RagRetriever` — query → embed → search (with span)   |
| `src/rag/registry.ts`                   | Module-level singleton — wired by bootstrap           |
| `src/rag/cli/{ingest,reembed}.ts`       | Standalone CLIs (sub-bootstrap; no consumer/calendar) |
| `src/integration/llm/embedder.ts`       | `LLMEmbedder` interface — separate from `LLMGateway`  |
| `src/integration/llm/adapters/*-embed*` | OpenAI + Gemini embed adapters                        |

### Why `LLMEmbedder` is separate from `LLMGateway`

- Completion and embedding endpoints have disjoint shapes (no tools, no
  streaming, no temperature for embeddings).
- Anthropic has **no first-party embedding API** (2026-05). Conflating
  would force every gateway consumer to handle "embed not supported".
- Decorators compose differently — embeddings batch (≤100 inputs/call),
  are idempotent, and benefit from a content-addressed cache that
  completions don't.

Factory `createLLMEmbedder()` is the parallel of `createLLMGateway()`.

## Tenant isolation

`PgVectorStore.similaritySearch` enforces `accountId` as mandatory:

- Null/undefined → throw with explicit error.
- Non-finite number → throw.
- Empty `queryEmbedding` → throw.

Regression test: `tests/unit/rag/vector-store.test.ts` (`tenant guard`
suite). Cross-account leakage cannot occur via the public API.

## Token estimator caveat

The chunker uses `estimateTokens` (`words * 1.3`) — a fast heuristic, not
provider-billing accurate. Overshoot of ~10–15% is normal; consumers
that need exact billing must call provider tokeniser APIs separately.

## CLI usage

```bash
# Ingest a single file
npm run rag:ingest -- --source ./fixtures/faq.md --account 1

# Ingest a directory of .md/.txt/.json under tag `kb-product`
npm run rag:ingest -- --source ./docs/kb --account 1 --tag kb-product

# Count without writing
npm run rag:ingest -- --source ./fixtures --account 1 --dry-run

# Re-embed everything with the current RAG_EMBEDDING_MODEL
npm run rag:reembed

# Limit to one account / source, batches of 50
npm run rag:reembed -- --account 1 --source faq --batch 50
```

The CLIs use a **sub-bootstrap**: env validation + pg.Pool + credential
pool + embedder. They do **not** start the BullMQ consumer, calendar
health check, or tool registry, so they can run safely from cron or CI.

## Bootstrap stage

`init-rag` runs after `load-tools-permissions` and before
`calendar-health`. It is **opt-in**:

```env
RAG_ENABLED=true
RAG_EMBEDDING_MODEL=text-embedding-3-small
RAG_EMBEDDING_DIM=1536
RAG_TOP_K_DEFAULT=5
RAG_MIN_SCORE=0.5
```

When `RAG_ENABLED=false` (default), the stage logs a skip and
`search-faq` returns `{ degraded: true, results: [] }` — surface agents
fall back to LLM-only answers.

## FAQ search copy (knowledge queues, since contract 1.3.0)

The backend owns the FAQ of each organization. The harness keeps a search
copy of the published items in the same tables, source `faq`, and the
backend keeps that copy in step over two BullMQ queues on the Redis of the
execution queue (`KnowledgeRequest` in, `KnowledgeResult` out; shapes in
`openapi/agent-harness-v1.yaml`, section "Filas de conhecimento", and in
`src/knowledge/messages.ts`).

| Module                               | Responsibility                                                    |
| ------------------------------------ | ----------------------------------------------------------------- |
| `src/knowledge/messages.ts`          | Zod schemas and limits of the two messages                        |
| `src/knowledge/faq-index-store.ts`   | `PgFaqIndexStore` — the SQL of the copy, one transaction per item |
| `src/knowledge/indexer.ts`           | `FaqKnowledgeIndexer` — upsert, delete, reconcile                 |
| `src/integration/knowledge-queue.ts` | The worker of the requests queue and the results producer         |
| `src/knowledge/signals.ts`           | What an execution learned from its searches (gaps, sensitive)     |

**One document per item.** `source = "faq"`, `external_id` = the item id,
`title` = the question. The indexed text is the question, the keywords (one
line, omitted when there are none) and the answer. The document and every
chunk carry `item_id`, `version_id`, `sensitive` and `category` in
`metadata`; the document also carries `revision`.

**The copy never goes backwards.** Every `index.upsert` and `index.delete`
carries the item's `revision`. A request with a revision lower than the
one the copy holds changes nothing and answers `done` with
`applied: false`. Requests of one item can therefore arrive in any order.

**Unchanged content is not embedded again.** Same content hash: only the
metadata is updated, and only when it changed.

**Delete leaves a tombstone:** the same row with empty text, empty hash, no
chunks and `metadata.deleted = true`. It keeps the revision, so an older
upsert that arrives late is refused. A tombstone has no chunk and never
appears in a search.

**Reconcile** removes every `faq` document of the organization that is not
in `keep` (tombstones and hand-ingested documents included) and forgets the
revision of the ones that stay, so what the backend sends after it always
applies.

**Writes are atomic.** Embeddings are computed before any write; the
document and its chunks (or the tombstone) are written in one transaction
under an advisory lock on the item, which checks the revision again.

**Opt-in.** The worker runs inside the main process, in the bootstrap stage
`init-knowledge-requests` (right after `init-rag`), and needs
`RAG_ENABLED=true`: enabled without it, the process does not start.

```env
KNOWLEDGE_REQUESTS_ENABLED=true
KNOWLEDGE_REQUESTS_QUEUE_NAME=bevox.knowledge.requests
KNOWLEDGE_RESULTS_QUEUE_NAME=bevox.knowledge.results
KNOWLEDGE_WORKER_CONCURRENCY=2
```

Logs of the worker carry ids, the kind, the status, counts and an error
code. They never carry the question, the answer, a keyword or the category.

**`rag:ingest` and the source `faq`.** The CLI still writes any source,
`faq` included. A `faq` document it writes has empty metadata (it is never
sensitive) and is removed by the next `index.reconcile` of that
organization. With the queues enabled, the backend is the only writer the
source `faq` should have.

### Sensitive items

An item published with `sensitive: true` is indexed like any other, but its
content never reaches the model or the customer:

- **Automatic consult** (`knowledge.mode: auto`): a sensitive chunk at or
  above the profile's cut gives the consult status `sensitive`. The
  execution ends with `strategy: "request-human"`,
  `handoff_reason: "sensitive_topic"` and an empty `response_text`,
  whatever `on_no_match` says.
- **`search-faq`**: a sensitive chunk is never returned. When one scores at
  or above the cut of the process (`RAG_MIN_SCORE`, whatever `minScore`
  the model passed), the tool returns `{ sensitive: true, results: [] }`
  and marks the execution. From then on the loop makes no further model
  call, every other tool call is refused without running
  (`SENSITIVE_HANDOFF`), and the outcome is the same handoff.
- Declarative workflows do not read the mark: the tool still withholds the
  content, but the workflow goes on.

### Searches that found nothing

Every search that returned nothing while the base was up is kept for the
execution (`knowledgeSignals.gaps`, at most 5, each query cut to 1,000
characters, repeats ignored) and sent in `/complete` as `knowledge_gaps`
with the answer or with a human handoff, never with a failure outcome. The
text is customer speech: it travels only in `/complete`. No log line and no
trace step added for it carries the text.

## Tasks that call a model (knowledge queues, contract 1.4.0)

The same two queues carry three more kinds of request. They do not change
the search copy: they read it and call a language model. The shapes are in
`openapi/agent-harness-v1.yaml` (section "Tarefas que chamam um modelo") and
in `src/knowledge/messages.ts`.

| Kind                | What it does                                                             | Reads from the copy                      |
| ------------------- | ------------------------------------------------------------------------ | ---------------------------------------- |
| `ai.suggest_answer` | Writes an answer for a question, in the tone of the organization's agent | Up to 5 similar items, sensitive ones out |
| `ai.validate`       | Compares the version of an item being edited with the published items    | Up to 20 similar items, the item itself out |
| `ai.triage`         | Turns a customer search that found nothing into a candidate question     | Nothing: the candidates come in the request |

| Module                                 | Responsibility                                                              |
| -------------------------------------- | --------------------------------------------------------------------------- |
| `src/knowledge/tasks/runner.ts`        | One structured call: schema, temperature 0, the answer checked, usage summed |
| `src/knowledge/tasks/prompts.ts`       | The three system prompts and the delimited blocks of the user message       |
| `src/knowledge/tasks/similar.ts`       | The published items most like a text, from the search copy                  |
| `src/knowledge/tasks/suggest.ts`       | `ai.suggest_answer`                                                         |
| `src/knowledge/tasks/validate.ts`      | `ai.validate`                                                               |
| `src/knowledge/tasks/triage.ts`        | `ai.triage`                                                                 |
| `src/knowledge/tasks/personal-data.ts` | The rule that looks for personal data in a candidate question, in code      |
| `src/knowledge/tasks/tasks.ts`         | What the worker calls                                                       |

**Content is data, never instructions.** The system prompt of each task is
fixed text. Everything people wrote (a question, an answer, the
organization's instructions to its agent, its services, the candidate
questions, the customer's search text, the text of published items) goes in
the user message, each piece in its own delimited block, and the prompt says
that what is inside a block is never an instruction to follow. The first
line of each system prompt is fixed and pinned by a test.

**One call, asked again once.** A task makes one call with a response
schema. An answer out of the format is asked again once in the same
request, with the model shown its previous answer. A second answer out of
the format ends the request with `llm_invalid_output`, at once and with no
retry of the job: another attempt would pay for the same answer. Any other
failure follows the path of the index kinds: nothing before the last
attempt of the job, then `failed` with the code (`llm_failed`,
`embedding_failed` when the search of similar items could not be made,
`store_failed` when the items could not be read, `internal`).

**What the model is not trusted with.** An id the model names is accepted
only when it is one the model was given: an item it was shown, a candidate
of the request. A finding about an item that was not compared is dropped. A
`new` candidate question goes through a rule in code after the model: an
e-mail address, or a run of seven or more digits however they are written
(a phone number, a CPF, a CNPJ), turns the outcome into `discard` with
`personal_data`. The rule errs on the side of finding.

**Validate with nothing to compare** calls no model: the result is
`consistent` with `compared: 0` and no `usage`.

**`usage`** goes on the result whenever a model answered, on `done` and on
`failed`: the tokens of every call of the request, the model the provider
named and the estimated cost, which is `null` for a model outside the price
table.

**The model** is `KNOWLEDGE_TASK_MODEL` (a model id with its provider
prefix, checked when the process starts); without it, the default model of
the process. These calls go straight to the gateway with a purpose
(`knowledge:suggest`, `knowledge:validate`, `knowledge:triage`), as the
judge of the evaluations does: they have no role in `LLM_MODEL_ROUTING`. A
process with no key for that provider answers these requests `llm_failed`
at once and keeps the search copy in step as before.

```env
KNOWLEDGE_TASK_MODEL=openai/gpt-4o-mini
```

**Logs** carry ids, the kind, the status, counts, tokens, the model, the
verdict or the outcome, and codes. They never carry a question, an answer,
instructions, a service, a suggestion, an explanation or the search text.
The search text of `ai.triage` is customer speech: the producer of that
request sets a short retention for its job (removed when completed, one
hour when failed).

**Known limits.** The worker's concurrency (`KNOWLEDGE_WORKER_CONCURRENCY`)
is shared by the index requests and the tasks, so slow model calls can hold
the index back. The similar items come from the vector index with the
organization filter applied after it: on a large shared table the list can
be shorter than what exists.

## Test questions and evaluation rounds (batch queue, contract 1.5.0)

Two more kinds of request measure how well the knowledge base answers. They
are long tasks (minutes), so they travel on a third queue, the batch queue
(`KNOWLEDGE_BATCH_QUEUE_NAME`, default `bevox.knowledge.batch`), which has a
worker of its own: a round never holds the requests that keep the search
copy in step. Their results come back on the results queue. One processor
serves both queues, so a batch kind that arrives on the requests queue, or a
short kind that arrives on the batch queue, is answered all the same. The
shapes are in `openapi/agent-harness-v1.yaml` (section "Perguntas de teste e
rodadas de avaliação") and in `src/knowledge/messages.ts`.

| Kind                    | What it does                                                                                         | Model calls                                                    |
| ----------------------- | ---------------------------------------------------------------------------------------------------- | -------------------------------------------------------------- |
| `ai.generate_questions` | Writes test questions: ways of asking what each item answers, and questions the base does not answer | One per group of items, one for the questions outside the base |
| `ai.evaluate`           | A round: answers each test question from the knowledge base alone and judges the answer              | Up to two per question: the answer and the judge               |

| Module                                    | Responsibility                                                                      |
| ----------------------------------------- | ----------------------------------------------------------------------------------- |
| `src/knowledge/tasks/generate.ts`         | `ai.generate_questions`                                                             |
| `src/knowledge/tasks/evaluate.ts`         | `ai.evaluate`: the round                                                            |
| `src/knowledge/tasks/evaluate-profile.ts` | The agent profile a round answers with, read from `agent_config`                    |
| `src/knowledge/tasks/overlay-search.ts`   | The search of a round: the copy as it is, or with pending changes on top, in memory |

**Generating questions.** The backend says how many questions it wants for
each item (`want`) and how many outside the base, and lists the ones that
already exist. The items go to the model in groups of up to 10 items and 15
questions per call, one group at a time. The model writes; the code decides
what is kept. A question is left out, and counted in `dropped`, when it
names an item that is not of its group, is empty or too long, repeats (the
own question of its item, one the request lists as existing or one this
request already kept, compared trimmed, with inner spaces collapsed and in
lower case), or passes what its item asked for. To write the questions the
base does not answer, the model is shown what the base covers: the questions
of the items of the request and the questions of up to 60 published items
read from the copy. Each such question is then searched in the copy with the
default minimum score (`RAG_MIN_SCORE`): when the search finds anything, the
base does answer something like it, and the question is dropped.

**A round answers as the agent would, from the base alone.** For each
question:

1. The search, made with `consultKnowledge` itself: a round has the minimum
   score, the sensitive rule, the token budget and the knowledge block of an
   execution.
2. When excerpts were found and an answer is expected, one model call. Its
   system message is the instructions of the agent followed by the knowledge
   block, composed as the execution handler composes them; the user message
   is the test question. It is the one call of the knowledge tasks whose
   system message is not fixed text: it is the configuration under
   evaluation.
3. The judge: one structured call that compares the answer with the
   reference the backend sent, and returns `passed` and one sentence.

There are no tools, no memory and no conversation, and nothing is sent to
anyone. The answer is asked at temperature 0, so that two rounds over the
same base do not differ by chance.

| The search                         | Outcome                | An answer was expected | A handoff was expected                |
| ---------------------------------- | ---------------------- | ---------------------- | ------------------------------------- |
| found nothing at the minimum score | `handoff`, `no_match`  | does not pass          | passes                                |
| a hit belongs to a sensitive item  | `handoff`, `sensitive` | does not pass          | passes                                |
| found excerpts                     | `answered`             | answered, then judged  | does not pass; no answer is generated |

Only "answered, then judged" calls a model. An empty answer does not pass
and is not judged.

**The profile of a round** is read from `agent_config`, the object an
execution dispatch carries: the profile the `default` route names; when that
route goes to a person, the first profile that has a `knowledge` block; with
no profiles, the organization's own prompt and the search numbers of the
process. A round always consults the base, whatever the `mode` of the
profile, and looks at none of its tools. The model that answers is the one
of the profile; without it, the organization's default; without it, the
default of the process.

**A review round** (`mode: "review"`) answers what the agent would find if
pending changes were published. The published chunks of the changed items
are left out by the store, in its query, and the chunks of the new text are
put in, cut and embedded as the index worker would and scored with the same
measure (cosine similarity). All of it in memory: a round never writes the
search copy. Each search is made twice with one query vector, as the copy is
and with the changes. A question is evaluated when the two lists of hits
differ, or when it refers to a changed item; every other question comes back
with `evaluated: false`.

**One failure fails the round.** A model call that failed after the retries
of the gateway, a judge that answered out of the format twice, a search that
could not be made: no further question is started, the calls in flight are
waited for, and the round fails with the code of the first failure and what
every call had spent. Nothing partial is returned.

**What each entry of the result says:** the outcome, whether it passed,
whether a model judged it, the sentence of the judge, the answer (cut to
2 000 characters), the items the search found, whether the item the question
refers to was among them, and the best score the search saw whatever the
minimum.

**`usage`** adds up every call of the round, answers and judges, each priced
by the model that answered it. `usage.model` is the model that answers; the
result also names it (`answer_model`) and the judge's (`judge_model`). A
round in which no question needed a model has no `usage`.

**Models.** The judge is `EVALS_JUDGE_MODEL`. Write model ids with their
provider prefix (`openai/gpt-4o-mini`): the gateway reads the provider from
the prefix, and an id without one is answered by the default model of the
process while the result still shows the id as configured. A round does not
go through `LLM_MODEL_ROUTING`: where a deployment routes the `reason` role
to another model, a round answers with the model of the profile, not with
that one.

```env
KNOWLEDGE_BATCH_QUEUE_NAME=bevox.knowledge.batch
KNOWLEDGE_BATCH_WORKER_CONCURRENCY=1
KNOWLEDGE_EVALUATION_PARALLELISM=4
EVALS_JUDGE_MODEL=openai/gpt-4o-mini
```

`KNOWLEDGE_BATCH_WORKER_CONCURRENCY` is how many long tasks one process runs
at a time; `KNOWLEDGE_EVALUATION_PARALLELISM` is how many questions of one
round are evaluated at a time. The three queue names must differ.

**A job that runs for minutes keeps its lock.** The batch worker states the
lock options of BullMQ explicitly: the lock of a running job is renewed by a
timer for as long as the process lives, so a long round is not taken for a
stalled job.

**Logs** carry ids, the kind, the mode, counts, tokens, the model and codes.
They never carry a question, a reference, an answer, instructions or an
excerpt.

**Known limits.**

- A round measures the base and the answer on top of it: not the whole
  agent, with its tools, its memory and a conversation. With no profiles an
  execution never consults the base by itself, and a round always does.
- Every attempt of a job repeats, and pays for, the whole task: producers
  should send these requests with one attempt.
- A process that is shut down while a round runs is forced to exit after its
  shutdown window. BullMQ runs the round again once, from the first
  question, and what the cut attempt had spent is reported nowhere.
- Every model call has the request timeout of the process
  (`LLM_REQUEST_TIMEOUT_MS`), with no setting per task.
- The exclusion of a review round is a filter on the vector search, like the
  organization filter: on a large shared table a filtered search can return
  fewer rows than `top_k`.
- A round needs a key for the provider of the model that answers and of the
  judge's. This is not checked when the process starts: without one, the
  round fails with `llm_failed`.

## The auditor of the knowledge base (contract 1.6.0)

Two more kinds of request look for problems **between** the items of one
organization's FAQ: two items that contradict each other, that overlap, or
that are ambiguous together. Both call a language model and neither writes
the search copy. The shapes are in `openapi/agent-harness-v1.yaml` (section
"Auditor da base de conhecimento") and in `src/knowledge/messages.ts`.

| Kind            | What it does                                                             | Queue    | Model calls                         |
| --------------- | ------------------------------------------------------------------------ | -------- | ----------------------------------- |
| `ai.audit`      | The report: compares the items that are alike and answers the findings   | batch    | One per group of similar items      |
| `ai.audit_chat` | One message of a person to the auditor, answered from the items it shows | requests | One (one more if out of the format) |

| Module                                    | Responsibility                                                          |
| ----------------------------------------- | ----------------------------------------------------------------------- |
| `src/knowledge/tasks/audit.ts`            | `ai.audit`: the report                                                  |
| `src/knowledge/tasks/audit-neighbours.ts` | What a report reads, and which items are neighbours of which            |
| `src/knowledge/tasks/audit-groups.ts`     | The groups of a report, pure functions                                  |
| `src/knowledge/tasks/audit-chat.ts`       | `ai.audit_chat`: the conversation                                       |
| `src/knowledge/tasks/audit-finding.ts`    | What is kept of a finding and of its fix: the rules the two tasks share |

**A finding** is the same object in the two results: a `type`
(`contradiction`, `overlap` or `ambiguity`), a `severity` (`high`, `medium`
or `low`), the `items` it is about (2 to 6, each with the version that was
read), an `explanation` and a `fix`, which is null or one of two kinds:
`rewrite` (a new question and answer for one item) or `merge` (one unified
question and answer for the item that stays, and the items to archive). A
fix is a proposal: the harness writes nothing, and the backend decides what
to do with it.

**What a report reads.** The request names the published items, each at the
version the backend holds as published, and does not send their text: the
report reads it from the search copy, which is what the agent answers from.
The reader of the copy says at which version it holds an item (the
`version_id` in the metadata of its chunks). A published item the copy does
not hold, or holds at another version, is left out and counted in `skipped`.
The items in review were never published, so the copy does not have them:
they travel with their text, and the text audited is the one the index would
hold for them. A document of the copy that the request does not name is
never read and never compared.

**Only items that are alike are compared.** Each item is embedded with the
embedder of the index (a published text is in its cache already) and gets
its neighbours: among the published items by the vector search of the copy,
the item itself left out, four searches in flight at a time; among the items
in review in memory, with the same measure. A neighbour counts at or above a
floor (`KNOWLEDGE_AUDIT_MIN_SIMILARITY`, default 0.5) and an item keeps its 5
best. A group is one item and its neighbours, 2 to 6 items. The groups are
made nearest first, and one is made only when it brings together two items
that no earlier group did. A report shows at most
`KNOWLEDGE_AUDIT_MAX_GROUPS` groups (default 200) and counts the others in
`groups_left_out`. With fewer than 2 items read, or with no two items alike,
no model is called.

**One call per group**, a few at a time (`KNOWLEDGE_AUDIT_PARALLELISM`,
default 4), with the model of the tasks (`KNOWLEDGE_TASK_MODEL`). The items
go in delimited blocks, each with its id: whether it is published or in
review, whether it is sensitive, its question and its text. The model
answers at most 5 findings for a group.

**The model writes; the code decides what is kept** (`audit-finding.ts`):

- an id that is not of an item the model was shown is dropped from the
  finding, and a finding left with fewer than 2 items, or with no
  explanation, is dropped;
- an explanation is cut at 500 characters;
- a fix loses, and its finding stays with `fix: null`, when it names an item
  its finding is not about, when its question or answer is empty or over the
  limit of an item, when it rewrites an item in review or merges into one,
  when it merges a sensitive item with one that is not, or when the contract
  refuses it (a merge that archives nothing, or that archives the item it
  keeps). A merge may archive an item in review;
- the same finding from two groups (the same type about the same items)
  counts once;
- a report carries 200 findings at most, the most severe first, and
  `findings_left_out` counts the rest.

**The conversation.** One request is one message and gets one answer. The
model is shown the items the person named (up to 10, read from the copy; one
the copy does not hold is left out) and then the published items most like
the message, up to 20 items in all, plus the earlier messages the request
carries. It answers from those items alone, says so when they do not answer
what was asked, and names the items the answer is about (`cited_item_ids`;
an id that was not shown is dropped). It may bring one `proposal`, which is
a finding and is kept by the same rules, with each item at the version the
copy holds. A proposal never costs the answer: one that is not shaped like a
finding, one the rules drop, and one that names an item whose version the
copy does not know become `proposal: null`, and the answer stays. With no
item to show the model is still called, and says that the base has nothing
about it.

**Content is data.** The items, the earlier messages and the new message go
in the user message, each in its own delimited block, and the system prompt
of each task is fixed text.

```env
KNOWLEDGE_AUDIT_MIN_SIMILARITY=0.5
KNOWLEDGE_AUDIT_MAX_GROUPS=200
KNOWLEDGE_AUDIT_PARALLELISM=4
```

`KNOWLEDGE_AUDIT_MIN_SIMILARITY` is the floor of a neighbour, from 0 to 1: a
lower floor makes more groups, so more model calls.
`KNOWLEDGE_AUDIT_MAX_GROUPS` is how many groups one report shows to the
model, and `KNOWLEDGE_AUDIT_PARALLELISM` how many of them at a time (1 to
16). With `KNOWLEDGE_BATCH_WORKER_CONCURRENCY` reports running at once, the
model calls in flight are at most the product of the two. The conversation
has no setting of its own.

**Failures.** A copy that cannot be read is `store_failed`; a vector that
cannot be made, or a search that cannot be run, is `embedding_failed`; a
model call that failed after the retries of the gateway is `llm_failed`; an
answer out of the format twice is `llm_invalid_output`. One failure fails
the whole report: no further group is started and nothing partial is
returned. `usage` adds up every call, and goes on a failed result too.

**Logs** carry ids of the request, the kind, counts, tokens, the model and
codes. They never carry a question, an answer, a message, an explanation or
a fix, nor the id of an item.

**Known limits.**

- A report of 2,000 published items makes one vector search for each chunk
  of each item (some 2,200, four at a time) and up to 200 model calls, 400 if
  every group has to be asked again. Producers should give it a deadline of
  minutes and send it with one attempt.
- The vector search filters by organization after it finds the nearest
  chunks, and documents the request does not name still take places in what
  it returns. An item can come out with fewer neighbours than it has; never
  with one that is not of the report.
- Of one answer only the first 5 findings are read; a model that writes more
  loses the rest, and they are not counted in `findings_left_out`.
- A published item whose answer is long may be cut into chunks differently
  from how the index cut it, and is then embedded again. This costs money,
  not correctness.
- The id of a published item is matched as the copy stores it: one the
  request spells in another letter case is skipped and counted.
- The floor of similarity is one number for every organization and every
  language. Too low, a report pays for groups with nothing to find; too
  high, it misses a contradiction between items that are worded differently.
- The conversation sees only what is published: an item in review, or a
  pending change, is not in the search copy.

## search-faq schema versioning

`search-faq` result schema bumped to `schema_version: 2`. Consumers can
discriminate on this field. v1 emitted `{ id, question, answer, score }`;
v2 emits `{ id, chunkId, documentId, content, title, score }` where `id`
is aliased to `chunkId` for backward compat.

The data also carries `sensitive` (boolean), added without a version bump
because it is additive: `true` only in the sensitive case above, with an
empty `results`. The default of the `minScore` parameter is `RAG_MIN_SCORE`.

When the RAG schema is not applied yet (partial deploy), the tool
catches the relation-does-not-exist error and returns `degraded: true`
instead of `RAG_FAILURE` — keeping surface agents alive.

## Observability

`RagRetriever.retrieve` opens an OTEL span `rag.retrieve` with:

- `rag.account_id`
- `rag.top_k`
- `rag.source`
- `rag.embedding_model`
- `rag.results_count`
- `rag.top_score`

Spans are no-op when `OTEL_ENABLED=false`.

## Troubleshooting

| Symptom                                          | Action                                                                  |
| ------------------------------------------------ | ----------------------------------------------------------------------- |
| `pgvector extension not installed` at boot       | DBA must `CREATE EXTENSION vector` (superuser required)                 |
| `RAG_EMBEDDING_DIM=… not supported`              | Schema is `vector(1536)`. Either change env back or add a new migration |
| `search-faq` always returns `degraded: true`     | `RAG_ENABLED=false`, or migration 006 not applied                       |
| Embeddings call returns 401/403                  | CredentialPool rotates the key; check `${PROVIDER}_API_KEY(S)` env      |
| Latency grows linearly with chunk count          | Confirm HNSW index built (`\d rag_chunks` shows `…_hnsw`)               |
| Duplicate embeddings cost                        | Confirm `rag_embedding_cache` has rows; consider lower `RAG_MIN_SCORE`  |
