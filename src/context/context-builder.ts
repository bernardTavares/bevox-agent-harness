import { estimateTokens } from "./tokenizer.js";
import type { ContextInput, ContextBlock, ContextLayer, BuiltContext } from "./types.js";

interface ContextBuilderOptions {
  globalMaxTokens?: number; // default 8000 (overridden by agentConfig.maxContextTokens)
  /** Per-layer timeout (ms) for fail-open. Default 800. */
  layerTimeoutMs?: number;
}

/**
 * Heading used when a layer fails/times out: we still need a `section`
 * for the fallback block, but `ContextLayer` (types.ts) does not
 * carry one. Map the well-known layer `name` to its real heading so the
 * fallback section is byte-compatible with the layer's own output (m2).
 */
const LAYER_HEADINGS: Record<string, string> = {
  "base-config": "## Configuracao base",
  rules: "## Regras de encaminhamento",
  calendar: "## Agenda",
  memory: "## Informacoes do contato",
  history: "## Historico da conversa",
};

function headingFor(layer: ContextLayer): string {
  return LAYER_HEADINGS[layer.name] ?? `## ${layer.name}`;
}

/**
 * Written in the memory section when that layer fails: an empty section would
 * read as "a contact with nothing stored", and a returning customer could be
 * greeted as a new one. Fixed text: the cause is never written here.
 */
const MEMORY_UNAVAILABLE_LINE =
  "- Memoria indisponivel nesta resposta: os dados deste contato nao puderam ser carregados. Nao trate a pessoa como contato novo.";

const EXPECTED_FAILURE_PATTERNS = [
  /timeout/i,
  /relation .* does not exist/i,
  /column .* does not exist/i,
  /ECONNREFUSED/i,
  /ETIMEDOUT/i,
];

function isExpectedFailure(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return EXPECTED_FAILURE_PATTERNS.some((re) => re.test(msg));
}

/** Block used in place of a layer that failed: empty, except for memory. */
function fallbackBlock(layer: ContextLayer): ContextBlock {
  const section = headingFor(layer);
  const content = layer.name === "memory" ? MEMORY_UNAVAILABLE_LINE : "";
  return {
    section,
    content,
    tokenEstimate: content === "" ? 0 : estimateTokens(`${section}\n${content}`),
    priority: layer.priority,
    compressible: layer.compressible,
  };
}

function timeout(ms: number): Promise<never> {
  return new Promise((_resolve, reject) => {
    setTimeout(() => reject(new Error(`layer timeout after ${ms}ms`)), ms);
  });
}

export class ContextBuilder {
  private readonly layers: ContextLayer[];
  private readonly globalMaxTokens: number;
  private readonly layerTimeoutMs: number;

  constructor(layers: ContextLayer[], options: ContextBuilderOptions = {}) {
    this.layers = [...layers].sort((a, b) => a.priority - b.priority);
    this.globalMaxTokens = options.globalMaxTokens ?? 8000;
    this.layerTimeoutMs = options.layerTimeoutMs ?? 800;
  }

  async build(input: ContextInput): Promise<BuiltContext> {
    // Fail-open: a single rejecting/timing-out layer must NOT abort the build.
    const settled = await Promise.allSettled(
      this.layers.map((layer) => this.buildWithTimeout(layer, input)),
    );

    const blocks: ContextBlock[] = [];
    const layersFailed: string[] = [];
    const layersFailedUnexpected: string[] = [];
    settled.forEach((res, i) => {
      if (res.status === "fulfilled") {
        blocks.push(res.value);
      } else {
        layersFailed.push(this.layers[i].name);
        if (!isExpectedFailure(res.reason)) {
          layersFailedUnexpected.push(this.layers[i].name);
        }
        blocks.push(fallbackBlock(this.layers[i]));
      }
    });

    const limit = input.agentConfig.maxContextTokens ?? this.globalMaxTokens;
    const totalTokens = blocks.reduce((sum, b) => sum + b.tokenEstimate, 0);

    if (totalTokens <= limit) {
      return this.assemble(blocks, false, layersFailed, layersFailedUnexpected);
    }

    const compressed = this.compress(blocks, limit);
    return this.assemble(compressed, true, layersFailed, layersFailedUnexpected);
  }

  private async buildWithTimeout(layer: ContextLayer, input: ContextInput): Promise<ContextBlock> {
    return Promise.race([layer.build(input), timeout(this.layerTimeoutMs)]);
  }

  private compress(blocks: ContextBlock[], limit: number): ContextBlock[] {
    // Work on a copy; compress from lowest priority (highest number) first
    const result = blocks.map((b) => ({ ...b }));

    for (let i = result.length - 1; i >= 0; i--) {
      const current = result.reduce((sum, b) => sum + b.tokenEstimate, 0);
      if (current <= limit) break;

      const block = result[i];
      if (!block.compressible) continue;

      const nonCompressibleTokens = result
        .filter((b) => !b.compressible)
        .reduce((sum, b) => sum + b.tokenEstimate, 0);
      const compressibleBudget = limit - nonCompressibleTokens;
      const compressibleTotal = result
        .filter((b) => b.compressible)
        .reduce((sum, b) => sum + b.tokenEstimate, 0);

      if (compressibleTotal <= compressibleBudget) break;

      const ratio = compressibleBudget / compressibleTotal;
      const lines = block.content.split("\n");
      const keepLines = Math.max(3, Math.floor(lines.length * ratio));
      block.content = lines.slice(0, keepLines).join("\n");
      block.tokenEstimate = estimateTokens(block.section + "\n" + block.content);
    }

    return result;
  }

  private assemble(
    blocks: ContextBlock[],
    compressed: boolean,
    layersFailed: string[],
    layersFailedUnexpected: string[],
  ): BuiltContext {
    const sorted = [...blocks].sort((a, b) => a.priority - b.priority);
    const systemPrompt = sorted.map((b) => `${b.section}\n${b.content}`).join("\n\n");
    return {
      systemPrompt,
      totalTokens: sorted.reduce((sum, b) => sum + b.tokenEstimate, 0),
      layersUsed: sorted.map((b) => b.section),
      compressed,
      blocks: sorted,
      layersFailed,
      layersFailedUnexpected,
    };
  }
}
