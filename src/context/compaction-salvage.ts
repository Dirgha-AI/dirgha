/**
 * Salvage a summary truncated by the output token cap.
 *
 * A summariser that stops on the token cap used to be rejected outright,
 * which can deadlock a session at the context wall. A truncated summary that
 * still carries enough usable text is accepted after dropping its trailing
 * partial section, with a truncation note. A tool call inside a summary is
 * still rejected: a summary is text, never an action.
 */

/** Minimum usable length for a summary salvaged from a length stop. */
export const MIN_SALVAGEABLE_SUMMARY_CHARS = 500;

/**
 * Drop the trailing partial section of a summary cut off by a length stop.
 * Returns undefined when too little survives to be worth keeping.
 */
export function salvageTruncatedSummary(text: string): string | undefined {
  const lastSectionStart = text.lastIndexOf("\n## ");
  const body = (lastSectionStart > 0 ? text.slice(0, lastSectionStart) : text).trimEnd();
  if (body.length < MIN_SALVAGEABLE_SUMMARY_CHARS) return undefined;
  return `${body}\n\n[summary truncated: generation hit the token cap]`;
}

export interface SummarizationResponse {
  text: string;
  /** Canonical stop reason of the summariser turn, when known. */
  stopReason?: string;
  /** True when the summariser emitted a tool call. */
  hasToolCalls?: boolean;
}

export interface SummarizationResolution {
  failure?: string;
  text?: string;
  salvaged?: boolean;
}

/**
 * Decide what to do with one summariser response:
 *   - tool call → failure;
 *   - length stop with enough usable text → salvaged text;
 *   - length stop with a fragment → failure;
 *   - error/aborted → undefined (caller keeps its existing fallback);
 *   - normal → undefined (caller uses the text as-is).
 */
export function resolveSummarization(
  response: SummarizationResponse,
  label: string,
): SummarizationResolution | undefined {
  if (response.stopReason === "error" || response.stopReason === "aborted") return undefined;
  if (response.hasToolCalls) {
    return { failure: `${label} attempted to call a tool` };
  }
  if (response.stopReason === "max_tokens" || response.stopReason === "length") {
    const salvaged = salvageTruncatedSummary(response.text);
    if (salvaged === undefined) {
      return {
        failure: `${label} failed: generation hit the token cap before producing a usable summary`,
      };
    }
    return { text: salvaged, salvaged: true };
  }
  return undefined;
}
