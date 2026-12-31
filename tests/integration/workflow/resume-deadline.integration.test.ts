/**
 * A human approval must respect the deadline of the suspended workflow even
 * when the cleanup sweep has not run yet.
 *
 * Runs the real WorkflowStateStore on Postgres: the deadline is part of the
 * SQL predicate of `claimForResume`, which the in-memory fake cannot prove.
 *
 * Gated by RUN_INTEGRATION=1.
 */

import { randomUUID } from "node:crypto";
import { join } from "node:path";

import { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import type { AgentExecutionContext } from "../../../src/agents/execution-context.js";
import { getHookBus, resetHookBusForTests } from "../../../src/runtime/hooks/index.js";
import { createStep, createWorkflow } from "../../../src/workflow/builder.js";
import { WorkflowCleanupJob } from "../../../src/workflow/cleanup.js";
import { resumeWorkflow, runWorkflow } from "../../../src/workflow/engine.js";
import { WorkflowStateStore } from "../../../src/workflow/state-store.js";
import { RESUME_PAYLOAD_KEY } from "../../../src/workflow/types.js";
import { applyMigrations } from "../../helpers/integration-setup.js";

const RUN = process.env.RUN_INTEGRATION === "1";

const ORGANIZATION_ID = "018f3a2b-7c4d-7e1f-9a2b-3c4d5e6f7a8b";

function makeCtx(): AgentExecutionContext {
  const noop = () => {};
  const logger = { info: noop, debug: noop, warn: noop, error: noop, child: () => logger };
  return {
    executionId: "exec-deadline",
    organizationId: ORGANIZATION_ID,
    conversationKey: "conv-deadline",
    db: {} as never,
    logger: logger as never,
    llmClient: { complete: async () => ({ content: "", model: "fake" }) },
  };
}

const approvalWorkflow = createWorkflow("approval-deadline", 1)
  .step(
    createStep("wait-approval", async (_input, ctx) => {
      ctx.suspend({ resumeOn: "callback:approval", timeoutMs: 60_000 });
    }),
  )
  .step(createStep("protected", async (_input, ctx) => ctx.toolExecutor("protected-tool", {}, ctx)))
  .build("waits for a human approval, then calls a protected tool");

describe.skipIf(!RUN)("resume deadline — real Postgres", () => {
  let pool: Pool;
  let store: WorkflowStateStore;
  let teardown: (() => Promise<void>) | undefined;

  const toolExecutor = vi.fn(async () => ({ success: true }));
  const onResumed = vi.fn();

  beforeAll(async () => {
    const { PostgreSqlContainer } = await import("@testcontainers/postgresql");
    // pgvector image — migration 006 requires the vector extension.
    const pg = await new PostgreSqlContainer("pgvector/pgvector:pg16").start();
    teardown = async () => {
      await pool?.end();
      await pg.stop();
    };

    pool = new Pool({ connectionString: pg.getConnectionUri() });
    store = new WorkflowStateStore(pool);
    await applyMigrations(pg.getConnectionUri(), join(__dirname, "..", "..", "..", "migrations"));
  }, 120_000);

  afterAll(async () => {
    resetHookBusForTests();
    if (teardown) await teardown();
  }, 60_000);

  beforeEach(() => {
    toolExecutor.mockClear();
    onResumed.mockClear();
    resetHookBusForTests();
    getHookBus().register({ onResumed });
  });

  /** Suspend the workflow, then set its deadline to `offset` from the DB clock (null = none). */
  async function suspendWithDeadline(offset: string | null) {
    const run = await runWorkflow({
      definition: approvalWorkflow,
      input: {},
      context: makeCtx(),
      store,
      executionId: randomUUID(),
      organizationId: ORGANIZATION_ID,
      toolExecutor,
    });
    expect(run.status).toBe("suspended");
    await pool.query(
      `UPDATE workflow_executions SET timeout_at = NOW() + $2::interval WHERE id = $1`,
      [run.workflowExecutionId, offset],
    );
    return { id: run.workflowExecutionId, token: run.suspend!.token };
  }

  const approve = (token: string) =>
    resumeWorkflow(
      store,
      token,
      ORGANIZATION_ID,
      { approved: true },
      { definition: approvalWorkflow, context: makeCtx(), toolExecutor },
    );

  it("an approval after the deadline and before the sweep does not resume the run", async () => {
    const { id, token } = await suspendWithDeadline("-1 second");
    const before = await store.load(id);

    const result = await approve(token);

    expect(toolExecutor).not.toHaveBeenCalled();
    expect(onResumed).not.toHaveBeenCalled();
    expect(result.status).toBe("suspended");
    expect(result.stepOutputs).not.toHaveProperty(RESUME_PAYLOAD_KEY);
    // The record shows no resume: same row, down to lock_version and updated_at.
    expect(await store.load(id)).toEqual(before);

    // The sweep then marks the run as timed out.
    await new WorkflowCleanupJob({ store }).tick();
    const swept = await store.load(id);
    expect(swept?.status).toBe("failed");
    expect(swept?.error).toEqual({ reason: "timeout", resumeOn: "callback:approval" });
    expect(swept?.resumePayload).toBeNull();
    expect(toolExecutor).not.toHaveBeenCalled();
  });

  it.each([
    ["before the deadline", "1 minute"],
    ["when there is no deadline", null],
  ])("an approval %s resumes the run", async (_label, offset) => {
    const { id, token } = await suspendWithDeadline(offset);

    const result = await approve(token);

    expect(result.status).toBe("completed");
    expect(toolExecutor).toHaveBeenCalledTimes(1);
    expect(onResumed).toHaveBeenCalledTimes(1);
    const row = await store.load(id);
    expect(row?.status).toBe("completed");
    expect(row?.resumePayload).toEqual({ approved: true });
  });
});
