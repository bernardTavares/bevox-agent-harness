import { describe, it, expect, beforeEach, afterEach } from "vitest";
// SKILLS-05 Phase 3: legacy per-tool wrapper deleted; logic lives in the skill impl.
import { execute } from "../../../src/skills-builtin/messaging/request-human/request-human.impl.js";
import RedisMock from "ioredis-mock";
import type { Redis } from "ioredis";

import { getEnv } from "../../../src/config/env.js";
import { RateLimiter, setRateLimiter } from "../../../src/security/rate-limiter.js";
import { makeToolContext } from "../../helpers/tool-context.js";

// Post-2026-06-02 (auditoria CRÍT #4 + #6): a tool NÃO chama sendComplete
// e NÃO emite "strategy: handoff" (que é fora do enum do backend). Apenas
// sinaliza ao handler que o caso é de handoff; o handler dispara o callback
// com `strategy: "request-human"` (canon enum).

describe("request-human skill execute", () => {
  beforeEach(() => {
    // sem mock de sendComplete — a tool nunca o invoca.
  });

  afterEach(() => {
    setRateLimiter(null);
  });

  it("returns INVALID_PARAMS when reason missing", async () => {
    const result = await execute({}, makeToolContext());
    expect(result.error).toBe("INVALID_PARAMS");
  });

  it("signals handoff via data, sem chamar callback", async () => {
    const ctx = makeToolContext({ executionToken: "tok-9", executionId: "exec-77" });
    const result = await execute({ reason: "complex billing", team_id: 5 }, ctx);
    expect(result.success).toBe(true);
    expect(result.data).toMatchObject({ handoff: true, reason: "complex billing", team_id: 5 });
  });

  it("defaults team_id to null when not provided", async () => {
    const result = await execute({ reason: "x" }, makeToolContext());
    expect(result.success).toBe(true);
    expect((result.data as { team_id: number | null }).team_id).toBeNull();
  });

  it("returns RATE_LIMITED when limiter denies", async () => {
    setRateLimiter({
      check: async () => ({ allowed: false, remaining: 0, resetIn: 3_600_000 }),
    } as unknown as RateLimiter);
    const result = await execute({ reason: "x" }, makeToolContext());
    expect(result.error).toBe("RATE_LIMITED");
  });
});

describe("request-human rate limit", () => {
  const limit = getEnv().RATE_LIMIT_REQUEST_HUMAN_PER_HOUR;
  let redis: InstanceType<typeof RedisMock>;

  beforeEach(async () => {
    redis = new RedisMock();
    await redis.flushall();
    setRateLimiter(new RateLimiter(redis as unknown as Redis));
  });

  afterEach(() => {
    setRateLimiter(null);
  });

  // Same organization in every call: only the conversation changes.
  function ask(conversationKey: string) {
    return execute({ reason: "wants a person" }, makeToolContext({ conversationKey }));
  }

  it("counts per conversation: many customers of one organization can ask in the same hour", async () => {
    for (let customer = 0; customer <= limit; customer++) {
      const result = await ask(`conversation-${customer}`);
      expect(result.success).toBe(true);
    }
  });

  it("still stops one conversation that keeps asking", async () => {
    for (let attempt = 0; attempt < limit; attempt++) {
      expect((await ask("conversation-in-a-loop")).success).toBe(true);
    }
    const oneTooMany = await ask("conversation-in-a-loop");
    expect(oneTooMany.error).toBe("RATE_LIMITED");
    expect((await ask("another-conversation")).success).toBe(true);
  });

  it("keeps the conversation key, which can carry the customer's number, out of the Redis key", async () => {
    await ask("channel:wa:line-1:customer-number-0000");
    const keys = await redis.keys("rate:*");
    expect(keys).toHaveLength(1);
    expect(keys[0]).not.toContain("customer-number-0000");
  });
});
