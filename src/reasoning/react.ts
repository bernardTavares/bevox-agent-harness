import type { AgentExecutionContext } from "../agents/execution-context.js";
import { estimateTokens } from "../context/tokenizer.js";
import type { ToolDefinition } from "../tools/types.js";

import type {
  AgentResponse,
  Observation,
  Plan,
  ReasoningEngine,
  StepResult,
  ToolExecutor,
  TraceCallback,
} from "./engine.js";
import { resolveFinalAnswer, toAgentResponse } from "./final-answer.js";
import { describeTools } from "./tool-prompt.js";

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

export interface ReactEngineConfig {
  /** Maximum number of think-act-observe iterations. Default: 10. */
  maxSteps?: number;
  /** Tool names that signal the end of execution. Default: ['send-message', 'request-human']. */
  stopTools?: string[];
  /**
   * Token budget for the transcript of previous tool calls injected into each
   * step prompt. The most recent entries are kept; older ones are dropped.
   * Default: 2000.
   */
  historyTokenBudget?: number;
  /** Per-observation cap (characters) before truncation. Default: 4000. */
  maxObservationChars?: number;
}

const DEFAULT_HISTORY_TOKEN_BUDGET = 2_000;
const DEFAULT_MAX_OBSERVATION_CHARS = 4_000;
const MAX_PARAMS_CHARS = 300;
const TRUNCATION_MARKER = " …[truncated]";

/** One past tool call as the model will see it in later step prompts. */
interface TranscriptEntry {
  stepIndex: number;
  text: string;
}

// ---------------------------------------------------------------------------
// Internal message shape for LLM conversation history
// ---------------------------------------------------------------------------

interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

// ---------------------------------------------------------------------------
// ReactEngine
// ---------------------------------------------------------------------------

/**
 * Classic ReAct loop: think → act (tool call) → observe → repeat.
 * The LLM decides which tool to call each iteration.
 * Stops when a stop-tool is called, maxSteps is reached, or LLM returns text.
 */
export class ReactEngine implements ReasoningEngine {
  readonly strategy: AgentResponse["strategy"] = "react";

  private readonly maxSteps: number;
  private readonly stopTools: string[];
  private readonly historyTokenBudget: number;
  private readonly maxObservationChars: number;
  /**
   * Past tool calls of the current run, keyed by stepIndex: a retried step
   * (ReflexionWrapper re-runs the same index) replaces its entry instead of
   * duplicating it. Reset by plan(). Engines are built per execution by the
   * StrategyRouter, so this never spans executions.
   */
  private readonly transcript = new Map<number, TranscriptEntry>();

  constructor(config: ReactEngineConfig = {}) {
    this.maxSteps = config.maxSteps ?? 10;
    this.stopTools = config.stopTools ?? ["send-message", "request-human"];
    this.historyTokenBudget = config.historyTokenBudget ?? DEFAULT_HISTORY_TOKEN_BUDGET;
    this.maxObservationChars = config.maxObservationChars ?? DEFAULT_MAX_OBSERVATION_CHARS;
  }

  // -------------------------------------------------------------------------
  // ReasoningEngine — plan()
  // -------------------------------------------------------------------------

  async plan(input: string, _context: AgentExecutionContext): Promise<Plan> {
    this.transcript.clear();
    return {
      goal: input,
      steps: [{ index: 0, description: "react-loop" }],
      estimatedComplexity: "low",
    };
  }

  // -------------------------------------------------------------------------
  // ReasoningEngine — step()
  // -------------------------------------------------------------------------

  async step(
    plan: Plan,
    stepIndex: number,
    tools: ToolDefinition[],
    context: AgentExecutionContext,
    executeTool: ToolExecutor,
    traceCallback?: TraceCallback,
  ): Promise<StepResult> {
    const startMs = Date.now();

    const model = context.accountConfig?.llmModel ?? "gpt-4o-mini";

    // Build tool-list description for the prompt
    const toolsDescription = describeTools(tools);

    const systemPrompt = this.buildSystemPrompt(plan.goal, toolsDescription);

    // Build conversation: show previously accumulated observations as context
    // (results of earlier tool calls, truncated and within a token budget).
    // The goal is in the system prompt; the LLM must choose a tool or respond.
    const userContent = this.buildUserContent(plan, stepIndex);

    let toolName: string | undefined;
    let toolParams: unknown;
    let toolOutput: unknown;
    let thinkingTrace: string | undefined;
    let errorMessage: string | undefined;

    // a-reasoning-01 — injeta as notas de reflexão (se houver) na doctrine do
    // retry. Sem notas → byte-idêntico (doctrine = systemPrompt puro). A
    // doctrine vira system message LÍDER no LlmClientBridge, então o retry
    // NÃO é mais idêntico ao 1º attempt.
    const reflexionPreamble =
      context.reflexionNotes && context.reflexionNotes.length > 0
        ? `Prior attempt(s) failed. Apply these lessons:\n${context.reflexionNotes
            .map((n, i) => `${i + 1}. ${n}`)
            .join("\n")}\n\n`
        : "";
    const doctrine = reflexionPreamble
      ? `${reflexionPreamble}${context.systemPrompt ?? ""}`
      : context.systemPrompt;

    try {
      const response = await context.llmClient.complete({
        model,
        system: systemPrompt,
        user: userContent,
        responseFormat: { type: "json_object" },
        maxTokens: 1024,
        doctrine,
      });

      // Parse the structured action from the LLM
      const parsed = this.parseAction(response.content);
      thinkingTrace = parsed.thinking;

      if (parsed.toolName) {
        toolName = parsed.toolName;
        toolParams = parsed.toolParams ?? {};

        // Execute via callback
        toolOutput = await executeTool(toolName, toolParams, context);
      } else {
        // LLM returned a plain text answer — treat as final answer
        toolOutput = { text: parsed.text ?? response.content };
      }
    } catch (err) {
      errorMessage = err instanceof Error ? err.message : String(err);
    }

    const result: StepResult = {
      stepIndex,
      success: errorMessage === undefined,
      toolName,
      toolParams,
      toolOutput,
      errorMessage,
      thinkingTrace,
      durationMs: Date.now() - startMs,
    };

    // Record the tool call and its observation so the next steps see it.
    if (result.toolName !== undefined) {
      this.transcript.set(stepIndex, { stepIndex, text: this.formatTranscriptEntry(result) });
    }

    if (traceCallback) {
      const obs = await this.observe(result, context);
      traceCallback({
        engineStrategy: this.strategy,
        stepIndex,
        stepResult: result,
        observation: obs,
        resolvedSystemPrompt: context.systemPrompt,
      });
    }

    // Sprint C.2 — opt-in streaming hook. Failure here MUST NOT propagate.
    if (context.streamCallback) {
      try {
        await context.streamCallback({
          type: "reasoning_step",
          payload: {
            strategy: this.strategy,
            stepIndex,
            summary: (thinkingTrace ?? "").slice(0, 200),
          },
        });
      } catch {
        // streaming is best-effort
      }
    }

    return result;
  }

  // -------------------------------------------------------------------------
  // ReasoningEngine — observe()
  // -------------------------------------------------------------------------

  async observe(stepResult: StepResult, _context: AgentExecutionContext): Promise<Observation> {
    const stopSignal =
      stepResult.toolName !== undefined && this.stopTools.includes(stepResult.toolName);

    const summary = this.summarize(stepResult);

    return {
      stepIndex: stepResult.stepIndex,
      summary,
      success: stepResult.success,
      raw: stepResult,
      stopSignal,
    };
  }

  // -------------------------------------------------------------------------
  // ReasoningEngine — shouldContinue()
  // -------------------------------------------------------------------------

  async shouldContinue(
    observations: Observation[],
    _plan: Plan,
    _context: AgentExecutionContext,
  ): Promise<boolean> {
    if (observations.length === 0) return true;

    const last = observations[observations.length - 1];

    // Stop if a stop-tool was called
    if (last.stopSignal) return false;

    // Stop if max steps reached
    if (observations.length >= this.maxSteps) return false;

    // Stop if last step had no tool call (plain text answer)
    if (!last.raw.toolName) return false;

    return true;
  }

  // -------------------------------------------------------------------------
  // ReasoningEngine — synthesize()
  // -------------------------------------------------------------------------

  async synthesize(
    observations: Observation[],
    _plan: Plan,
    _context: AgentExecutionContext,
  ): Promise<AgentResponse> {
    // The answer is only what the model wrote as a reply (send-message or a
    // final text); see resolveFinalAnswer. An observation summary is never
    // used as the answer: it is the JSON of a tool output or an "[Error]".
    return toAgentResponse(resolveFinalAnswer(observations), observations, {
      strategy: "react",
      escalated: false,
    });
  }

  // -------------------------------------------------------------------------
  // Private helpers
  // -------------------------------------------------------------------------

  private buildSystemPrompt(goal: string, toolsDescription: string): string {
    return `You are an autonomous agent executing the following goal:
${goal}

Available tools:
${toolsDescription}

Respond with a JSON object in one of these two formats:

If you want to call a tool:
{
  "thinking": "<your chain-of-thought>",
  "toolName": "<tool_name>",
  "toolParams": { ... }
}

If you have a final answer (no more tools needed):
{
  "thinking": "<your chain-of-thought>",
  "text": "<your final answer>"
}

Return ONLY the JSON object. No markdown.`;
  }

  private summarize(stepResult: StepResult): string {
    return stepResult.errorMessage
      ? `[Error] ${stepResult.errorMessage}`
      : typeof stepResult.toolOutput === "object"
        ? JSON.stringify(stepResult.toolOutput)
        : String(stepResult.toolOutput ?? "");
  }

  private formatTranscriptEntry(result: StepResult): string {
    const params = truncate(JSON.stringify(result.toolParams ?? {}), MAX_PARAMS_CHARS);
    const observation = truncate(this.summarize(result), this.maxObservationChars);
    return `[step ${result.stepIndex}] ${result.toolName} ${params}\n→ ${observation}`;
  }

  private buildUserContent(_plan: Plan, stepIndex: number): string {
    const header = `Step ${stepIndex}: continue executing the goal. Choose the next action.`;

    const previous = [...this.transcript.values()]
      .filter((e) => e.stepIndex < stepIndex)
      .sort((a, b) => a.stepIndex - b.stepIndex);
    if (previous.length === 0) return header;

    // Keep the most recent entries that fit the budget (always at least one).
    const kept: string[] = [];
    let used = 0;
    for (let i = previous.length - 1; i >= 0; i--) {
      const { text } = previous[i];
      const cost = approxTokens(text);
      if (kept.length > 0 && used + cost > this.historyTokenBudget) break;
      kept.unshift(text);
      used += cost;
    }
    const omitted = previous.length - kept.length;

    return [
      header,
      "",
      "Results of your previous actions (oldest first). Base your next action on them and do not repeat a call whose result is already here:",
      ...(omitted > 0 ? [`(${omitted} earlier step(s) omitted to fit the context budget)`] : []),
      ...kept,
    ].join("\n");
  }

  private parseAction(content: string): {
    thinking?: string;
    toolName?: string;
    toolParams?: unknown;
    text?: string;
  } {
    try {
      const parsed = JSON.parse(content) as Record<string, unknown>;
      return {
        thinking: typeof parsed["thinking"] === "string" ? parsed["thinking"] : undefined,
        toolName: typeof parsed["toolName"] === "string" ? parsed["toolName"] : undefined,
        toolParams: parsed["toolParams"],
        text: typeof parsed["text"] === "string" ? parsed["text"] : undefined,
      };
    } catch {
      // If parse fails, treat entire content as plain text answer
      return { text: content };
    }
  }
}

function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}${TRUNCATION_MARKER}` : text;
}

/**
 * Conservative token estimate: the tokenizer's word-based fallback (used until
 * the BPE encoder loads) badly undercounts JSON, which has few spaces, so take
 * the larger of it and ~4 chars per token.
 */
function approxTokens(text: string): number {
  return Math.max(estimateTokens(text), Math.ceil(text.length / 4));
}

// Export ChatMessage for potential re-use in other engines
export type { ChatMessage };
