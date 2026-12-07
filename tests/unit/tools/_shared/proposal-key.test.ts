import { describe, expect, it } from "vitest";

import {
  MutationTool,
  extractProposal,
  withProposalKey,
  type ToolContext,
} from "../../../../src/tools/_shared/mutation-tool.js";

class EchoMutation extends MutationTool<{ x: number }, { ok: true }> {
  readonly name = "echo-mutation";
  readonly action = "echo-mutation";
  async execute(): Promise<{ ok: true }> {
    return { ok: true };
  }
}

const toolContext: ToolContext = {
  execution_id: "11111111-1111-4111-8111-111111111111",
  organization_id: "22222222-2222-4222-8222-222222222222",
  execution_mode: "manual_assisted",
};

describe("proposal idempotency key", () => {
  it("a proposed mutation carries the key the same call would use when executed", async () => {
    const mutation = new EchoMutation();
    const outcome = await mutation.executeOrPropose({ x: 1 }, toolContext, "manual_assisted");

    expect(outcome).toEqual({
      ok: true,
      proposal: {
        action: "echo-mutation",
        params: { x: 1 },
        idempotency_key: MutationTool.deriveIdempotencyKey(toolContext, "echo-mutation", { x: 1 }),
      },
    });
  });

  it("extractProposal preserves the key when the tool result carries one", () => {
    expect(
      extractProposal({
        success: true,
        data: { proposal: { action: "echo-mutation", params: { x: 1 }, idempotency_key: "k1" } },
      }),
    ).toEqual({ action: "echo-mutation", params: { x: 1 }, idempotency_key: "k1" });
  });

  it("withProposalKey keeps an existing key", () => {
    expect(
      withProposalKey(
        { action: "echo-mutation", params: { x: 1 }, idempotency_key: "k1" },
        { executionId: "e1", organizationId: "o1" },
      ),
    ).toEqual({ action: "echo-mutation", params: { x: 1 }, idempotency_key: "k1" });
  });

  it("withProposalKey derives a key for a proposal that has none", () => {
    const hoisted = withProposalKey(
      { action: "echo-mutation", params: { x: 1 } },
      { executionId: "e1", organizationId: "o1", originalExecutionId: "root-1" },
    );
    expect(hoisted.idempotency_key).toBe(
      MutationTool.deriveIdempotencyKey(
        { execution_id: "e1", organization_id: "o1", original_execution_id: "root-1" },
        "echo-mutation",
        { x: 1 },
      ),
    );
    expect(hoisted.idempotency_key).toMatch(/^[0-9a-f]{64}$/);
  });
});
