/**
 * An MCP call has no dispatch, so no `execution_mode` arrives with it, and
 * nobody would approve a proposal. The server states the mode itself: what the
 * operator exposed runs (issue #38).
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type { Pool } from "pg";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import { resetEnvCacheForTests } from "../../../src/config/env.js";
import { buildMcpServer } from "../../../src/mcp/server.js";
import {
  MutationTool,
  wrapMutationTool,
  type ToolContext,
} from "../../../src/tools/_shared/mutation-tool.js";
import { UnifiedToolRegistry } from "../../../src/tools/unified-registry.js";

class SpyWaitlistAdd extends MutationTool<unknown, { id: string }> {
  readonly name = "waitlist-add";
  readonly action = "waitlist-add";
  modes: Array<ToolContext["execution_mode"]> = [];
  async execute(_params: unknown, context: ToolContext): Promise<{ id: string }> {
    this.modes.push(context.execution_mode);
    return { id: "wl-1" };
  }
}

describe("buildMcpServer: autonomy mode of a call", () => {
  beforeEach(() => {
    UnifiedToolRegistry.resetForTests();
    vi.stubEnv("MCP_EXPOSED_SKILLS", "calendar.*");
    resetEnvCacheForTests();
  });
  afterEach(() => {
    UnifiedToolRegistry.resetForTests();
    vi.unstubAllEnvs();
    resetEnvCacheForTests();
  });

  it("runs an exposed mutation instead of returning a proposal", async () => {
    const mutation = new SpyWaitlistAdd();
    UnifiedToolRegistry.getInstance().registerToolDefinition(
      wrapMutationTool(mutation, {
        description: "stub",
        category: "calendar",
        agentType: "surface",
        parameters: { type: "object", properties: {} },
      }),
    );
    const server = buildMcpServer({
      organizationId: "018f3a2b-7c4d-7e1f-9a2b-3c4d5e6f7a8b",
      db: { query: vi.fn().mockResolvedValue({ rows: [] }) } as unknown as Pool,
      llmClient: { complete: vi.fn() },
    });
    const client = new Client({ name: "test", version: "0.0.0" });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverSide), client.connect(clientSide)]);

    const result = await client.callTool({ name: "calendar.waitlist-add", arguments: {} });

    expect(mutation.modes).toEqual(["autonomous_supervised"]);
    expect(JSON.stringify(result.content)).not.toContain("proposal");
    await client.close();
  });
});
