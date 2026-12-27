/**
 * Voice intents — final transcripts only.
 *
 * Ported from Sancho's apps/web/src/clinician/model/voiceIntent.ts. A speech
 * engine implements `VoiceIntentProvider`; consumers only ever act on
 * **final** transcripts. Non-final partials are ignored by construction
 * (`transcribeFinal` returns null), so a half-heard intent can never confirm
 * or discard a pending dictation.
 */

export interface VoiceIntentProvider {
  transcribeOnce(): Promise<{ readonly text: string; readonly final: boolean }>;
}

/** Returns the trimmed final transcript, or null for non-final/empty results. */
export async function transcribeFinal(provider: VoiceIntentProvider): Promise<string | null> {
  const result = await provider.transcribeOnce();
  if (!result.final) return null;
  const text = result.text.trim();
  return text === "" ? null : text;
}

/** Confirm phrases (Sancho's set, unchanged). */
export const CONFIRM_PHRASES: ReadonlySet<string> = new Set(["confirm", "confirm approval", "approve"]);

/** Reject phrases for the CLI pending-confirm flow. */
export const REJECT_PHRASES: ReadonlySet<string> = new Set(["cancel", "reject", "discard", "stop"]);

export interface VoiceConfirmEvent {
  readonly type: "confirm";
  readonly via: "voice";
  readonly nowMs: number;
}

export interface VoiceRejectEvent {
  readonly type: "reject";
  readonly via: "voice";
  readonly nowMs: number;
}

/** Builds a voice `confirm` event when the final transcript is a confirm phrase. */
export function confirmEventFromText(text: string, nowMs: number): VoiceConfirmEvent | null {
  if (!CONFIRM_PHRASES.has(text.trim().toLowerCase())) return null;
  return { type: "confirm", via: "voice", nowMs };
}

/** Builds a voice `reject` event when the final transcript is a reject phrase. */
export function rejectEventFromText(text: string, nowMs: number): VoiceRejectEvent | null {
  if (!REJECT_PHRASES.has(text.trim().toLowerCase())) return null;
  return { type: "reject", via: "voice", nowMs };
}

export type VoiceIntent = { readonly kind: "confirm" } | { readonly kind: "reject" };

/** Classifies a final transcript as a confirm/reject intent, or null for ordinary speech. */
export function voiceIntentFromText(text: string): VoiceIntent | null {
  const normalized = text.trim().toLowerCase();
  if (CONFIRM_PHRASES.has(normalized)) return { kind: "confirm" };
  if (REJECT_PHRASES.has(normalized)) return { kind: "reject" };
  return null;
}
