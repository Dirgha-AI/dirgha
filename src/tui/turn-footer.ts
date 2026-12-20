/**
 * Per-turn footer formatter.
 *
 * Renders the usage summary shown after a turn completes:
 *   in <tokens> · out <tokens> · <rate> tok/s · context <pct>% (<used>/<window>)
 *
 * Every field is optional. Missing or non-finite data is rendered as an
 * explicit em-dash (`—`) instead of a fabricated zero so the footer never
 * claims a measurement the provider did not supply.
 */

export interface TurnFooterInput {
  inputTokens?: number | null;
  outputTokens?: number | null;
  durationMs?: number | null;
  /** Tokens occupying the model context for the latest request. */
  contextTokens?: number | null;
  /** Model context window in tokens. */
  contextWindow?: number | null;
}

const UNKNOWN = "—";

function isFiniteNonNegative(value: number | null | undefined): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

export function formatTokenCount(n: number): string {
  if (!Number.isFinite(n) || n < 0) return UNKNOWN;
  if (n < 1000) return String(Math.round(n));
  if (n < 1_000_000) {
    const thousands = n / 1000;
    return thousands >= 100
      ? `${Math.round(thousands)}k`
      : `${thousands.toFixed(1)}k`;
  }
  return `${(n / 1_000_000).toFixed(2)}M`;
}

export function formatTurnFooter(input: TurnFooterInput): string {
  const inputLabel = isFiniteNonNegative(input.inputTokens)
    ? formatTokenCount(input.inputTokens)
    : UNKNOWN;
  const outputLabel = isFiniteNonNegative(input.outputTokens)
    ? formatTokenCount(input.outputTokens)
    : UNKNOWN;

  const rateLabel = (() => {
    if (
      !isFiniteNonNegative(input.outputTokens) ||
      !isFiniteNonNegative(input.durationMs) ||
      input.durationMs <= 0
    ) {
      return "tok/s " + UNKNOWN;
    }
    const rate = Math.round((input.outputTokens / input.durationMs) * 1000);
    return `${rate} tok/s`;
  })();

  const contextLabel = (() => {
    if (
      !isFiniteNonNegative(input.contextTokens) ||
      !isFiniteNonNegative(input.contextWindow) ||
      input.contextWindow <= 0
    ) {
      return `context ${UNKNOWN}`;
    }
    const pct = Math.round((input.contextTokens / input.contextWindow) * 100);
    return `context ${pct}% (${formatTokenCount(input.contextTokens)}/${formatTokenCount(input.contextWindow)})`;
  })();

  return `in ${inputLabel} · out ${outputLabel} · ${rateLabel} · ${contextLabel}`;
}
