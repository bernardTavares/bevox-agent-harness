---
"bevox-agent-harness": minor
---

Each execution attempt now reports its steps on `/traces`: every model call (role, model, tokens, cost, latency), the analyzer's labels, the knowledge consult of an agent profile, every tool call (including a tool that was not found or was denied), each engine step, and the outcome sent in `/complete`. Steps leave in batches, in the background: recording never waits and never fails an execution, and the last batch follows `/complete`. No step carries the customer's message, the prompt or the answer; messaging tools keep only the length of their texts, and other tools' parameters and results are masked and capped. `TRACE_CONTENT=none` sends no `input` or `output` at all. `running` on `/status` now carries the attempt number (`attemptsMade + 1` of the BullMQ job).
