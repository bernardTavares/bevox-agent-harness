# Changelog

All notable changes to Bevox Agent Harness are documented in this file.
This file is auto-managed by [changesets](https://github.com/changesets/changesets) from v0.1.1 onward.

Format based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).
Versioning follows [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- Contract 1.2.0 (`openapi/agent-harness-v1.yaml`), additive. `TraceEntry` keeps its four required fields and gains optional `name`, `attempt`, `duration_ms`, `model`, `usage` (`prompt_tokens`, `completion_tokens`), `cost_usd_micros`, `input`, `output` and `is_error`; `type` also accepts `classification`, `retrieval`, `llm`, `tool_call` and `outcome`; `content` is capped at 2,000 characters, `name` and `model` at 120. The `/status` body gains an optional `attempt` (integer, at least 1), sent with `running`. A `/traces` batch carries up to 100 entries, and its answer is declared: `accepted` and `rejected`. The execution token stays valid for `/traces` for up to ten minutes after the execution ends, so the last batch can follow `/complete`. A 1.1.0 harness stays valid against 1.2.0. The TypeScript `TraceEntry` and `StatusMeta` mirror the contract.
- Each execution attempt now reports its steps on `/traces`: every model call (role, model, tokens, cost, latency), the analyzer's labels, the knowledge consult of an agent profile, every tool call (including a tool that was not found or was denied), each engine step, and the outcome sent in `/complete`. Steps leave in batches, in the background: recording never waits and never fails an execution, and the last batch follows `/complete`. No step carries the customer's message, the prompt or the answer; messaging tools keep only the length of their texts, and other tools' parameters and results are masked and capped. `TRACE_CONTENT=none` sends no `input` or `output` at all. `running` on `/status` now carries the attempt number (`attemptsMade + 1` of the BullMQ job).
- The cost of a trace step is `cost_usd_micros`: an integer in millionths of a US dollar (one cent is 10,000), rounded to the nearest per model call. It is the harness's estimate from its own price table; a model missing from the table counts as zero.
- Heartbeat (contract 1.2.0, schema `HarnessHeartbeat`): each instance writes the Redis key `harness:heartbeat:<instance_id>` every 15 seconds with a 45-second expiry, carrying `instance_id`, `version`, `contract_version`, `started_at` and `beat_at`, and keeps the sorted-set index `harness:heartbeat:index`. The key is removed first at shutdown. A consumer lists the live instances from the index; a failed write is logged once and never stops an execution.
- Contract 1.3.0 (`openapi/agent-harness-v1.yaml`), additive: a 1.2.0 consumer stays valid. Two BullMQ queues on the Redis of the execution queue keep the harness's search copy of the FAQ in step with the backend, which owns the content: the backend puts a `KnowledgeRequest` on `bevox.knowledge.requests` (`index.upsert`, `index.delete` or `index.reconcile`; the job name is the kind) and the harness answers each request it finished with a `KnowledgeResult` (`done` or `failed`) on `bevox.knowledge.results`. `CompletePayload` gains optional `knowledge_gaps`: up to 5 searches of the knowledge base that found nothing, each with `mode` (`auto` or `tool`), `query` (up to 1,000 characters, customer speech) and `best_score` (a number or null). `handoff_reason` gains a third reason the harness itself writes, `sensitive_topic`: the search matched an item marked sensitive, so the conversation goes to a person. This entry is the contract only: the five new schemas and the queue section in the YAML, the Zod schemas and limits of the two messages (`src/knowledge/messages.ts`) and `HARNESS_CONTRACT_VERSION`. The queue worker, the indexing and the runtime behaviour arrive with the following changes.

## [0.1.0] - 2026-05-14

### Added

- Initial Bevox Agent Harness MVP
- 5 reasoning engines (Direct, ReAct, Plan&Execute, ReWOO, Reflexion)
- 13 tools (calendar, messaging, memory, knowledge)
- 7-stage bootstrap, 10-step execution flow
- BullMQ consumer + Bevox HTTP callbacks
- PostgreSQL memory (contact_profiles, contact_facts)
