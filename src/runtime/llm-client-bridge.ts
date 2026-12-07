import type {
  LlmClient,
  LlmCompletionRequest,
  LlmCompletionResponse,
} from "../agents/execution-context.js";
import { resolveRoute, type ModelRouting } from "../integration/llm/model-routing.js";
import type { LLMGateway, LLMMessage } from "../integration/llm-gateway.js";

export interface LlmClientBridgeOptions {
  /** Routing by call role. Absent or empty: every call goes to the default gateway. */
  routing?: ModelRouting;
  /**
   * Builds the gateway of a routed model. Called at most once per distinct
   * model; the bridge keeps the result for the rest of the execution.
   */
  gatewayFor?: (model: string) => LLMGateway;
}

/**
 * Adapts the decorated LLMGateway to the text-in/text-out LlmClient used by
 * pipeline agents and reasoning engines, and applies the model routing: the
 * role of a call picks the model, the reasoning effort and the output limit.
 * With no routing it behaves as a bridge over a single gateway.
 */
export class LlmClientBridge implements LlmClient {
  private readonly routing: ModelRouting;
  private readonly gatewayFor: ((model: string) => LLMGateway) | undefined;
  private readonly routedGateways = new Map<string, LLMGateway>();

  constructor(
    private readonly defaultGateway: LLMGateway,
    options: LlmClientBridgeOptions = {},
  ) {
    this.routing = options.routing ?? {};
    this.gatewayFor = options.gatewayFor;
  }

  async complete(req: LlmCompletionRequest): Promise<LlmCompletionResponse> {
    const messages: LLMMessage[] = [
      ...(req.doctrine ? [{ role: "system" as const, content: req.doctrine }] : []),
      { role: "system" as const, content: req.system },
      { role: "user" as const, content: req.user },
    ];

    // For json_object format: pass a simple schema hint (no strict schema)
    const responseSchema: Record<string, unknown> | undefined =
      req.responseFormat?.type === "json_object" ? { type: "object" } : undefined;

    const route = resolveRoute(this.routing, req.role);

    const response = await this.gatewayOf(route.model).complete({
      messages,
      responseSchema,
      maxTokens: route.maxTokens ?? req.maxTokens,
      ...(route.reasoningEffort !== undefined ? { reasoningEffort: route.reasoningEffort } : {}),
      ...(req.role !== undefined ? { meta: { purpose: req.role } } : {}),
    });

    return {
      content: response.content ?? "",
      model: response.model,
      promptTokens: response.usage.input_tokens,
      completionTokens: response.usage.output_tokens,
    };
  }

  private gatewayOf(model: string | undefined): LLMGateway {
    if (model === undefined || this.gatewayFor === undefined) return this.defaultGateway;
    let gateway = this.routedGateways.get(model);
    if (!gateway) {
      gateway = this.gatewayFor(model);
      this.routedGateways.set(model, gateway);
    }
    return gateway;
  }
}
