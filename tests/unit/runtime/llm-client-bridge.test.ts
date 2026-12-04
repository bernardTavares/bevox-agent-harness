import { describe, expect, it, vi } from "vitest";

import type {
  LLMGateway,
  LLMRequestOptions,
  LLMResponse,
} from "../../../src/integration/llm-gateway.js";
import { parseModelRouting } from "../../../src/integration/llm/model-routing.js";
import { LlmClientBridge } from "../../../src/runtime/llm-client-bridge.js";

const STRONG = "openai/vendor/strong-model";
const LIGHT = "openai/vendor/light-model";

class RecordingGateway implements LLMGateway {
  readonly calls: LLMRequestOptions[] = [];

  constructor(readonly label: string) {}

  async complete(options: LLMRequestOptions): Promise<LLMResponse> {
    this.calls.push(options);
    return {
      content: `from ${this.label}`,
      tool_calls: [],
      usage: { input_tokens: 3, output_tokens: 2, total_tokens: 5 },
      model: this.label,
      provider: "openai",
      latency_ms: 1,
    };
  }
}

function setup(routingJson?: Record<string, unknown>) {
  const defaultGateway = new RecordingGateway("default");
  const routed = new Map<string, RecordingGateway>();
  const gatewayFor = vi.fn((model: string) => {
    const gateway = new RecordingGateway(model);
    routed.set(model, gateway);
    return gateway;
  });
  const bridge = new LlmClientBridge(defaultGateway, {
    routing: parseModelRouting(routingJson ? JSON.stringify(routingJson) : undefined),
    gatewayFor,
  });
  return { bridge, defaultGateway, routed, gatewayFor };
}

const request = { model: "ignored", system: "SYS", user: "USER", maxTokens: 256 } as const;

describe("LlmClientBridge", () => {
  it("with no routing, sends the call to the default gateway exactly as before", async () => {
    const { bridge, defaultGateway, gatewayFor } = setup();

    const res = await bridge.complete({
      ...request,
      role: "classify",
      doctrine: "DOCTRINE",
      responseFormat: { type: "json_object" },
    });

    expect(res).toEqual({
      content: "from default",
      model: "default",
      promptTokens: 3,
      completionTokens: 2,
    });
    expect(gatewayFor).not.toHaveBeenCalled();
    expect(defaultGateway.calls[0]).toEqual({
      messages: [
        { role: "system", content: "DOCTRINE" },
        { role: "system", content: "SYS" },
        { role: "user", content: "USER" },
      ],
      responseSchema: { type: "object" },
      maxTokens: 256,
      meta: { purpose: "classify" },
    });
  });

  it("with no role, adds nothing to the call", async () => {
    const { bridge, defaultGateway } = setup();

    await bridge.complete(request);

    expect(defaultGateway.calls[0]).toEqual({
      messages: [
        { role: "system", content: "SYS" },
        { role: "user", content: "USER" },
      ],
      responseSchema: undefined,
      maxTokens: 256,
    });
  });

  it("sends a routed role to its model and the others to the default gateway", async () => {
    const { bridge, defaultGateway, routed } = setup({ plan: { model: STRONG } });

    const planned = await bridge.complete({ ...request, role: "plan" });
    await bridge.complete({ ...request, role: "execute" });

    expect(planned.model).toBe(STRONG);
    expect(routed.get(STRONG)!.calls).toHaveLength(1);
    expect(defaultGateway.calls).toHaveLength(1);
  });

  it("builds one gateway per model and reuses it", async () => {
    const { bridge, routed, gatewayFor } = setup({
      plan: { model: STRONG },
      classify: { model: LIGHT },
      extract: { model: LIGHT },
    });

    await bridge.complete({ ...request, role: "plan" });
    await bridge.complete({ ...request, role: "plan" });
    await bridge.complete({ ...request, role: "classify" });
    await bridge.complete({ ...request, role: "extract" });

    expect(gatewayFor).toHaveBeenCalledTimes(2);
    expect(routed.get(STRONG)!.calls).toHaveLength(2);
    expect(routed.get(LIGHT)!.calls).toHaveLength(2);
  });

  it("the route's output limit replaces the one of the call", async () => {
    const { bridge, routed } = setup({ plan: { model: STRONG, max_tokens: 8000 } });

    await bridge.complete({ ...request, role: "plan" });

    expect(routed.get(STRONG)!.calls[0]!.maxTokens).toBe(8000);
  });

  it("passes the route's reasoning effort", async () => {
    const { bridge, routed } = setup({ plan: { model: STRONG, reasoning_effort: "high" } });

    await bridge.complete({ ...request, role: "plan" });

    expect(routed.get(STRONG)!.calls[0]!.reasoningEffort).toBe("high");
  });

  it("applies the default route to a role with no route and to a call with no role", async () => {
    const { bridge, defaultGateway } = setup({
      default: { reasoning_effort: "none", max_tokens: 2000 },
    });

    await bridge.complete({ ...request, role: "classify" });
    await bridge.complete(request);

    for (const call of defaultGateway.calls) {
      expect(call.reasoningEffort).toBe("none");
      expect(call.maxTokens).toBe(2000);
    }
  });

  it("keeps a routed role on the default gateway when no gateway factory was given", async () => {
    const defaultGateway = new RecordingGateway("default");
    const bridge = new LlmClientBridge(defaultGateway, {
      routing: parseModelRouting(JSON.stringify({ plan: { model: STRONG } })),
    });

    await bridge.complete({ ...request, role: "plan" });

    expect(defaultGateway.calls).toHaveLength(1);
  });
});
