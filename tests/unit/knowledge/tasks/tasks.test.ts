import { describe, expect, it, vi } from "vitest";

import type { FaqItemReader } from "../../../../src/knowledge/faq-index-store.js";
import {
  AUDIT_CHAT_SYSTEM_PROMPT,
  AUDIT_SYSTEM_PROMPT,
  EVALUATE_JUDGE_SYSTEM_PROMPT,
  GENERATE_SYSTEM_PROMPT,
  OFF_BASE_SYSTEM_PROMPT,
  SUGGEST_SYSTEM_PROMPT,
  TRIAGE_SYSTEM_PROMPT,
  VALIDATE_SYSTEM_PROMPT,
} from "../../../../src/knowledge/tasks/prompts.js";
import { createKnowledgeTasks } from "../../../../src/knowledge/tasks/tasks.js";
import { FakeLLMGateway } from "../../../fakes/llm-gateway.fake.js";

import { inReview, itemId, makeAuditCopy, plane, published, versionId } from "./audit-helpers.js";
import {
  ITEM_A,
  ITEM_B,
  ONE_CALL_USAGE,
  ORG,
  OTHER_ORG,
  VERSION_PUBLISHED,
  item,
  makeCopy,
  makeVectorCopy,
  queryVector,
  response,
  scored,
} from "./helpers.js";

// Made-up ids: the right shape for a UUID and nothing else.
const EDITED_ITEM = "33333333-3333-4333-8333-333333333333";
const VERSION = "44444444-4444-4444-8444-444444444444";

function setup(...contents: string[]) {
  const copy = makeCopy([item(ITEM_A), item(ITEM_B)]);
  const gateway = new FakeLLMGateway({ responses: contents.map((content) => response(content)) });
  // What an evaluation round is made over: its own search of a copy with
  // vectors, and a gateway for each model it asks for.
  const vectors = makeVectorCopy();
  const roundGateway = new FakeLLMGateway();
  const gatewayFor = vi.fn((_model: string | undefined) => roundGateway);
  // What an audit report is made over, besides the gateway of the tasks: the
  // embedder, the vector search and the chunker of a copy with versions. The
  // one store of the tasks reads the two copies of the test.
  const audited = makeAuditCopy();
  const store = {
    readItems: vi.fn<FaqItemReader["readItems"]>(async (organizationId, itemIds) => [
      ...(await copy.readItems(organizationId, itemIds)),
      ...(await audited.readItems(organizationId, itemIds)),
    ]),
    readQuestions: copy.readQuestions,
  };
  const tasks = createKnowledgeTasks({
    gateway,
    retriever: copy.retriever,
    store,
    minScore: 0.5,
    evaluation: {
      embedder: vectors.embedder,
      vectorStore: vectors.vectorStore,
      chunker: vectors.chunker,
      gatewayFor,
      judgeModel: "openai/gpt-4o",
      defaultModel: "openai/gpt-4o-mini",
      defaults: { topK: 5, minScore: 0.5 },
      parallelism: 2,
    },
    audit: {
      embedder: audited.embedder,
      vectorStore: audited.vectorStore,
      chunker: audited.chunker,
      minSimilarity: 0.6,
      maxGroups: 1,
      parallelism: 2,
    },
  });
  return { tasks, gateway, copy, vectors, roundGateway, gatewayFor, audited, store };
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

  it("evaluate runs ai.evaluate over the search and the gateways of the round, not over the gateway of the tasks", async () => {
    const { tasks, gateway, copy, vectors, roundGateway, gatewayFor } = setup();
    vectors.vector("when do you open?", queryVector(0));
    vectors.publish({
      item_id: ITEM_A,
      question: "What are the opening hours?",
      answer: "Monday to Friday.",
      vector: scored(0.9),
    });
    // The agent answers, then the judge.
    roundGateway.calls = [];
    const answers = [
      response("We open from Monday to Friday."),
      response(JSON.stringify({ passed: true, reason: "The same days." }), { model: "gpt-4o" }),
    ];
    vi.spyOn(roundGateway, "complete").mockImplementation(async (options) => {
      roundGateway.calls.push(options);
      return answers.shift()!;
    });

    const outcome = await tasks.evaluate(ORG, {
      mode: "full",
      locale: "en",
      agent_config: { system_prompt: "You are the assistant." },
      questions: [
        {
          question_id: EDITED_ITEM,
          text: "when do you open?",
          expect: "answer",
          reference: "Monday to Friday.",
          item_id: ITEM_A,
        },
      ],
    });

    expect(outcome).toEqual({
      result: {
        profile: null,
        answer_model: "openai/gpt-4o-mini",
        judge_model: "openai/gpt-4o",
        results: [
          {
            question_id: EDITED_ITEM,
            evaluated: true,
            outcome: "answered",
            handoff_cause: null,
            passed: true,
            judged: true,
            reason: "The same days.",
            answer: "We open from Monday to Friday.",
            retrieved_item_ids: [ITEM_A],
            reference_retrieved: true,
            best_score: expect.closeTo(0.9, 9) as number,
          },
        ],
      },
      usage: {
        input_tokens: 2400,
        output_tokens: 170,
        cost_usd_micros: 231 + 3850,
        model: "openai/gpt-4o-mini",
      },
      calls: 2,
    });
    // The model of the process answers, and the judge has its own model.
    expect(gatewayFor.mock.calls.map(([model]) => model)).toEqual([undefined, "openai/gpt-4o"]);
    expect(roundGateway.calls.map((call) => call.meta?.purpose)).toEqual([
      "knowledge:evaluate:answer",
      "knowledge:evaluate:judge",
    ]);
    expect(roundGateway.calls[1]?.messages[0]?.content).toBe(EVALUATE_JUDGE_SYSTEM_PROMPT);
    // Neither the gateway of the tasks nor their retriever and reader are used.
    expect(gateway.calls).toHaveLength(0);
    expect(copy.retrieve).not.toHaveBeenCalled();
    expect(copy.readItems).not.toHaveBeenCalled();
    expect(vectors.similaritySearch).toHaveBeenCalledTimes(1);
  });

  it("audit runs ai.audit over the gateway and the reader of the tasks, and the search and the numbers it was given", async () => {
    const { tasks, gateway, store, copy, audited, roundGateway, vectors } = setup(
      JSON.stringify({
        findings: [
          {
            type: "overlap",
            severity: "low",
            item_ids: [itemId(1), itemId(3)],
            explanation: "The two say the same.",
            fix: null,
          },
        ],
      }),
    );
    // A published item and an item in review alike at 0.94, two published
    // items alike at 0.766, and two more at 0.574: under the floor it was given.
    const pending = inReview(3);
    audited.publish(published(1), plane(0, 0));
    audited.review(pending, plane(0, 20));
    audited.publish(published(4), plane(1, 0));
    audited.publish(published(5), plane(1, 40));
    audited.publish(published(6), plane(2, 0));
    audited.publish(published(7), plane(2, 55));
    const publishedIds = [1, 4, 5, 6, 7].map((n) => itemId(n));

    const outcome = await tasks.audit(ORG, {
      locale: "en",
      published: [1, 4, 5, 6, 7].map((n) => ({ item_id: itemId(n), version_id: versionId(n) })),
      in_review: [pending],
    });

    expect(outcome).toEqual({
      result: {
        audited: 6,
        skipped: 0,
        // The limit of groups it was given is 1: the nearest pair is shown
        // and the second one is cut. The third pair is under the floor of 0.6.
        groups: 1,
        groups_left_out: 1,
        findings: [
          {
            type: "overlap",
            severity: "low",
            items: [
              { item_id: itemId(1), version_id: versionId(1) },
              { item_id: itemId(3), version_id: versionId(3) },
            ],
            explanation: "The two say the same.",
            fix: null,
          },
        ],
        findings_left_out: 0,
      },
      usage: ONE_CALL_USAGE,
      calls: 1,
    });
    // The model of the tasks, with the prompt and the purpose of the audit.
    expect(gateway.calls).toHaveLength(1);
    expect(gateway.calls[0]?.messages[0]?.content).toBe(AUDIT_SYSTEM_PROMPT);
    expect(gateway.calls[0]?.meta).toEqual({ organizationId: ORG, purpose: "knowledge:audit" });
    // The published items were read through the store of the tasks.
    expect(store.readItems).toHaveBeenCalledTimes(1);
    expect(store.readItems).toHaveBeenCalledWith(ORG, publishedIds);
    // Its own search, not the retriever of the tasks nor the search of a round.
    expect(audited.similaritySearch).toHaveBeenCalled();
    expect(copy.retrieve).not.toHaveBeenCalled();
    expect(vectors.similaritySearch).not.toHaveBeenCalled();
    expect(roundGateway.calls).toHaveLength(0);
  });

  it("auditChat runs ai.audit_chat over the gateway, the retriever and the reader of the tasks", async () => {
    const { tasks, gateway, store, copy, audited, roundGateway, vectors } = setup(
      JSON.stringify({
        answer: "Both items talk about that.",
        cited_item_ids: [ITEM_B],
        proposal: {
          type: "overlap",
          severity: "low",
          item_ids: [ITEM_A, ITEM_B],
          explanation: "The two say the same.",
          fix: null,
        },
      }),
    );

    const outcome = await tasks.auditChat(ORG, {
      locale: "en",
      message: "Do these two say the same thing?",
      history: [],
      item_ids: [ITEM_B],
    });

    expect(outcome).toEqual({
      result: {
        answer: "Both items talk about that.",
        cited_item_ids: [ITEM_B],
        proposal: {
          type: "overlap",
          severity: "low",
          // Each item at the version the copy holds.
          items: [
            { item_id: ITEM_A, version_id: VERSION_PUBLISHED },
            { item_id: ITEM_B, version_id: VERSION_PUBLISHED },
          ],
          explanation: "The two say the same.",
          fix: null,
        },
      },
      usage: ONE_CALL_USAGE,
      // The item the person named, and the other one the search found.
      shown: 2,
    });
    // The model of the tasks, with the prompt and the purpose of the conversation.
    expect(gateway.calls).toHaveLength(1);
    expect(gateway.calls[0]?.messages[0]?.content).toBe(AUDIT_CHAT_SYSTEM_PROMPT);
    expect(gateway.calls[0]?.meta).toEqual({
      organizationId: ORG,
      purpose: "knowledge:audit:chat",
    });
    // The named item is read through the store of the tasks, and the similar
    // ones are found with their retriever, for the message.
    expect(store.readItems).toHaveBeenNthCalledWith(1, ORG, [ITEM_B]);
    expect(copy.retrieve).toHaveBeenCalledTimes(1);
    expect(copy.retrieve.mock.calls[0]?.[0]).toMatchObject({
      query: "Do these two say the same thing?",
      organizationId: ORG,
      source: "faq",
    });
    // Neither the search of a report nor the one of a round, and no gateway of a round.
    expect(audited.similaritySearch).not.toHaveBeenCalled();
    expect(vectors.similaritySearch).not.toHaveBeenCalled();
    expect(roundGateway.calls).toHaveLength(0);
  });

  it("the gateways of the rounds are kept by the tasks, from one round to the next", async () => {
    const { tasks, vectors, gatewayFor } = setup();
    vectors.vector("when do you open?", queryVector(0));
    vectors.publish({
      item_id: ITEM_A,
      question: "What are the opening hours?",
      answer: "Monday to Friday.",
      vector: scored(0.9),
    });
    const round = {
      mode: "full" as const,
      locale: "en",
      agent_config: {},
      questions: [
        {
          question_id: EDITED_ITEM,
          text: "when do you open?",
          expect: "answer" as const,
          reference: "Monday to Friday.",
          item_id: null,
        },
      ],
    };

    // The fallback answer of the fake is not a verdict: both rounds fail at the judge.
    await tasks.evaluate(ORG, round).catch(() => undefined);
    await tasks.evaluate(ORG, round).catch(() => undefined);

    expect(gatewayFor).toHaveBeenCalledTimes(2);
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
