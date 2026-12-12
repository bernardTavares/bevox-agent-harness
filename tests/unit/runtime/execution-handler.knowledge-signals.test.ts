/**
 * What an execution does with what its searches of the knowledge base found:
 * - a match on an item marked sensitive ends the run with a person, on the
 *   automatic consult and on the `search-faq` tool;
 * - a search that found nothing is reported in `/complete` as a gap.
 *
 * The gap's text is customer speech: it is in the `/complete` body and in
 * nothing the logger received and in no `/traces` batch.
 *
 * `buildCompletePayload`, the trace recorder and the `search-faq` tool are the
 * real ones. The callbacks, the model, the engine and the logger are doubles.
 */
import { inspect } from "node:util";

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { Pool } from "pg";

import { createFakeRedis } from "../../fakes/redis.fake.js";
import { FakeLLMGateway } from "../../fakes/llm-gateway.fake.js";

const callbackMock = vi.hoisted(() => ({
  updateStatus: vi.fn(),
  sendComplete: vi.fn(),
  sendTraces: vi.fn(),
  sendStream: vi.fn(),
}));
const gatewayMock = vi.hoisted(() => ({ createLLMGateway: vi.fn() }));
const routerMock = vi.hoisted(() => ({ strategyRouter: { build: vi.fn() } }));
const auditMock = vi.hoisted(() => ({ emitExecutionAudit: vi.fn() }));
const configMock = vi.hoisted(() => ({ traceContent: "summary" as "summary" | "none" }));
const correlationMock = vi.hoisted(() => ({ resolveActive: vi.fn() }));
const workflowMock = vi.hoisted(() => ({ resumeWorkflow: vi.fn() }));
const hooksMock = vi.hoisted(() => ({ runPostExecutionHooks: vi.fn() }));
/** Every line any logger of the process is given, at every level, with its bindings. */
const logMock = vi.hoisted(() => {
  const lines: unknown[][] = [];
  const make = (bindings: unknown[]): Record<string, unknown> => {
    const logger: Record<string, unknown> = { level: "trace", isLevelEnabled: () => true };
    for (const level of ["trace", "debug", "info", "warn", "error", "fatal"]) {
      logger[level] = (...args: unknown[]) => {
        lines.push([level, ...bindings, ...args]);
      };
    }
    logger["child"] = (extra: unknown) => make([...bindings, extra]);
    return logger;
  };
  return { lines, make };
});

vi.mock("pino", () => {
  const pino = () => logMock.make([]);
  return { default: pino, pino };
});
vi.mock("../../../src/integration/bevox-callback.js", async () => {
  const actual = await vi.importActual<typeof import("../../../src/integration/bevox-callback.js")>(
    "../../../src/integration/bevox-callback.js",
  );
  return { ...actual, ...callbackMock };
});
vi.mock("../../../src/integration/llm-gateway.js", async () => {
  const actual = await vi.importActual<typeof import("../../../src/integration/llm-gateway.js")>(
    "../../../src/integration/llm-gateway.js",
  );
  return { ...actual, createLLMGateway: gatewayMock.createLLMGateway };
});
vi.mock("../../../src/reasoning/strategy-router.js", () => ({
  strategyRouter: routerMock.strategyRouter,
}));
vi.mock("../../../src/security/execution-audit.js", async () => {
  const actual = await vi.importActual<typeof import("../../../src/security/execution-audit.js")>(
    "../../../src/security/execution-audit.js",
  );
  return { ...actual, emitExecutionAudit: auditMock.emitExecutionAudit };
});
vi.mock("../../../src/config/harness-config.js", async () => {
  const actual = await vi.importActual<typeof import("../../../src/config/harness-config.js")>(
    "../../../src/config/harness-config.js",
  );
  return {
    ...actual,
    getHarnessConfig: () => ({
      ...actual.getHarnessConfig(),
      harness: { ...actual.getHarnessConfig().harness, traceContent: configMock.traceContent },
    }),
  };
});
vi.mock("../../../src/workflow/correlation-store.js", async () => {
  const actual = await vi.importActual<typeof import("../../../src/workflow/correlation-store.js")>(
    "../../../src/workflow/correlation-store.js",
  );
  return {
    ...actual,
    CorrelationStore: vi.fn().mockImplementation(function () {
      return correlationMock;
    }),
  };
});

vi.mock("../../../src/workflow/engine.js", async () => {
  const actual = await vi.importActual<typeof import("../../../src/workflow/engine.js")>(
    "../../../src/workflow/engine.js",
  );
  return { ...actual, resumeWorkflow: workflowMock.resumeWorkflow };
});
vi.mock("../../../src/runtime/hooks/runner.js", () => ({
  runPostExecutionHooks: hooksMock.runPostExecutionHooks,
}));

import type { CompletePayload, TraceEntry } from "../../../src/integration/bevox-callback.js";
import { handleExecution, type ExecutionContext } from "../../../src/runtime/execution-handler.js";
import { AgentRegistry } from "../../../src/agents/registry.js";
import { UnifiedToolRegistry } from "../../../src/tools/unified-registry.js";
import { WorkflowRegistry } from "../../../src/workflow/registry.js";
import { createAgentRouter } from "../../../src/runtime/agent-router.js";
import { BaseAgent } from "../../../src/agents/base-agent.js";
import type { AgentResult } from "../../../src/agents/types.js";
import type { AgentExecutionContext } from "../../../src/agents/execution-context.js";
import type { ToolCategory, ToolDefinition, ToolResult } from "../../../src/tools/types.js";
import type { ToolExecutor, TraceCallback } from "../../../src/reasoning/engine.js";
import { resetRetrieverForTests, setRetriever } from "../../../src/rag/registry.js";
import type { RetrievedChunk } from "../../../src/rag/types.js";
import { execute as searchFaq } from "../../../src/skills-builtin/knowledge/search-faq/search-faq.impl.js";

// ---------------------------------------------------------------------------
// Texts. Each one is distinct, so a leak names what leaked.
// ---------------------------------------------------------------------------

/** In the customer's message: it becomes the text the automatic consult searches. */
const MARKER_CUSTOMER = "MARKER-CUSTOMER-7731";
/** In the query the model writes for the tool. */
const MARKER_TOOL_QUERY = "MARKER-TOOL-QUERY-4409";
/** The content and the title of the item marked sensitive. */
const MARKER_SECRET = "MARKER-SECRET-CONTENT-5512";
const MARKER_SECRET_TITLE = "MARKER-SECRET-TITLE-5512";
/** What the agent would have answered. */
const MARKER_ANSWER = "MARKER-ANSWER-9920";

const CUSTOMER_MESSAGE = `do you ship abroad? ${MARKER_CUSTOMER}`;
const TOOL_QUERY = `shipping abroad ${MARKER_TOOL_QUERY}`;

const EXECUTION_ID = "11111111-1111-4111-8111-111111111111";
const TOKEN = "test-token-for-knowledge-signals-01";
const ORGANIZATION = "018f3a2b-7c4d-7e1f-9a2b-3c4d5e6f7a8b";

/** Metadata as the indexer writes it for a FAQ item. */
function itemMetadata(sensitive: boolean) {
  return {
    item_id: "018f3a2b-7c4d-7e1f-9a2b-3c4d5e6f7a01",
    version_id: "018f3a2b-7c4d-7e1f-9a2b-3c4d5e6f7a02",
    sensitive,
    category: null,
  };
}
const SENSITIVE_CHUNK: RetrievedChunk = {
  chunkId: 21,
  documentId: 9,
  content: `Refunds above the limit. ${MARKER_SECRET}`,
  score: 0.8,
  source: "faq",
  title: MARKER_SECRET_TITLE,
  metadata: itemMetadata(true),
};
const OPEN_CHUNK: RetrievedChunk = {
  chunkId: 7,
  documentId: 3,
  content: "We open at 10am, Monday to Saturday.",
  score: 0.9,
  source: "faq",
  title: "Opening hours",
  metadata: itemMetadata(false),
};

// ---------------------------------------------------------------------------
// Payloads
// ---------------------------------------------------------------------------

function payload(over: Record<string, unknown> = {}) {
  return {
    execution_id: EXECUTION_ID,
    execution_token: TOKEN,
    organization_id: ORGANIZATION,
    messages: [{ role: "user", content: CUSTOMER_MESSAGE }],
    agent_config: { system_prompt: "You are the assistant." },
    ...over,
  };
}

type OnNoMatch = "handoff" | "answer";

/** A dispatch whose agent profile consults the knowledge base by itself. */
function withAutoProfile(onNoMatch: OnNoMatch, over: Record<string, unknown> = {}) {
  return payload({
    agent_config: {
      system_prompt: "organization prompt",
      agents: {
        attendant: {
          system_prompt: "You are the assistant.",
          tools: ["search-faq", "create-appointment"],
          knowledge: { mode: "auto", intents: ["question"], on_no_match: onNoMatch },
        },
      },
      routing: { default: "attendant" },
    },
    ...over,
  });
}

// ---------------------------------------------------------------------------
// Agents, tools and the engine
// ---------------------------------------------------------------------------

class StubAnalyzer extends BaseAgent {
  constructor() {
    super({
      name: "message-analyzer",
      type: "pipeline",
      description: "t",
      reasoning: { default: "direct" },
      permissions: { required: [], denied: [] },
    });
  }
  async execute(): Promise<AgentResult> {
    return {
      success: true,
      output: {
        intent: "question",
        sentiment: "positive",
        sentimentConfidence: 0.9,
        topics: [],
        urgency: "medium",
      },
    };
  }
}

class StubScheduler extends BaseAgent {
  constructor() {
    super({
      name: "scheduler",
      type: "surface",
      description: "t",
      reasoning: { default: "react" },
      permissions: { required: [], denied: [] },
    });
  }
  async execute(): Promise<AgentResult> {
    return { success: true, output: "ok" };
  }
}

function tool(
  name: string,
  category: ToolCategory,
  execute: ToolDefinition["execute"],
): ToolDefinition {
  return {
    name,
    description: `${name} (test)`,
    category,
    agentType: "surface",
    parameters: { type: "object", properties: {} },
    execute,
  };
}

const PROPOSAL = {
  action: "create-appointment",
  params: { date: "2026-06-10", start_time: "10:00" },
  idempotency_key: "proposal-key-1",
};

/** The `execute` of the two tools that act: called or not is what the tests look at. */
const createAppointmentExecute = vi.fn<ToolDefinition["execute"]>();
const sendMessageExecute = vi.fn<ToolDefinition["execute"]>();

interface Script {
  tools?: Array<{ name: string; params: unknown }>;
  /** Run the tools of the step at the same time, as a ReWOO batch does. */
  parallel?: boolean;
  outcome?: "answer" | "handoff" | "none";
  handoffReason?: string;
  stepThrows?: Error;
}

/** What the engine was built for and what its tools gave it back. */
const seen: { built: number; toolOutputs: unknown[]; signalsShared: boolean[] } = {
  built: 0,
  toolOutputs: [],
  signalsShared: [],
};

function scriptedEngine(script: Script) {
  let stepped = false;
  return {
    strategy: "react" as const,
    async plan() {
      return { goal: "g", steps: [], estimatedComplexity: "low" as const };
    },
    async step(
      _plan: unknown,
      stepIndex: number,
      _tools: unknown,
      context: AgentExecutionContext,
      executeTool: ToolExecutor,
      traceCallback?: TraceCallback,
    ) {
      stepped = true;
      if (script.stepThrows) throw script.stepThrows;
      let toolOutput: unknown;
      if (script.parallel) {
        const outputs = await Promise.all(
          (script.tools ?? []).map((call) => executeTool(call.name, call.params, context)),
        );
        seen.toolOutputs.push(...outputs);
        toolOutput = outputs.at(-1);
      } else {
        for (const call of script.tools ?? []) {
          // A copy of the context, as the reflexion wrapper makes on a retry:
          // the signals must be the same object.
          const copy = { ...context };
          seen.signalsShared.push(copy.knowledgeSignals === context.knowledgeSignals);
          toolOutput = await executeTool(call.name, call.params, copy);
          seen.toolOutputs.push(toolOutput);
        }
      }
      const stepResult = {
        stepIndex,
        success: true,
        toolName: script.tools?.at(-1)?.name,
        toolOutput,
        durationMs: 1,
      };
      traceCallback?.({
        engineStrategy: "react",
        stepIndex,
        stepResult,
        observation: { stepIndex, summary: "s", success: true, raw: stepResult, stopSignal: true },
        resolvedSystemPrompt: context.systemPrompt,
      });
      return stepResult;
    },
    async observe(stepResult: { stepIndex: number }) {
      return {
        stepIndex: stepResult.stepIndex,
        summary: "s",
        success: true,
        raw: stepResult,
        stopSignal: true,
      };
    },
    async shouldContinue() {
      return !stepped;
    },
    async synthesize() {
      return {
        answer: MARKER_ANSWER,
        observations: [],
        totalSteps: 1,
        strategy: "react" as const,
        escalated: false,
        retriesUsed: 0,
        outcome: script.outcome ?? "answer",
        ...(script.handoffReason ? { handoffReason: script.handoffReason } : {}),
      };
    },
  };
}

function engineRuns(script: Script): void {
  routerMock.strategyRouter.build.mockImplementation(() => {
    seen.built += 1;
    return scriptedEngine(script);
  });
}

// ---------------------------------------------------------------------------
// What left the process
// ---------------------------------------------------------------------------

function completeCall(): { body: CompletePayload; key: string } {
  expect(callbackMock.sendComplete).toHaveBeenCalledTimes(1);
  const call = callbackMock.sendComplete.mock.calls[0] as unknown[];
  return { body: call[2] as CompletePayload, key: call[3] as string };
}

/** Every entry passed to sendTraces, once the background sends have happened. */
async function sentEntries(): Promise<TraceEntry[]> {
  await vi.waitFor(() => expect(callbackMock.sendTraces).toHaveBeenCalled());
  await new Promise((resolve) => setTimeout(resolve, 0));
  return callbackMock.sendTraces.mock.calls.flatMap((call) => call[2] as TraceEntry[]);
}

/** Everything every logger received, as text. */
function loggedText(): string {
  return inspect(logMock.lines, {
    depth: 12,
    maxStringLength: null,
    maxArrayLength: null,
    breakLength: Infinity,
  });
}

/** Everything sent to the backend except the `/complete` body, as text. */
async function sentOutsideCompleteText(): Promise<string> {
  const entries = await sentEntries();
  return JSON.stringify({
    traces: entries,
    status: callbackMock.updateStatus.mock.calls,
    stream: callbackMock.sendStream.mock.calls,
    // The arguments of /complete other than its body: id, token, key.
    complete: callbackMock.sendComplete.mock.calls.map((call) => [call[0], call[1], call[3]]),
  });
}

describe("handleExecution: sensitive items and searches that find nothing", () => {
  let redis: ReturnType<typeof createFakeRedis>;
  let db: Pool;
  let agentRegistry: AgentRegistry;
  let toolRegistry: UnifiedToolRegistry;

  beforeEach(async () => {
    for (const fn of Object.values(callbackMock)) fn.mockReset();
    callbackMock.updateStatus.mockResolvedValue(undefined);
    callbackMock.sendComplete.mockResolvedValue(undefined);
    callbackMock.sendStream.mockResolvedValue(undefined);
    callbackMock.sendTraces.mockResolvedValue({ accepted: 0, rejected: 0 });
    auditMock.emitExecutionAudit.mockReset();
    configMock.traceContent = "summary";
    correlationMock.resolveActive.mockReset();
    correlationMock.resolveActive.mockResolvedValue(null);
    workflowMock.resumeWorkflow.mockReset();
    workflowMock.resumeWorkflow.mockResolvedValue(undefined);
    hooksMock.runPostExecutionHooks.mockReset();
    hooksMock.runPostExecutionHooks.mockResolvedValue(undefined);
    logMock.lines.length = 0;
    seen.built = 0;
    seen.toolOutputs = [];
    seen.signalsShared = [];

    gatewayMock.createLLMGateway.mockReset();
    gatewayMock.createLLMGateway.mockImplementation(() => new FakeLLMGateway());
    routerMock.strategyRouter.build.mockReset();
    engineRuns({});

    redis = createFakeRedis();
    await redis.flushall();
    db = { query: vi.fn().mockResolvedValue({ rows: [] }), connect: vi.fn() } as unknown as Pool;

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (AgentRegistry as any).instance = undefined;
    UnifiedToolRegistry.resetForTests();
    WorkflowRegistry.resetForTests();
    agentRegistry = AgentRegistry.getInstance();
    toolRegistry = UnifiedToolRegistry.getInstance();
    // The real tool.
    toolRegistry.registerToolDefinition(tool("search-faq", "knowledge", searchFaq));
    // A mutation tool. By default it answers as in a draft mode: it proposes
    // instead of acting.
    createAppointmentExecute.mockReset();
    createAppointmentExecute.mockImplementation(
      async (): Promise<ToolResult> => ({ success: true, data: { proposal: PROPOSAL } }),
    );
    toolRegistry.registerToolDefinition(
      tool("create-appointment", "calendar", (params, context) =>
        createAppointmentExecute(params, context),
      ),
    );
    // The tool whose message is the answer to the customer.
    sendMessageExecute.mockReset();
    sendMessageExecute.mockImplementation(
      async (): Promise<ToolResult> => ({
        success: true,
        data: { sent: true, message: MARKER_ANSWER },
      }),
    );
    toolRegistry.registerToolDefinition(
      tool("send-message", "messaging", (params, context) => sendMessageExecute(params, context)),
    );
    agentRegistry.register(new StubAnalyzer());
    resetRetrieverForTests();
  });

  afterEach(() => {
    resetRetrieverForTests();
  });

  function ctx(): ExecutionContext {
    return { db, redis, agentRegistry, toolRegistry, agentRouter: createAgentRouter() };
  }

  function retrieverReturns(chunks: RetrievedChunk[]) {
    const retrieve = vi.fn().mockResolvedValue(chunks);
    setRetriever({ retrieve });
    return retrieve;
  }

  // -------------------------------------------------------------------------
  // The automatic consult
  // -------------------------------------------------------------------------

  describe("the automatic consult matches a sensitive item", () => {
    it.each<OnNoMatch>(["handoff", "answer"])(
      "ends with a person without running the agent, whatever on_no_match says (%s)",
      async (onNoMatch) => {
        retrieverReturns([OPEN_CHUNK, SENSITIVE_CHUNK]);

        await handleExecution(withAutoProfile(onNoMatch), ctx());

        expect(seen.built).toBe(0);
        expect(completeCall().body).toEqual({
          response_text: "",
          sentiment: "positive",
          strategy: "request-human",
          usage: { prompt_tokens: 0, completion_tokens: 0 },
          handoff_reason: "sensitive_topic",
        });
      },
    );

    it("completes as the no-match handoff does: same shape, same idempotency key", async () => {
      retrieverReturns([SENSITIVE_CHUNK]);
      await handleExecution(withAutoProfile("handoff"), ctx());
      const sensitive = completeCall();

      callbackMock.sendComplete.mockClear();
      await redis.flushall();
      retrieverReturns([]);
      await handleExecution(withAutoProfile("handoff"), ctx());
      const noMatch = completeCall();

      expect(sensitive.key).toBe(noMatch.key);
      const { knowledge_gaps: gaps, ...noMatchBody } = noMatch.body;
      expect(gaps).toHaveLength(1);
      expect(sensitive.body).toEqual({ ...noMatchBody, handoff_reason: "sensitive_topic" });
    });

    it("audits the handoff as an escalation before the /complete callback", async () => {
      retrieverReturns([SENSITIVE_CHUNK]);

      await handleExecution(withAutoProfile("answer"), ctx());

      expect(auditMock.emitExecutionAudit).toHaveBeenCalledTimes(1);
      expect(auditMock.emitExecutionAudit).toHaveBeenCalledWith({
        executionId: EXECUTION_ID,
        organizationId: ORGANIZATION,
        agentName: "attendant",
        toolName: "request-human",
        actionType: "escalation",
        actionDetails: {
          escalation_reason: "sensitive_topic",
          path: "main",
          strategy: "request-human",
          intent: "question",
          profile: "attendant",
        },
        result: "pending_approval",
      });
      const audited = auditMock.emitExecutionAudit.mock.invocationCallOrder[0] ?? Infinity;
      const completed = callbackMock.sendComplete.mock.invocationCallOrder[0] ?? -Infinity;
      expect(audited).toBeLessThan(completed);
    });

    it("traces the consult with the sensitive sources by ids and score, then the outcome", async () => {
      retrieverReturns([OPEN_CHUNK, SENSITIVE_CHUNK]);

      await handleExecution(withAutoProfile("answer"), ctx());
      const entries = await sentEntries();

      expect(entries.map((e) => e.type)).toEqual(["classification", "retrieval", "outcome"]);
      expect(entries[1]).toMatchObject({
        name: "knowledge",
        content: "status: sensitive; excerpts used: 0; sensitive sources: 1",
        output: {
          status: "sensitive",
          excerpts: 0,
          sources: [{ document_id: 9, chunk_id: 21, score: 0.8 }],
        },
      });
      expect(entries[2]).toMatchObject({
        name: "request-human",
        content: "request-human: sensitive_topic",
      });
    });

    it("lets no text of the item into the /complete body, a log line or a trace step", async () => {
      retrieverReturns([SENSITIVE_CHUNK]);

      await handleExecution(withAutoProfile("answer"), ctx());

      const everything = [
        JSON.stringify(completeCall().body),
        await sentOutsideCompleteText(),
        loggedText(),
      ].join("\n");
      expect(everything).not.toContain(MARKER_SECRET);
      expect(everything).not.toContain(MARKER_SECRET_TITLE);
      // The log line of the profile names the source by its ids.
      expect(loggedText()).toContain("knowledge: 'sensitive'");
      expect(loggedText()).toContain("document_id: 9");
    });

    it("does not count a sensitive chunk below the cut: the agent runs", async () => {
      retrieverReturns([OPEN_CHUNK, { ...SENSITIVE_CHUNK, score: 0.2 }]);

      await handleExecution(withAutoProfile("handoff"), ctx());

      expect(seen.built).toBe(1);
      expect(completeCall().body).toMatchObject({
        response_text: MARKER_ANSWER,
        strategy: "react",
      });
      expect(auditMock.emitExecutionAudit).not.toHaveBeenCalled();
    });
  });

  describe("the automatic consult finds nothing", () => {
    const AUTO_GAP = { mode: "auto", query: CUSTOMER_MESSAGE, best_score: null };

    it("reports the gap with the no-match handoff (on_no_match: handoff)", async () => {
      retrieverReturns([]);

      await handleExecution(withAutoProfile("handoff"), ctx());

      expect(seen.built).toBe(0);
      expect(completeCall().body).toEqual({
        response_text: "",
        sentiment: "positive",
        strategy: "request-human",
        usage: { prompt_tokens: 0, completion_tokens: 0 },
        handoff_reason: "no_knowledge_match",
        knowledge_gaps: [AUTO_GAP],
      });
    });

    it("reports the gap with the agent's answer (on_no_match: answer)", async () => {
      retrieverReturns([]);

      await handleExecution(withAutoProfile("answer"), ctx());

      expect(seen.built).toBe(1);
      const { body } = completeCall();
      expect(body.response_text).toBe(MARKER_ANSWER);
      expect(body.strategy).toBe("react");
      expect(body.knowledge_gaps).toEqual([AUTO_GAP]);
      expect(body).not.toHaveProperty("handoff_reason");
    });

    it("reports the text the consult itself searched: the customer turns still unanswered, cut", async () => {
      const retrieve = retrieverReturns([]);
      const long = "x".repeat(1500);

      await handleExecution(
        withAutoProfile("answer", {
          messages: [
            { role: "user", content: "hello" },
            { role: "assistant", content: "Hi! How can I help?" },
            { role: "user", content: "do you ship abroad?" },
            { role: "user", content: long },
          ],
        }),
        ctx(),
      );

      const searched = (retrieve.mock.calls[0]?.[0] as { query: string }).query;
      expect(searched).toHaveLength(1000);
      expect(searched.startsWith("do you ship abroad?\nxxx")).toBe(true);
      expect(completeCall().body.knowledge_gaps).toEqual([
        { mode: "auto", query: searched, best_score: null },
      ]);
    });

    it.each<OnNoMatch>(["handoff", "answer"])(
      "records nothing when the consult could not run (%s)",
      async (onNoMatch) => {
        // No retriever wired: the consult is unavailable.
        await handleExecution(withAutoProfile(onNoMatch), ctx());

        expect(completeCall().body).not.toHaveProperty("knowledge_gaps");
      },
    );

    it("records nothing when the consult found excerpts", async () => {
      retrieverReturns([OPEN_CHUNK]);

      await handleExecution(withAutoProfile("handoff"), ctx());

      const { body } = completeCall();
      expect(body.response_text).toBe(MARKER_ANSWER);
      expect(body).not.toHaveProperty("knowledge_gaps");
    });
  });

  // -------------------------------------------------------------------------
  // The search-faq tool
  // -------------------------------------------------------------------------

  describe("the search-faq tool matches a sensitive item", () => {
    beforeEach(() => {
      agentRegistry.register(new StubScheduler());
      retrieverReturns([OPEN_CHUNK, SENSITIVE_CHUNK]);
    });

    it("gives the model no content and swaps the agent's answer for a person", async () => {
      engineRuns({ tools: [{ name: "search-faq", params: { query: TOOL_QUERY } }] });

      await handleExecution(payload(), ctx());

      expect(seen.toolOutputs).toEqual([
        {
          success: true,
          data: { schema_version: 2, degraded: false, sensitive: true, results: [] },
        },
      ]);
      const { body } = completeCall();
      expect(body).toEqual({
        response_text: "",
        sentiment: "positive",
        strategy: "request-human",
        usage: { prompt_tokens: 0, completion_tokens: 0 },
        handoff_reason: "sensitive_topic",
      });
      expect(JSON.stringify(body)).not.toContain(MARKER_ANSWER);
    });

    it("reaches the tool through a copy of the context: the signals are shared by reference", async () => {
      engineRuns({ tools: [{ name: "search-faq", params: { query: TOOL_QUERY } }] });

      await handleExecution(payload(), ctx());

      expect(seen.signalsShared).toEqual([true]);
      expect(completeCall().body.handoff_reason).toBe("sensitive_topic");
    });

    it("uses the request-human idempotency key, not the one of an answer", async () => {
      engineRuns({ tools: [{ name: "search-faq", params: { query: TOOL_QUERY } }] });
      await handleExecution(payload(), ctx());
      const sensitive = completeCall();

      callbackMock.sendComplete.mockClear();
      await redis.flushall();
      engineRuns({ outcome: "handoff", handoffReason: "the customer asked for a person" });
      await handleExecution(payload(), ctx());
      const agentHandoff = completeCall();

      callbackMock.sendComplete.mockClear();
      await redis.flushall();
      engineRuns({});
      await handleExecution(payload(), ctx());
      const answer = completeCall();

      expect(sensitive.key).toBe(agentHandoff.key);
      expect(sensitive.key).not.toBe(answer.key);
    });

    it("drops the proposals captured in a draft mode", async () => {
      // Control: without the sensitive match the proposal leaves in /complete.
      retrieverReturns([OPEN_CHUNK]);
      engineRuns({
        tools: [
          { name: "create-appointment", params: {} },
          { name: "search-faq", params: { query: TOOL_QUERY } },
        ],
      });
      await handleExecution(payload({ execution_mode: "copilot" }), ctx());
      expect(completeCall().body.proposals).toEqual([PROPOSAL]);

      callbackMock.sendComplete.mockClear();
      await redis.flushall();
      retrieverReturns([SENSITIVE_CHUNK]);
      await handleExecution(payload({ execution_mode: "copilot" }), ctx());

      const { body } = completeCall();
      expect(body).not.toHaveProperty("proposals");
      expect(body).toMatchObject({
        response_text: "",
        strategy: "request-human",
        handoff_reason: "sensitive_topic",
      });
    });

    it.each([
      ["asked for a person with its own reason", { outcome: "handoff", handoffReason: "refund" }],
      ["produced nothing usable", { outcome: "none" }],
    ] as Array<[string, Script]>)(
      "ends with a person and the fixed reason when the agent %s",
      async (_label, script) => {
        engineRuns({ ...script, tools: [{ name: "search-faq", params: { query: TOOL_QUERY } }] });

        await handleExecution(payload(), ctx());

        expect(completeCall().body).toMatchObject({
          response_text: "",
          strategy: "request-human",
          handoff_reason: "sensitive_topic",
        });
      },
    );

    it("audits the handoff as an escalation before the /complete callback", async () => {
      engineRuns({ tools: [{ name: "search-faq", params: { query: TOOL_QUERY } }] });

      await handleExecution(payload(), ctx());

      expect(auditMock.emitExecutionAudit).toHaveBeenCalledTimes(1);
      expect(auditMock.emitExecutionAudit).toHaveBeenCalledWith({
        executionId: EXECUTION_ID,
        organizationId: ORGANIZATION,
        agentName: "scheduler",
        toolName: "request-human",
        actionType: "escalation",
        actionDetails: {
          escalation_reason: "sensitive_topic",
          path: "main",
          strategy: "request-human",
          intent: "question",
        },
        result: "pending_approval",
      });
      const audited = auditMock.emitExecutionAudit.mock.invocationCallOrder[0] ?? Infinity;
      const completed = callbackMock.sendComplete.mock.invocationCallOrder[0] ?? -Infinity;
      expect(audited).toBeLessThan(completed);
    });

    it("names the profile in the audit when the agent is a profile", async () => {
      engineRuns({ tools: [{ name: "search-faq", params: { query: TOOL_QUERY } }] });

      await handleExecution(
        payload({
          agent_config: {
            system_prompt: "organization prompt",
            agents: {
              attendant: {
                system_prompt: "You are the assistant.",
                tools: ["search-faq"],
                knowledge: { mode: "tool" },
              },
            },
            routing: { default: "attendant" },
          },
        }),
        ctx(),
      );

      expect(auditMock.emitExecutionAudit).toHaveBeenCalledWith(
        expect.objectContaining({
          agentName: "attendant",
          actionDetails: expect.objectContaining({
            escalation_reason: "sensitive_topic",
            profile: "attendant",
          }),
        }),
      );
    });

    it("traces the outcome as request-human with the fixed reason, and no text of the item", async () => {
      engineRuns({ tools: [{ name: "search-faq", params: { query: TOOL_QUERY } }] });

      await handleExecution(payload(), ctx());
      const entries = await sentEntries();

      expect(entries.map((e) => e.type)).toEqual([
        "classification",
        "tool_call",
        "observation",
        "outcome",
      ]);
      expect(entries[1]).toMatchObject({
        name: "search-faq",
        content: "ok",
        output: { schema_version: 2, degraded: false, sensitive: true, results: [] },
      });
      expect(entries[3]).toMatchObject({
        name: "request-human",
        content: "request-human: sensitive_topic",
      });
      const everything = [await sentOutsideCompleteText(), loggedText()].join("\n");
      expect(everything).not.toContain(MARKER_SECRET);
      expect(everything).not.toContain(MARKER_SECRET_TITLE);
      expect(everything).not.toContain("We open at 10am");
    });

    it("gives the post-execution hooks what was sent, not the answer that was dropped", async () => {
      engineRuns({ tools: [{ name: "search-faq", params: { query: TOOL_QUERY } }] });
      await handleExecution(payload(), ctx());

      const input = hooksMock.runPostExecutionHooks.mock.calls[0]?.[1] as {
        finalResponse: string;
      };
      expect(input.finalResponse).toBe("");

      // Control: an ordinary answer reaches the hooks as it was sent.
      hooksMock.runPostExecutionHooks.mockClear();
      callbackMock.sendComplete.mockClear();
      await redis.flushall();
      retrieverReturns([OPEN_CHUNK]);
      await handleExecution(payload(), ctx());
      const control = hooksMock.runPostExecutionHooks.mock.calls[0]?.[1] as {
        finalResponse: string;
      };
      expect(control.finalResponse).toBe(MARKER_ANSWER);
    });

    it("does not audit or change an answer when no search matched a sensitive item", async () => {
      retrieverReturns([OPEN_CHUNK]);
      engineRuns({ tools: [{ name: "search-faq", params: { query: TOOL_QUERY } }] });

      await handleExecution(payload(), ctx());
      const entries = await sentEntries();

      expect(completeCall().body).toEqual({
        response_text: MARKER_ANSWER,
        sentiment: "positive",
        strategy: "react",
        usage: { prompt_tokens: 0, completion_tokens: 0 },
      });
      expect(auditMock.emitExecutionAudit).not.toHaveBeenCalled();
      expect(entries.at(-1)).toMatchObject({ type: "outcome", name: "react", content: "react" });
    });
  });

  describe("nothing runs after the search-faq tool matched a sensitive item", () => {
    /** What a tool call gets back once the conversation is going to a person. */
    const REFUSED = {
      success: false,
      error: "This conversation is being handed to a person.",
      errorCode: "SENSITIVE_HANDOFF",
    };
    const SEARCH = { name: "search-faq", params: { query: TOOL_QUERY } };
    const SEND = { name: "send-message", params: { message: MARKER_ANSWER } };
    const BOOK = { name: "create-appointment", params: { date: "2026-06-10" } };
    const SENSITIVE_HANDOFF = {
      response_text: "",
      sentiment: "positive",
      strategy: "request-human",
      usage: { prompt_tokens: 0, completion_tokens: 0 },
      handoff_reason: "sensitive_topic",
    };

    beforeEach(() => {
      agentRegistry.register(new StubScheduler());
      retrieverReturns([SENSITIVE_CHUNK]);
      // The mode in which a mutation acts: the tool answers as executed.
      createAppointmentExecute.mockImplementation(
        async (): Promise<ToolResult> => ({ success: true, data: { appointment_id: "apt-1" } }),
      );
    });

    function autonomous() {
      return payload({ execution_mode: "autonomous_supervised" });
    }

    it("does not execute a send-message or a calendar mutation that follows (autonomous_supervised)", async () => {
      engineRuns({ tools: [SEARCH, SEND, BOOK] });

      await handleExecution(autonomous(), ctx());

      expect(sendMessageExecute).not.toHaveBeenCalled();
      expect(createAppointmentExecute).not.toHaveBeenCalled();
      expect(seen.toolOutputs.slice(1)).toEqual([REFUSED, REFUSED]);
      expect(completeCall().body).toEqual(SENSITIVE_HANDOFF);
    });

    it("does not execute them when they run in the same batch as the search (a ReWOO-style step)", async () => {
      engineRuns({ tools: [SEARCH, SEND, BOOK], parallel: true });

      await handleExecution(autonomous(), ctx());

      expect(sendMessageExecute).not.toHaveBeenCalled();
      expect(createAppointmentExecute).not.toHaveBeenCalled();
      expect(seen.toolOutputs.slice(1)).toEqual([REFUSED, REFUSED]);
      expect(completeCall().body).toEqual(SENSITIVE_HANDOFF);
    });

    it("does not run a second search either", async () => {
      const retrieve = retrieverReturns([SENSITIVE_CHUNK]);
      engineRuns({ tools: [SEARCH, { name: "search-faq", params: { query: "another one" } }] });

      await handleExecution(autonomous(), ctx());

      expect(retrieve).toHaveBeenCalledTimes(1);
      expect(seen.toolOutputs[1]).toEqual(REFUSED);
    });

    it("refuses a tool that does not exist the same way", async () => {
      engineRuns({ tools: [SEARCH, { name: "no-such-tool", params: { text: MARKER_ANSWER } }] });

      await handleExecution(autonomous(), ctx());

      expect(seen.toolOutputs[1]).toEqual(REFUSED);
    });

    it("traces a refused call as a tool that did not run, keeping no text of a message", async () => {
      engineRuns({ tools: [SEARCH, SEND, BOOK] });

      await handleExecution(autonomous(), ctx());
      const entries = await sentEntries();

      const calls = entries.filter((e) => e.type === "tool_call");
      expect(calls.map((e) => [e.name, e.content, e.is_error])).toEqual([
        ["search-faq", "ok", false],
        ["send-message", "sensitive handoff", true],
        ["create-appointment", "sensitive handoff", true],
      ]);
      expect(calls[1]).toMatchObject({
        duration_ms: 0,
        input: { message: `[text: ${MARKER_ANSWER.length} chars]` },
        output: { error: "[text: 46 chars]" },
      });
      expect(calls[2]).toMatchObject({
        duration_ms: 0,
        input: { date: "2026-06-10" },
        output: { error: "This conversation is being handed to a person." },
      });
      expect(JSON.stringify(entries)).not.toContain(MARKER_ANSWER);
      expect(entries.at(-1)).toMatchObject({
        type: "outcome",
        content: "request-human: sensitive_topic",
      });
    });

    it("audits no mutation and no message for a refused call: only the handoff", async () => {
      engineRuns({ tools: [SEARCH, SEND, BOOK] });

      await handleExecution(autonomous(), ctx());

      const audits = auditMock.emitExecutionAudit.mock.calls.map(
        ([entry]) => entry as { toolName: string; actionType: string },
      );
      expect(audits.map((a) => [a.toolName, a.actionType])).toEqual([
        ["request-human", "escalation"],
      ]);
    });

    it("leaves what ran before the match as it is: executed and audited", async () => {
      engineRuns({ tools: [BOOK, SEARCH, BOOK] });

      await handleExecution(autonomous(), ctx());

      expect(createAppointmentExecute).toHaveBeenCalledTimes(1);
      expect(seen.toolOutputs).toEqual([
        { success: true, data: { appointment_id: "apt-1" } },
        {
          success: true,
          data: { schema_version: 2, degraded: false, sensitive: true, results: [] },
        },
        REFUSED,
      ]);
      const audits = auditMock.emitExecutionAudit.mock.calls.map(
        ([entry]) => entry as { toolName: string; actionType: string; result: string },
      );
      expect(audits.map((a) => [a.toolName, a.actionType, a.result])).toEqual([
        ["create-appointment", "mutation_execution", "success"],
        ["request-human", "escalation", "pending_approval"],
      ]);
      expect(completeCall().body).toEqual(SENSITIVE_HANDOFF);
    });

    it("drops a proposal hoisted before the match and hoists none after it (draft mode)", async () => {
      createAppointmentExecute.mockImplementation(
        async (): Promise<ToolResult> => ({ success: true, data: { proposal: PROPOSAL } }),
      );
      engineRuns({ tools: [BOOK, SEARCH, BOOK] });

      await handleExecution(payload({ execution_mode: "copilot" }), ctx());

      expect(createAppointmentExecute).toHaveBeenCalledTimes(1);
      expect(completeCall().body).toEqual(SENSITIVE_HANDOFF);
    });

    it("logs the refusal by the tool's name only", async () => {
      engineRuns({ tools: [SEARCH, SEND] });

      await handleExecution(autonomous(), ctx());

      expect(loggedText()).toContain("toolName: 'send-message'");
      expect(loggedText()).not.toContain(MARKER_ANSWER);
      expect(loggedText()).not.toContain(MARKER_TOOL_QUERY);
    });

    it("refuses nothing when the search matched no sensitive item", async () => {
      retrieverReturns([OPEN_CHUNK]);
      engineRuns({ tools: [SEARCH, BOOK, SEND], parallel: true });

      await handleExecution(autonomous(), ctx());

      expect(createAppointmentExecute).toHaveBeenCalledTimes(1);
      expect(sendMessageExecute).toHaveBeenCalledTimes(1);
      expect(completeCall().body.strategy).toBe("react");
    });
  });

  describe("the search-faq tool finds nothing", () => {
    const TOOL_GAP = { mode: "tool", query: TOOL_QUERY, best_score: null };

    beforeEach(() => {
      agentRegistry.register(new StubScheduler());
    });

    it("reports the gap with the agent's answer", async () => {
      retrieverReturns([]);
      engineRuns({ tools: [{ name: "search-faq", params: { query: TOOL_QUERY } }] });

      await handleExecution(payload(), ctx());

      expect(completeCall().body).toEqual({
        response_text: MARKER_ANSWER,
        sentiment: "positive",
        strategy: "react",
        usage: { prompt_tokens: 0, completion_tokens: 0 },
        knowledge_gaps: [TOOL_GAP],
      });
    });

    it("reports the gap with a handoff the agent asked for, and keeps the agent's reason", async () => {
      retrieverReturns([]);
      engineRuns({
        tools: [{ name: "search-faq", params: { query: TOOL_QUERY } }],
        outcome: "handoff",
        handoffReason: "the customer asked for a person",
      });

      await handleExecution(payload(), ctx());

      expect(completeCall().body).toMatchObject({
        response_text: "",
        strategy: "request-human",
        handoff_reason: "the customer asked for a person",
        knowledge_gaps: [TOOL_GAP],
      });
    });

    it("reports the consult's gap and the tool's, in the order they ran, up to 5", async () => {
      retrieverReturns([]);
      engineRuns({
        tools: Array.from({ length: 6 }, (_, i) => ({
          name: "search-faq",
          params: { query: `question ${i}` },
        })),
      });

      await handleExecution(withAutoProfile("answer"), ctx());

      expect(completeCall().body.knowledge_gaps).toEqual([
        { mode: "auto", query: CUSTOMER_MESSAGE, best_score: null },
        { mode: "tool", query: "question 0", best_score: null },
        { mode: "tool", query: "question 1", best_score: null },
        { mode: "tool", query: "question 2", best_score: null },
        { mode: "tool", query: "question 3", best_score: null },
      ]);
    });

    it("records nothing when the base is not up (degraded)", async () => {
      engineRuns({ tools: [{ name: "search-faq", params: { query: TOOL_QUERY } }] });

      await handleExecution(payload(), ctx());

      expect(seen.toolOutputs[0]).toMatchObject({ data: { degraded: true, sensitive: false } });
      expect(completeCall().body).not.toHaveProperty("knowledge_gaps");
    });

    it("keeps the gaps of one execution out of the next", async () => {
      retrieverReturns([]);
      engineRuns({ tools: [{ name: "search-faq", params: { query: TOOL_QUERY } }] });
      await handleExecution(payload(), ctx());
      expect(completeCall().body.knowledge_gaps).toHaveLength(1);

      callbackMock.sendComplete.mockClear();
      await redis.flushall();
      engineRuns({});
      await handleExecution(payload(), ctx());

      expect(completeCall().body).not.toHaveProperty("knowledge_gaps");
    });
  });

  // -------------------------------------------------------------------------
  // Failures
  // -------------------------------------------------------------------------

  describe("a failure outcome", () => {
    it.each([
      ["a run with nothing usable", { outcome: "none" }],
      ["a step that throws", { stepThrows: new Error("boom") }],
    ] as Array<[string, Script]>)("carries no knowledge_gaps: %s", async (_label, script) => {
      retrieverReturns([]);
      engineRuns(script);

      // The consult finds nothing and the profile says answer: a gap is
      // recorded before the agent runs.
      await handleExecution(withAutoProfile("answer"), ctx()).catch(() => undefined);

      const { body } = completeCall();
      expect(body).toEqual({
        response_text: "",
        sentiment: "neutral",
        strategy: "failed",
        usage: { prompt_tokens: 0, completion_tokens: 0 },
      });
    });

    it("stays a failure when the run throws after a sensitive match", async () => {
      agentRegistry.register(new StubScheduler());
      retrieverReturns([SENSITIVE_CHUNK]);
      routerMock.strategyRouter.build.mockImplementation(() => ({
        ...scriptedEngine({ tools: [{ name: "search-faq", params: { query: TOOL_QUERY } }] }),
        async synthesize() {
          throw new Error("boom");
        },
      }));

      await handleExecution(payload(), ctx()).catch(() => undefined);

      const { body } = completeCall();
      expect(body.strategy).toBe("failed");
      expect(body.response_text).toBe("");
      expect(body).not.toHaveProperty("knowledge_gaps");
    });
  });

  // -------------------------------------------------------------------------
  // The sales path that answers a reply of a suspended cadence (Model C)
  // -------------------------------------------------------------------------

  describe("the Model C path", () => {
    function modelCPayload() {
      return payload({
        conversation: { id: "conv-1", contact_id: 12345 },
        agent_config: { system_prompt: "You are the assistant.", sdr_profile: { enabled: true } },
      });
    }

    beforeEach(() => {
      agentRegistry.register(new StubScheduler());
      correlationMock.resolveActive.mockResolvedValue({
        workflowExecutionId: "wf-exec-001",
        organizationId: ORGANIZATION,
        contactKey: "12345",
        suspendToken: null,
        resumeEvent: "reply:inbound",
        status: "suspended",
        updatedAt: new Date("2026-01-01T00:00:00Z"),
        workflowVersion: 1,
      });
    });

    it("ends with a person when the tool matches a sensitive item", async () => {
      retrieverReturns([SENSITIVE_CHUNK]);
      engineRuns({ tools: [{ name: "search-faq", params: { query: TOOL_QUERY } }] });

      await handleExecution(modelCPayload(), ctx());
      const entries = await sentEntries();

      expect(completeCall().body).toEqual({
        response_text: "",
        sentiment: "neutral",
        strategy: "request-human",
        usage: { prompt_tokens: 0, completion_tokens: 0 },
        handoff_reason: "sensitive_topic",
      });
      expect(auditMock.emitExecutionAudit).toHaveBeenCalledWith({
        executionId: EXECUTION_ID,
        organizationId: ORGANIZATION,
        agentName: "scheduler",
        toolName: "request-human",
        actionType: "escalation",
        actionDetails: {
          escalation_reason: "sensitive_topic",
          path: "model_c",
          strategy: "request-human",
        },
        result: "pending_approval",
      });
      expect(entries.at(-1)).toMatchObject({
        type: "outcome",
        content: "request-human: sensitive_topic",
      });
    });

    it("does not execute a tool the agent calls after the sensitive match", async () => {
      retrieverReturns([SENSITIVE_CHUNK]);
      engineRuns({
        tools: [
          { name: "search-faq", params: { query: TOOL_QUERY } },
          { name: "send-message", params: { message: MARKER_ANSWER } },
          { name: "create-appointment", params: { date: "2026-06-10" } },
        ],
      });

      await handleExecution(modelCPayload(), ctx());
      const entries = await sentEntries();

      expect(sendMessageExecute).not.toHaveBeenCalled();
      expect(createAppointmentExecute).not.toHaveBeenCalled();
      expect(entries.filter((e) => e.type === "tool_call").map((e) => [e.name, e.content])).toEqual(
        [
          ["search-faq", "ok"],
          ["send-message", "sensitive handoff"],
          ["create-appointment", "sensitive handoff"],
        ],
      );
      expect(completeCall().body.handoff_reason).toBe("sensitive_topic");
    });

    it("reports a search that found nothing with the answer", async () => {
      retrieverReturns([]);
      engineRuns({ tools: [{ name: "search-faq", params: { query: TOOL_QUERY } }] });

      await handleExecution(modelCPayload(), ctx());

      expect(completeCall().body).toMatchObject({
        response_text: MARKER_ANSWER,
        knowledge_gaps: [{ mode: "tool", query: TOOL_QUERY, best_score: null }],
      });
    });

    describe("with a cadence to advance", () => {
      /** What the cadence is told the reply was. */
      function reasoningOutcome(): unknown {
        expect(workflowMock.resumeWorkflow).toHaveBeenCalledTimes(1);
        const resume = workflowMock.resumeWorkflow.mock.calls[0]?.[3] as {
          reasoningOutcome: unknown;
        };
        return resume.reasoningOutcome;
      }

      beforeEach(() => {
        WorkflowRegistry.getInstance().register({
          id: "sdr-cadence",
          version: 1,
          description: "t",
          steps: [],
        });
        correlationMock.resolveActive.mockResolvedValue({
          workflowExecutionId: "wf-exec-001",
          organizationId: ORGANIZATION,
          contactKey: "12345",
          suspendToken: "suspend-token-for-test",
          resumeEvent: "reply:inbound",
          status: "suspended",
          updatedAt: new Date("2026-01-01T00:00:00Z"),
          workflowVersion: 1,
        });
      });

      it("tells the cadence the answer that was sent", async () => {
        retrieverReturns([OPEN_CHUNK]);
        engineRuns({ tools: [{ name: "search-faq", params: { query: TOOL_QUERY } }] });

        await handleExecution(modelCPayload(), ctx());

        expect(completeCall().body.response_text).toBe(MARKER_ANSWER);
        expect(reasoningOutcome()).toBe(MARKER_ANSWER);
      });

      it("does not pass on an answer dropped by a sensitive match", async () => {
        retrieverReturns([SENSITIVE_CHUNK]);
        engineRuns({ tools: [{ name: "search-faq", params: { query: TOOL_QUERY } }] });

        await handleExecution(modelCPayload(), ctx());

        expect(completeCall().body.handoff_reason).toBe("sensitive_topic");
        expect(reasoningOutcome()).toBe("");
      });

      it("leaves the cadence's own tool calls as they are after a sensitive match", async () => {
        retrieverReturns([SENSITIVE_CHUNK]);
        engineRuns({ tools: [{ name: "search-faq", params: { query: TOOL_QUERY } }] });
        // The cadence advances with the executor it is given.
        workflowMock.resumeWorkflow.mockImplementation(
          async (
            _store: unknown,
            _token: unknown,
            _organization: unknown,
            _resume: unknown,
            opts: { context: AgentExecutionContext; toolExecutor: ToolExecutor },
          ) => {
            await opts.toolExecutor("create-appointment", {}, opts.context);
          },
        );

        await handleExecution(modelCPayload(), ctx());

        expect(completeCall().body.handoff_reason).toBe("sensitive_topic");
        expect(createAppointmentExecute).toHaveBeenCalledTimes(1);
      });
    });
  });

  // -------------------------------------------------------------------------
  // Privacy: the text of a gap is customer speech
  // -------------------------------------------------------------------------

  describe("the text of a gap", () => {
    it.each<OnNoMatch>(["handoff", "answer"])(
      "of the automatic consult is in /complete and in no log line and no /traces batch (%s)",
      async (onNoMatch) => {
        retrieverReturns([]);

        await handleExecution(withAutoProfile(onNoMatch), ctx());

        // It is where it belongs.
        const gaps = completeCall().body.knowledge_gaps ?? [];
        expect(gaps).toHaveLength(1);
        expect(gaps[0]?.query).toContain(MARKER_CUSTOMER);

        // And nowhere else.
        const entries = await sentEntries();
        expect(entries.map((e) => e.type)).toContain("retrieval");
        expect(entries.map((e) => e.type)).toContain("outcome");
        expect(await sentOutsideCompleteText()).not.toContain(MARKER_CUSTOMER);
        expect(logMock.lines.length).toBeGreaterThan(0);
        expect(loggedText()).not.toContain(MARKER_CUSTOMER);
      },
    );

    it("of the tool is in /complete and in no log line", async () => {
      agentRegistry.register(new StubScheduler());
      retrieverReturns([]);
      engineRuns({ tools: [{ name: "search-faq", params: { query: TOOL_QUERY } }] });

      await handleExecution(payload(), ctx());

      expect(completeCall().body.knowledge_gaps?.[0]?.query).toContain(MARKER_TOOL_QUERY);
      expect(logMock.lines.length).toBeGreaterThan(0);
      expect(loggedText()).not.toContain(MARKER_TOOL_QUERY);
      expect(loggedText()).not.toContain(MARKER_CUSTOMER);
    });

    it("of the tool is in no trace step this change added (retrieval, outcome)", async () => {
      agentRegistry.register(new StubScheduler());
      retrieverReturns([]);
      engineRuns({ tools: [{ name: "search-faq", params: { query: TOOL_QUERY } }] });

      await handleExecution(payload(), ctx());
      const entries = await sentEntries();

      const others = entries.filter((e) => e.type !== "tool_call");
      expect(others.map((e) => e.type)).toEqual(["classification", "observation", "outcome"]);
      expect(JSON.stringify(others)).not.toContain(MARKER_TOOL_QUERY);
      expect(JSON.stringify(entries)).not.toContain(MARKER_CUSTOMER);
    });

    // The policy of the tool_call step for the parameters of a tool is older
    // than the gaps and is not changed by them. These two cases pin what it
    // records for the query of search-faq.
    it("tool_call step, TRACE_CONTENT=summary: the input carries the query the model wrote", async () => {
      agentRegistry.register(new StubScheduler());
      retrieverReturns([]);
      engineRuns({ tools: [{ name: "search-faq", params: { query: TOOL_QUERY } }] });

      await handleExecution(payload(), ctx());
      const entries = await sentEntries();

      const step = entries.find((e) => e.type === "tool_call");
      expect(step).toMatchObject({ name: "search-faq", input: { query: TOOL_QUERY } });
    });

    it("tool_call step, TRACE_CONTENT=none: no input and no output, so no query", async () => {
      configMock.traceContent = "none";
      agentRegistry.register(new StubScheduler());
      retrieverReturns([]);
      engineRuns({ tools: [{ name: "search-faq", params: { query: TOOL_QUERY } }] });

      await handleExecution(payload(), ctx());
      const entries = await sentEntries();

      const step = entries.find((e) => e.type === "tool_call");
      expect(step).toMatchObject({ name: "search-faq" });
      expect(step).not.toHaveProperty("input");
      expect(step).not.toHaveProperty("output");
      expect(JSON.stringify(entries)).not.toContain(MARKER_TOOL_QUERY);
    });
  });
});
