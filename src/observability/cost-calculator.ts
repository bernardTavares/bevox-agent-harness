/**
 * Cost calculation for LLM calls.
 *
 * Pricing is stored as USD cents per 1M tokens. Two figures come out of it:
 * - whole USD cents, rounded up so fractional cents are never undercounted; this
 *   is what the cost ceiling counts;
 * - millionths of a US dollar, rounded to the nearest; this is what a trace step
 *   carries.
 *
 * Unknown models log once via the provided logger and report cost 0.
 *
 * An OpenAI-compatible router names a model "<vendor>/<model>" (for example
 * "openai/gpt-4o-mini"). Such an id is priced by the model after the last
 * slash, so the cost ceiling keeps working behind a router.
 */

export interface ModelPricing {
  /** USD cents per 1M prompt tokens */
  prompt: number;
  /** USD cents per 1M completion tokens */
  completion: number;
}

export const PRICING_PER_1M_TOKENS_USD_CENTS: Readonly<Record<string, ModelPricing>> = {
  // OpenAI
  "gpt-4o-mini": { prompt: 15, completion: 60 },
  "gpt-4o": { prompt: 250, completion: 1000 },
  "gpt-4-turbo": { prompt: 1000, completion: 3000 },
  // Gemini
  "gemini-1.5-pro": { prompt: 125, completion: 500 },
  "gemini-1.5-flash": { prompt: 7.5, completion: 30 },
  "gemini-2.0-flash": { prompt: 10, completion: 40 },
};

const warnedModels = new Set<string>();

function pricingFor(model: string): ModelPricing | undefined {
  return (
    PRICING_PER_1M_TOKENS_USD_CENTS[model] ??
    PRICING_PER_1M_TOKENS_USD_CENTS[model.slice(model.lastIndexOf("/") + 1)]
  );
}

export interface CostLogger {
  warn(obj: object, msg: string): void;
}

/** Price of a model; warns once per model when the table does not have it. */
function knownPricing(model: string, logger?: CostLogger): ModelPricing | undefined {
  const pricing = pricingFor(model);
  if (!pricing && logger && !warnedModels.has(model)) {
    warnedModels.add(model);
    logger.warn({ model }, "cost_calculator: unknown model, cost reported as 0");
  }
  return pricing;
}

/**
 * Calculate cost in USD cents for a given LLM call, rounded up. This is the
 * figure the cost ceiling counts.
 * Returns 0 (and warns once per model) when the model is not in the pricing table.
 */
export function calculateCostCents(
  model: string,
  promptTokens: number,
  completionTokens: number,
  logger?: CostLogger,
): number {
  const pricing = knownPricing(model, logger);
  if (!pricing) return 0;
  const cents = (promptTokens * pricing.prompt + completionTokens * pricing.completion) / 1_000_000;
  return Math.ceil(cents);
}

/**
 * Estimated cost of one LLM call in millionths of a US dollar (1 cent is
 * 10_000), rounded to the nearest. This is the figure a trace step carries.
 * Returns 0 (and warns once per model) when the model is not in the pricing table.
 */
export function calculateCostMicros(
  model: string,
  promptTokens: number,
  completionTokens: number,
  logger?: CostLogger,
): number {
  const pricing = knownPricing(model, logger);
  if (!pricing) return 0;
  // Cents per 1M tokens times tokens is millionths of a cent; one hundred of
  // those make a millionth of a dollar.
  return Math.round((promptTokens * pricing.prompt + completionTokens * pricing.completion) / 100);
}

/**
 * Whether the price table has the model. Both cost figures are 0 for a model
 * that is not there, so this is what tells "no estimate" from "it cost
 * nothing". It never warns.
 */
export function isModelPriced(model: string): boolean {
  return pricingFor(model) !== undefined;
}

/** Test hook: reset the once-per-model warning cache. */
export function _resetWarnedModelsForTest(): void {
  warnedModels.clear();
}
