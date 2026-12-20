/**
 * Model price table and cost estimation for the gateway usage ledger.
 *
 * Prices are expressed in US dollars per one million tokens, split between
 * input (prompt) and output (completion) tokens, which matches how upstream
 * providers publish pricing. The table is operator-configurable so a shared
 * gateway can attribute cost per model without shipping provider-specific
 * assumptions in code.
 *
 * IMPORTANT: an unknown model yields the sentinel `"unknown"`, never `0`. A
 * missing price must not be silently treated as a free model — the ledger and
 * the USD budget both record it as unknown so accounting never parks charges
 * at zero.
 */

export interface ModelPrice {
  /** USD per one million input (prompt) tokens. */
  inputUsdPer1m: number;
  /** USD per one million output (completion) tokens. */
  outputUsdPer1m: number;
}

export type ModelPriceTable = Readonly<Record<string, Readonly<ModelPrice>>>;

/** A small, neutral starter table; operators are expected to override it. */
export const DEFAULT_MODEL_PRICES: ModelPriceTable = {
  "claude-3-5-haiku-latest": { inputUsdPer1m: 0.8, outputUsdPer1m: 4.0 },
  "claude-3-5-sonnet-latest": { inputUsdPer1m: 3.0, outputUsdPer1m: 15.0 },
  "gpt-4o-mini": { inputUsdPer1m: 0.15, outputUsdPer1m: 0.6 },
  "gpt-4o": { inputUsdPer1m: 2.5, outputUsdPer1m: 10.0 },
} as const;

export const UNKNOWN_COST = "unknown" as const;
export type CostEstimate = number | typeof UNKNOWN_COST;

function parseTokens(value: unknown): number | typeof UNKNOWN_COST {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
    return Math.floor(value);
  }
  return UNKNOWN_COST;
}

/**
 * Estimates the USD cost of a completion. Returns `"unknown"` when the model
 * is not in the price table, when no prompt or completion token counts are
 * known, or when a token count is not a finite non-negative number. This
 * never returns `Infinity`/`NaN` and never guesses a zero price.
 */
export function estimateUsdCost(
  table: ModelPriceTable,
  model: string,
  promptTokens: number | typeof UNKNOWN_COST,
  completionTokens: number | typeof UNKNOWN_COST,
): CostEstimate {
  const price = table[model];
  if (!price) return UNKNOWN_COST;
  const prompt = parseTokens(promptTokens);
  const completion = parseTokens(completionTokens);
  if (prompt === UNKNOWN_COST && completion === UNKNOWN_COST) return UNKNOWN_COST;
  const inputCost = prompt === UNKNOWN_COST ? 0 : (prompt / 1_000_000) * price.inputUsdPer1m;
  const outputCost = completion === UNKNOWN_COST ? 0 : (completion / 1_000_000) * price.outputUsdPer1m;
  return roundUsd(inputCost + outputCost);
}

/** Rounds to the micro-dollar so floats stay stable and ledger-comparable. */
export function roundUsd(value: number): number {
  return Math.round((value + Number.EPSILON) * 1_000_000) / 1_000_000;
}

/**
 * Parses a JSON price table (e.g. from an env var). Invalid or non-finite
 * values for an entry drop that entry; an invalid overall shape returns
 * undefined so callers can fail closed on bad configuration.
 */
export function parseModelPriceTable(raw: unknown): ModelPriceTable | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const table: Record<string, ModelPrice> = {};
  for (const [model, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
    const { inputUsdPer1m, outputUsdPer1m } = value as Record<string, unknown>;
    if (
      typeof inputUsdPer1m !== "number" || !Number.isFinite(inputUsdPer1m) || inputUsdPer1m < 0 ||
      typeof outputUsdPer1m !== "number" || !Number.isFinite(outputUsdPer1m) || outputUsdPer1m < 0
    ) {
      return undefined;
    }
    table[model] = { inputUsdPer1m, outputUsdPer1m };
  }
  return table;
}