import { describe, expect, it } from "vitest";

import {
  GENERATE_SYSTEM_PROMPT,
  OFF_BASE_SYSTEM_PROMPT,
  SUGGEST_SYSTEM_PROMPT,
  TRIAGE_SYSTEM_PROMPT,
  VALIDATE_SYSTEM_PROMPT,
} from "../../../../src/knowledge/tasks/prompts.js";
import { createKnowledgeTasks } from "../../../../src/knowledge/tasks/tasks.js";
import { FakeLLMGateway } from "../../../fakes/llm-gateway.fake.js";

import {
  ITEM_A,
  ITEM_B,
  ONE_CALL_USAGE,
  ORG,
  OTHER_ORG,
  item,
  makeCopy,
  response,
} from "./helpers.js";

// Made-up ids: the right shape for a UUID and nothing else.
const EDITED_ITEM = "33333333-3333-4333-8333-333333333333";
const VERSION = "44444444-4444-4444-8444-444444444444";

function setup(...contents: string[]) {
  const copy = makeCopy([item(ITEM_A), item(ITEM_B)]);
  const gateway = new FakeLLMGateway({ responses: contents.map((content) => response(content)) });
  const tasks = createKnowledgeTasks({
    gateway,
    retriever: copy.retriever,
    store: copy.store,
    minScore: 0.5,
  });
  return { tasks, gateway, copy };
}

describe("createKnowledgeTasks", () => {
  it("suggestAnswer runs ai.suggest_answer over the copy and the gateway it was given", async () => {
    const { tasks, gateway, copy } = setup(
      JSON.stringify({ suggestion: "Yes.", missing: [], used_item_ids: [ITEM_A] }),
    );

    const outcome = await tasks.suggestAnswer(ORG, {
      question: "Do you open on Saturdays?",
      category: null,
      locale: "en",
      instructions: "",
      services: [],
    });

    expect(outcome).toEqual({
      result: { suggestion: "Yes.", missing: [], used_item_ids: [ITEM_A], compared: 2 },
      usage: ONE_CALL_USAGE,
    });
    expect(gateway.calls[0]?.messages[0]?.content).toBe(SUGGEST_SYSTEM_PROMPT);
    expect(copy.retrieve).toHaveBeenCalledTimes(1);
  });

  it("validate runs ai.validate", async () => {
    const { tasks, gateway } = setup(JSON.stringify({ verdict: "consistent", findings: [] }));

    const outcome = await tasks.validate(ORG, {
      item_id: EDITED_ITEM,
      version_id: VERSION,
      question: "What are the opening hours?",
      answer: null,
      category: null,
      keywords: [],
      sensitive: false,
      locale: "en",
    });

    expect(outcome).toEqual({
      result: { verdict: "consistent", compared: 2, findings: [] },
      usage: ONE_CALL_USAGE,
    });
    expect(gateway.calls[0]?.messages[0]?.content).toBe(VALIDATE_SYSTEM_PROMPT);
  });

  it("triage runs ai.triage, which does not read the copy", async () => {
    const { tasks, gateway, copy } = setup(JSON.stringify({ outcome: "match", item_id: ITEM_B }));

    const outcome = await tasks.triage(ORG, {
      text: "where do i park",
      locale: "en",
      candidates: [{ item_id: ITEM_B, question: "Where can I park?" }],
    });

    expect(outcome).toEqual({
      result: { outcome: "match", item_id: ITEM_B },
      usage: ONE_CALL_USAGE,
    });
    expect(gateway.calls[0]?.messages[0]?.content).toBe(TRIAGE_SYSTEM_PROMPT);
    expect(copy.retrieve).not.toHaveBeenCalled();
    expect(copy.readItems).not.toHaveBeenCalled();
  });

  it("generateQuestions runs ai.generate_questions over the gateway, the copy and the minimum score it was given", async () => {
    const { tasks, gateway, copy } = setup(
      JSON.stringify({ questions: [{ item_id: ITEM_A, text: "when do you open?" }] }),
      JSON.stringify({ questions: ["do you sell gift cards?"] }),
    );
    // The search finds nothing for the question outside the base.
    copy.retrieve.mockResolvedValueOnce([]);

    const outcome = await tasks.generateQuestions(ORG, {
      locale: "en",
      items: [
        {
          item_id: ITEM_A,
          question: "What are the opening hours?",
          answer: "Monday to Friday.",
          sensitive: false,
          want: 1,
          existing: [],
        },
      ],
      off_base: { want: 1, existing: [] },
    });

    expect(outcome).toEqual({
      result: {
        questions: [
          { text: "when do you open?", item_id: ITEM_A },
          { text: "do you sell gift cards?", item_id: null },
        ],
        dropped: 0,
      },
      usage: { input_tokens: 2400, output_tokens: 170, cost_usd_micros: 462, model: "gpt-4o-mini" },
      calls: 2,
    });
    expect(gateway.calls.map((call) => call.messages[0]?.content)).toEqual([
      GENERATE_SYSTEM_PROMPT,
      OFF_BASE_SYSTEM_PROMPT,
    ]);
    // What the base covers is read from the copy, and the question is searched in it.
    expect(copy.readQuestions).toHaveBeenCalledWith(ORG, 60);
    expect(gateway.calls[1]?.messages[1]?.content).toContain("Question B?");
    expect(copy.retrieve).toHaveBeenCalledWith({
      query: "do you sell gift cards?",
      organizationId: ORG,
      source: "faq",
      topK: 1,
      minScore: 0.5,
    });
    expect(copy.readItems).not.toHaveBeenCalled();
  });

  it("an organization only ever sees its own published items", async () => {
    const { tasks, gateway } = setup(
      JSON.stringify({
        suggestion: "I do not know yet.",
        missing: ["Hours"],
        used_item_ids: [ITEM_A],
      }),
    );

    const outcome = await tasks.suggestAnswer(OTHER_ORG, {
      question: "Do you open on Saturdays?",
      category: null,
      locale: "en",
      instructions: "",
      services: [],
    });

    // The copy holds items of another organization only: none is shown, and
    // the id of one of them cannot be named as a source.
    expect(gateway.calls[0]?.messages[1]?.content).not.toContain("<published_item");
    expect(outcome.result).toMatchObject({ compared: 0, used_item_ids: [] });
  });
});
