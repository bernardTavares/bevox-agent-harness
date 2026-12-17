import { describe, expect, it } from "vitest";
import { z } from "zod";

import type { LLMResponse } from "../../../../src/integration/llm-gateway.js";
import {
  KNOWLEDGE_ERROR_MESSAGES,
  knowledgeUsageSchema,
} from "../../../../src/knowledge/messages.js";
import { KnowledgeTaskError } from "../../../../src/knowledge/tasks/errors.js";
import { FORMAT_REMINDER } from "../../../../src/knowledge/tasks/prompts.js";
import {
  KNOWLEDGE_TASK_PURPOSES,
  UsageMeter,
  modelName,
  runStructuredTask,
  type StructuredTask,
} from "../../../../src/knowledge/tasks/runner.js";
import { FakeLLMGateway } from "../../../fakes/llm-gateway.fake.js";

// A made-up id: the right shape for a UUID and nothing else.
const ORG = "22222222-2222-4222-8222-222222222222";

function response(content: string | null, over: Partial<LLMResponse> = {}): LLMResponse {
  return {
    content,
    tool_calls: [],
    usage: { input_tokens: 1200, output_tokens: 85, total_tokens: 1285 },
    model: "gpt-4o-mini",
    provider: "openai",
    latency_ms: 1,
    ...over,
  };
}

const RESPONSE_SCHEMA = {
  type: "object",
  properties: { word: { type: "string" } },
  required: ["word"],
  additionalProperties: false,
};

/** A task that wants `{ word }` and gives the word back in upper case. */
function task(
  over: Partial<StructuredTask<{ word: string }, string>> = {},
): StructuredTask<{ word: string }, string> {
  return {
    purpose: KNOWLEDGE_TASK_PURPOSES.triage,
    organizationId: ORG,
    system: "The fixed system text.",
    user: "<search_text>\nhello\n</search_text>",
    responseSchema: RESPONSE_SCHEMA,
    maxTokens: 321,
    answerSchema: z.object({ word: z.string().min(1) }),
    accept: (answer) => answer.word.toUpperCase(),
    ...over,
  };
}

async function failure(run: Promise<unknown>): Promise<KnowledgeTaskError> {
  const error = await run.catch((e: unknown) => e);
  expect(error).toBeInstanceOf(KnowledgeTaskError);
  return error as KnowledgeTaskError;
}

describe("runStructuredTask: a good answer", () => {
  it("makes one structured call and returns what the task accepts", async () => {
    const gateway = new FakeLLMGateway({ responses: [response('{"word":"yes"}')] });

    const outcome = await runStructuredTask(gateway, task());

    expect(outcome.value).toBe("YES");
    expect(gateway.calls).toHaveLength(1);
    expect(gateway.calls[0]).toEqual({
      messages: [
        { role: "system", content: "The fixed system text." },
        { role: "user", content: "<search_text>\nhello\n</search_text>" },
      ],
      responseSchema: RESPONSE_SCHEMA,
      temperature: 0,
      maxTokens: 321,
      meta: { organizationId: ORG, purpose: "knowledge:triage" },
    });
  });

  it("names the purposes", () => {
    expect(KNOWLEDGE_TASK_PURPOSES).toEqual({
      suggest: "knowledge:suggest",
      validate: "knowledge:validate",
      triage: "knowledge:triage",
      generate: "knowledge:generate",
      evaluateAnswer: "knowledge:evaluate:answer",
      evaluateJudge: "knowledge:evaluate:judge",
      audit: "knowledge:audit",
      auditChat: "knowledge:audit:chat",
    });
  });

  it("reports the tokens, the cost of the price table and the model of the response", async () => {
    const gateway = new FakeLLMGateway({ responses: [response('{"word":"yes"}')] });

    const { usage } = await runStructuredTask(gateway, task());

    // 1200 * 15 + 85 * 60 = 23_100 millionths of a cent = 231 millionths of a dollar.
    expect(usage).toEqual({
      input_tokens: 1200,
      output_tokens: 85,
      cost_usd_micros: 231,
      model: "gpt-4o-mini",
    });
    expect(knowledgeUsageSchema.safeParse(usage).success).toBe(true);
  });

  it("reads an answer that came inside a code fence", async () => {
    const gateway = new FakeLLMGateway({
      responses: [
        response('```json\n{"word":"yes"}\n```'),
        response('  ```\n{"word":"no"}\n```  '),
      ],
    });

    expect((await runStructuredTask(gateway, task())).value).toBe("YES");
    expect((await runStructuredTask(gateway, task())).value).toBe("NO");
    expect(gateway.calls).toHaveLength(2);
  });

  it("a key the schema does not know is ignored", async () => {
    const gateway = new FakeLLMGateway({ responses: [response('{"word":"yes","note":"x"}')] });

    expect((await runStructuredTask(gateway, task())).value).toBe("YES");
  });
});

describe("runStructuredTask: an answer out of the format", () => {
  it.each([
    ["text that is not JSON", "Sure! The word is yes."],
    ["JSON that is cut short", '{"word":"ye'],
    ["JSON of another shape", '{"words":["yes"]}'],
    ["a value the schema refuses", '{"word":""}'],
    ["JSON that is not an object", '"yes"'],
  ])("%s: asks once more, with the answer and a fixed reminder", async (_label, bad) => {
    const gateway = new FakeLLMGateway({ responses: [response(bad), response('{"word":"yes"}')] });

    const outcome = await runStructuredTask(gateway, task());

    expect(outcome.value).toBe("YES");
    expect(gateway.calls).toHaveLength(2);
    expect(gateway.calls[1]?.messages).toEqual([
      { role: "system", content: "The fixed system text." },
      { role: "user", content: "<search_text>\nhello\n</search_text>" },
      { role: "assistant", content: bad },
      { role: "user", content: FORMAT_REMINDER },
    ]);
    // The second call is a structured call like the first.
    expect(gateway.calls[1]).toMatchObject({
      responseSchema: RESPONSE_SCHEMA,
      temperature: 0,
      maxTokens: 321,
      meta: { organizationId: ORG, purpose: "knowledge:triage" },
    });
  });

  it.each([
    ["no content", null],
    ["empty content", ""],
    ["blank content", "  \n "],
  ])("%s: asks once more with the same two messages", async (_label, bad) => {
    const gateway = new FakeLLMGateway({ responses: [response(bad), response('{"word":"yes"}')] });

    expect((await runStructuredTask(gateway, task())).value).toBe("YES");
    expect(gateway.calls[1]?.messages).toEqual([
      { role: "system", content: "The fixed system text." },
      { role: "user", content: "<search_text>\nhello\n</search_text>" },
    ]);
  });

  it("an answer the task does not accept is out of the format too", async () => {
    const gateway = new FakeLLMGateway({
      responses: [response('{"word":"no"}'), response('{"word":"yes"}')],
    });
    const picky = task({ accept: (answer) => (answer.word === "yes" ? "YES" : null) });

    expect((await runStructuredTask(gateway, picky)).value).toBe("YES");
    expect(gateway.calls).toHaveLength(2);
  });

  it("sums the tokens and the cost of the two calls", async () => {
    const gateway = new FakeLLMGateway({
      responses: [
        response("not json", {
          usage: { input_tokens: 1000, output_tokens: 40, total_tokens: 1040 },
        }),
        response('{"word":"yes"}', {
          usage: { input_tokens: 1100, output_tokens: 60, total_tokens: 1160 },
          model: "gpt-4o-mini-2024-07-18",
        }),
      ],
    });

    const { usage } = await runStructuredTask(gateway, task());

    expect(usage.input_tokens).toBe(2100);
    expect(usage.output_tokens).toBe(100);
    // The model is the one the last response names; it is not in the price table.
    expect(usage.model).toBe("gpt-4o-mini-2024-07-18");
    expect(usage.cost_usd_micros).toBeNull();
  });

  it("twice: fails with llm_invalid_output, makes no third call and carries what was spent", async () => {
    const gateway = new FakeLLMGateway({
      responses: [response("MARKER-MODEL-TEXT one"), response("MARKER-MODEL-TEXT two")],
    });

    const error = await failure(runStructuredTask(gateway, task()));

    expect(error.code).toBe("llm_invalid_output");
    expect(error.message).toBe(KNOWLEDGE_ERROR_MESSAGES.llm_invalid_output);
    expect(gateway.calls).toHaveLength(2);
    expect(error.usage).toEqual({
      input_tokens: 2400,
      output_tokens: 170,
      cost_usd_micros: 462,
      model: "gpt-4o-mini",
    });
    // What the model wrote is not in the error.
    expect(JSON.stringify({ m: error.message, s: error.stack, c: error.cause })).not.toContain(
      "MARKER-MODEL-TEXT",
    );
  });

  it("twice, the second by the task's own check: llm_invalid_output", async () => {
    const gateway = new FakeLLMGateway({
      responses: [response('{"word":"no"}'), response('{"word":"never"}')],
    });
    const picky = task({ accept: () => null });

    expect((await failure(runStructuredTask(gateway, picky))).code).toBe("llm_invalid_output");
    expect(gateway.calls).toHaveLength(2);
  });
});

describe("runStructuredTask: the call fails", () => {
  it("fails with llm_failed and no usage, and keeps the provider's text apart", async () => {
    const boom = new Error("provider said: MARKER-PROVIDER-TEXT");
    const gateway = new FakeLLMGateway({ responses: [boom] });

    const error = await failure(runStructuredTask(gateway, task()));

    expect(error.code).toBe("llm_failed");
    expect(error.message).toBe(KNOWLEDGE_ERROR_MESSAGES.llm_failed);
    expect(error.usage).toBeUndefined();
    expect(error.cause).toBe(boom);
    expect(error.stack ?? "").not.toContain("MARKER-PROVIDER-TEXT");
    // The gateway has its own retries: the task does not call again.
    expect(gateway.calls).toHaveLength(1);
  });

  it("on the second call: llm_failed with what the first call spent", async () => {
    const gateway = new FakeLLMGateway({ responses: [response("not json"), new Error("down")] });

    const error = await failure(runStructuredTask(gateway, task()));

    expect(error.code).toBe("llm_failed");
    expect(error.usage).toEqual({
      input_tokens: 1200,
      output_tokens: 85,
      cost_usd_micros: 231,
      model: "gpt-4o-mini",
    });
    expect(gateway.calls).toHaveLength(2);
  });
});

describe("runStructuredTask: usage", () => {
  async function usageOf(over: Partial<LLMResponse>) {
    const gateway = new FakeLLMGateway({ responses: [response('{"word":"yes"}', over)] });
    return (await runStructuredTask(gateway, task())).usage;
  }

  it("the cost is null when the model is not in the price table", async () => {
    const usage = await usageOf({ model: "some-new-model" });

    expect(usage).toEqual({
      input_tokens: 1200,
      output_tokens: 85,
      cost_usd_micros: null,
      model: "some-new-model",
    });
    expect(knowledgeUsageSchema.safeParse(usage).success).toBe(true);
  });

  it("the cost is zero, not null, when a priced model used no tokens", async () => {
    const usage = await usageOf({ usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 } });

    expect(usage.cost_usd_micros).toBe(0);
  });

  it("prices a router id by the model after the last slash", async () => {
    const usage = await usageOf({ model: "openai/gpt-4o-mini" });

    expect(usage.cost_usd_micros).toBe(231);
    expect(usage.model).toBe("openai/gpt-4o-mini");
  });

  it("the cost is null when one of the calls used a model with no price", async () => {
    const gateway = new FakeLLMGateway({
      responses: [response("not json", { model: "some-new-model" }), response('{"word":"yes"}')],
    });

    const { usage } = await runStructuredTask(gateway, task());

    expect(usage.cost_usd_micros).toBeNull();
    expect(usage.model).toBe("gpt-4o-mini");
  });

  it("keeps the model name within the limit of the contract, and never empty", async () => {
    expect((await usageOf({ model: "m".repeat(300) })).model).toHaveLength(120);
    const unnamed = await usageOf({ model: "" });
    expect(unnamed.model).toBe("unknown");
    expect(unnamed.cost_usd_micros).toBeNull();
    expect(knowledgeUsageSchema.safeParse(unnamed).success).toBe(true);
  });

  it("counts a token figure that is not a whole number of tokens as the contract can carry it", async () => {
    const usage = await usageOf({
      usage: { input_tokens: 10.6, output_tokens: Number.NaN, total_tokens: 0 },
    });

    expect(usage.input_tokens).toBe(11);
    expect(usage.output_tokens).toBe(0);
    expect(knowledgeUsageSchema.safeParse(usage).success).toBe(true);
  });
});

describe("runStructuredTask: a request of several calls shares one meter", () => {
  const ONE = { input_tokens: 1200, output_tokens: 85, cost_usd_micros: 231, model: "gpt-4o-mini" };
  const times = (calls: number) => ({
    input_tokens: 1200 * calls,
    output_tokens: 85 * calls,
    cost_usd_micros: 231 * calls,
    model: "gpt-4o-mini",
  });

  it("a meter that saw no call reports nothing", () => {
    const meter = new UsageMeter();

    expect(meter.usage()).toBeUndefined();
    expect(meter.calls).toBe(0);
  });

  it("the usage returned is of every call the meter has seen", async () => {
    const gateway = new FakeLLMGateway({
      responses: [response('{"word":"one"}'), response("not json"), response('{"word":"two"}')],
    });
    const meter = new UsageMeter();

    const first = await runStructuredTask(gateway, task(), meter);
    expect(first.usage).toEqual(ONE);
    expect(meter.calls).toBe(1);

    // The second task answers out of the format once: two more calls.
    const second = await runStructuredTask(gateway, task(), meter);
    expect(second.value).toBe("TWO");
    expect(second.usage).toEqual(times(3));
    expect(meter.usage()).toEqual(times(3));
    expect(meter.calls).toBe(3);
  });

  it("a call that fails carries what the earlier tasks of the request spent", async () => {
    const gateway = new FakeLLMGateway({
      responses: [response('{"word":"one"}'), new Error("down")],
    });
    const meter = new UsageMeter();
    await runStructuredTask(gateway, task(), meter);

    const error = await failure(runStructuredTask(gateway, task(), meter));

    expect(error.code).toBe("llm_failed");
    expect(error.usage).toEqual(ONE);
    // A call that failed did not answer: it is not counted.
    expect(meter.calls).toBe(1);
  });

  it("an answer out of the format twice carries the earlier tasks too", async () => {
    const gateway = new FakeLLMGateway({
      responses: [response('{"word":"one"}'), response("no"), response("still no")],
    });
    const meter = new UsageMeter();
    await runStructuredTask(gateway, task(), meter);

    const error = await failure(runStructuredTask(gateway, task(), meter));

    expect(error.code).toBe("llm_invalid_output");
    expect(error.usage).toEqual(times(3));
    expect(meter.calls).toBe(3);
  });

  it("a meter that was given a model names it, whatever model answered each call", async () => {
    const gateway = new FakeLLMGateway({
      responses: [response('{"word":"one"}'), response('{"word":"two"}', { model: "gpt-4o" })],
    });
    const meter = new UsageMeter("openai/gpt-4o-mini");
    expect(meter.usage()).toBeUndefined();

    await runStructuredTask(gateway, task(), meter);
    const second = await runStructuredTask(gateway, task(), meter);

    // Each call is priced by the model that answered it: 231 and 3850.
    expect(second.usage).toEqual({
      input_tokens: 2400,
      output_tokens: 170,
      cost_usd_micros: 231 + 3850,
      model: "openai/gpt-4o-mini",
    });
  });

  it("the model a meter was given is kept within the limit of the contract too", async () => {
    const gateway = new FakeLLMGateway({ responses: [response('{"word":"one"}')] });
    const meter = new UsageMeter("m".repeat(200));

    const { usage } = await runStructuredTask(gateway, task(), meter);

    expect(usage.model).toBe("m".repeat(120));
    expect(modelName("")).toBe("unknown");
    expect(modelName("openai/gpt-4o")).toBe("openai/gpt-4o");
  });

  it("without a meter each task counts its own calls only", async () => {
    const gateway = new FakeLLMGateway({
      responses: [response('{"word":"one"}'), response('{"word":"two"}')],
    });

    await runStructuredTask(gateway, task());

    expect((await runStructuredTask(gateway, task())).usage).toEqual(ONE);
  });
});
