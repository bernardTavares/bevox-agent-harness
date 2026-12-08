---
"bevox-agent-harness": minor
---

Contract 1.2.0 (`openapi/agent-harness-v1.yaml`), additive. `TraceEntry` keeps its four required fields and gains optional `name`, `attempt`, `duration_ms`, `model`, `usage` (`prompt_tokens`, `completion_tokens`), `cost_usd_cents`, `input`, `output` and `is_error`; `type` also accepts `classification`, `retrieval`, `llm`, `tool_call` and `outcome`; `content` is capped at 2,000 characters, `name` and `model` at 120. The `/status` body gains an optional `attempt` (integer, at least 1), sent with `running`. A `/traces` batch carries up to 100 entries, and its answer is declared: `accepted` and `rejected`. The execution token stays valid for `/traces` for up to ten minutes after the execution ends, so the last batch can follow `/complete`. A 1.1.0 harness stays valid against 1.2.0. The TypeScript `TraceEntry` and `StatusMeta` mirror the contract; the harness does not send the new fields yet.
