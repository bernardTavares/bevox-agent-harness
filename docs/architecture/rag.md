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

## FAQ search copy (knowledge queues, contract 1.3.0)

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
