/**
 * Follow-up prompts offered after a Turn finishes.
 *
 * A recommendation is a prompt, not an action: accepting a card puts its text
 * in the composer so the reader decides whether to send it. That keeps the
 * cards honest about what they do and keeps every provider — local rules
 * today, a model later — behind one small interface.
 */

/** Why a card was offered. Stable, so the surface can order and style it. */
export const RECOMMENDATION_KINDS = [
  "explain-diff",
  "add-tests",
  "fix-tests",
  "open-file",
  "diagnose",
  "verify",
  "summarize",
  "review-changes",
  "next-step",
] as const;

export type RecommendationKind = (typeof RECOMMENDATION_KINDS)[number];

export interface Recommendation {
  /** Stable within a Thread and Turn: `${turnId}:${kind}[:${path}]`. */
  id: string;
  kind: RecommendationKind;
  /** Short label on the card. */
  title: string;
  /** The follow-up prompt an accepted card inserts into the composer. */
  prompt: string;
  /** The file the card points at, when the context has one. */
  path?: string;
}

/**
 * What a finished Turn leaves behind, reduced to the facts a provider may use.
 * Nothing here is model output or a network result: it is the transcript the
 * desktop already holds.
 */
export interface RecommendationContext {
  turnId: string;
  /** How the Turn ended. */
  status: "completed" | "failed" | "interrupted";
  /** What the reader asked for. */
  instruction: string;
  /** Paths the Turn changed, in the order it touched them, unique, capped. */
  changedFiles: string[];
  /** At least one diff item was recorded. */
  hasDiff: boolean;
  /** The last command the Turn ran, if any. */
  lastCommand: string | null;
  /** The Turn's last test result, if it ran one. */
  testOutcome: "passed" | "failed" | null;
  /** The Turn recorded an error it did not recover from. */
  failed: boolean;
}

export interface RecommendationRequest {
  context: RecommendationContext;
  signal?: AbortSignal;
}

/**
 * Injectable source of recommendations. Production ships the deterministic
 * local rules; tests inject fakes, and a model-backed provider can join later
 * without the surface changing.
 */
export interface RecommendationProvider {
  recommend(request: RecommendationRequest): Promise<Recommendation[]>;
}

/** Noise in a provider reply is dropped rather than rendered. */
export const MAX_RECOMMENDATIONS = 4;
