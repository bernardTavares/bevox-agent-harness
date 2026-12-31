/**
 * The model must be able to tell "memory is unavailable for this reply" from
 * "a contact with nothing stored", and a stored fact must reach the prompt
 * even when the contact has no profile row.
 */

import { describe, expect, it, vi } from "vitest";

import { ContextBuilder } from "../../../src/context/context-builder.js";
import { MemoryLayer } from "../../../src/context/layers/memory.layer.js";
import { __awaitEncoderForTests, estimateTokens } from "../../../src/context/tokenizer.js";
import type { ContextInput, ContextLayer } from "../../../src/context/types.js";
import { foldContext } from "../../../src/runtime/context-wiring.js";

const input: ContextInput = {
  executionId: "e1",
  organizationId: "018f3a2b-7c4d-7e1f-9a2b-3c4d5e6f7a8b",
  contactId: 99n,
  conversationKey: "c1",
  agentConfig: { systemPrompt: "" },
  dispatchPayload: {},
};

const MEMORY_HEADING = "## Informacoes do contato";
const UNAVAILABLE = /Memoria indisponivel nesta resposta.*Nao trate a pessoa como contato novo/;

function makeLayer(name: string, priority: number, build: ContextLayer["build"]): ContextLayer {
  return { name, priority, compressible: true, build };
}

const never = () => new Promise<never>(() => {});

function makeDb(profile: object | null, facts: object[]) {
  return {
    query: vi
      .fn()
      .mockResolvedValueOnce({ rows: profile ? [profile] : [] })
      .mockResolvedValueOnce({ rows: facts }),
  };
}

const fact = (key: string, value: string, category: string | null = null) => ({
  fact_key: key,
  fact_value: value,
  category,
  confidence: "0.900",
  confirmed: true,
});

describe("ContextBuilder — memory layer unavailable", () => {
  it("says memory is unavailable when the memory layer times out", async () => {
    const builder = new ContextBuilder([makeLayer("memory", 40, never)], { layerTimeoutMs: 5 });
    const result = await builder.build(input);

    expect(result.systemPrompt).toContain(MEMORY_HEADING);
    expect(result.systemPrompt).toMatch(UNAVAILABLE);
    expect(result.layersFailed).toEqual(["memory"]);
    expect(result.layersFailedUnexpected).toEqual([]);
  });

  it("says memory is unavailable when the memory query rejects", async () => {
    const db = { query: vi.fn().mockRejectedValue(new Error("connection reset")) };
    const builder = new ContextBuilder([new MemoryLayer(db as never)]);
    const result = await builder.build(input);

    expect(result.systemPrompt).toMatch(UNAVAILABLE);
    expect(result.layersFailed).toEqual(["memory"]);
    expect(result.layersFailedUnexpected).toEqual(["memory"]);
    // The cause never reaches the prompt.
    expect(result.systemPrompt).not.toContain("connection reset");
  });

  it("keeps the line in the prompt the runtime folds", async () => {
    const builder = new ContextBuilder([makeLayer("memory", 40, never)], { layerTimeoutMs: 5 });
    const folded = foldContext(await builder.build(input), "DOCTRINE", { withMarker: true });

    expect(folded).toMatch(UNAVAILABLE);
  });

  it("counts the line in the token budget", async () => {
    await __awaitEncoderForTests();
    const builder = new ContextBuilder([makeLayer("memory", 40, never)], { layerTimeoutMs: 5 });
    const result = await builder.build(input);
    const block = result.blocks[0]!;

    expect(block.tokenEstimate).toBeGreaterThan(0);
    expect(block.tokenEstimate).toBe(estimateTokens(`${block.section}\n${block.content}`));
    expect(result.totalTokens).toBe(block.tokenEstimate);
  });

  it("does not say it for a contact with nothing stored", async () => {
    const builder = new ContextBuilder([new MemoryLayer(makeDb(null, []) as never)]);
    const result = await builder.build(input);

    expect(result.systemPrompt).toBe(`${MEMORY_HEADING}\n`);
    expect(result.layersFailed).toEqual([]);
  });

  it.each([
    ["base-config", "## Configuracao base"],
    ["rules", "## Regras de encaminhamento"],
    ["calendar", "## Agenda"],
    ["history", "## Historico da conversa"],
  ])("leaves the section empty when the %s layer fails", async (name, heading) => {
    const builder = new ContextBuilder([makeLayer(name, 10, never)], { layerTimeoutMs: 5 });
    const result = await builder.build(input);

    expect(result.systemPrompt).toBe(`${heading}\n`);
    expect(result.totalTokens).toBe(0);
    expect(result.layersFailed).toEqual([name]);
  });
});

describe("MemoryLayer — facts without a profile row", () => {
  it("lists the known facts", async () => {
    const facts = [fact("plano", "Gold", "saude"), fact("preferencia_horario", "manha")];
    const block = await new MemoryLayer(makeDb(null, facts) as never).build(input);

    expect(block.content).toBe(
      "### Fatos conhecidos\n- [saude] plano: Gold\n- preferencia_horario: manha",
    );
    expect(block.tokenEstimate).toBeGreaterThan(0);
  });

  it("keeps the layout when there is a profile", async () => {
    const db = makeDb({ full_name: "Contato Exemplo" }, [fact("plano", "Gold", "saude")]);
    const block = await new MemoryLayer(db as never).build(input);

    expect(block.content).toBe(
      "- Nome: Contato Exemplo\n\n### Fatos conhecidos\n- [saude] plano: Gold",
    );
  });
});
