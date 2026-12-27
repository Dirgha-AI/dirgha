/**
 * Dictation state machine (ported from Sancho's
 * apps/web/src/clinician/model/dictation.ts, with the clinician target
 * removed).
 *
 * A dictation result is only a draft: it stays in `pending_confirm` until the
 * user explicitly confirms or rejects it. Rejecting (or a repair result)
 * never applies the text; confirming applies it. Empty, non-final and
 * low-confidence results go to `repair` instead of `pending_confirm`.
 */

import { evaluateTranscriptResult, withinLatencyBudget } from "./voice-ux.js";
import type { VoiceRepairReason } from "./telemetry.js";

export type DictationStatus = "dictating" | "pending_confirm" | "repair" | "confirmed" | "rejected" | "unavailable";

export interface DictationResult {
  readonly text: string;
  readonly confidence?: number | null;
  /** Defaults to true; a non-final result is never applied. */
  readonly final?: boolean;
}

export interface DictationSession {
  readonly status: DictationStatus;
  readonly text?: string;
  readonly repairReason?: VoiceRepairReason;
  readonly startedAtMs?: number;
  readonly confidence?: number | null;
  readonly provider?: string;
  readonly model?: string;
  readonly languageTag?: string;
  readonly unavailableReason?: string;
}

export function beginDictation(nowMs = 0): DictationSession {
  return { status: "dictating", startedAtMs: nowMs };
}

export function receiveDictation(
  session: DictationSession,
  result: DictationResult,
  nowMs = session.startedAtMs ?? 0,
): DictationSession {
  if (result.final === false) {
    return { ...session, status: "repair", repairReason: "empty", text: undefined, startedAtMs: nowMs };
  }
  const evaluation = evaluateTranscriptResult({ text: result.text, confidence: result.confidence ?? null });
  if (evaluation.kind === "repair") {
    return { ...session, status: "repair", repairReason: evaluation.reason, text: undefined, startedAtMs: nowMs };
  }
  return {
    ...session,
    status: "pending_confirm",
    text: evaluation.text,
    confidence: result.confidence ?? null,
    startedAtMs: nowMs,
  };
}

export function confirmDictation(session: DictationSession): DictationSession {
  if (session.status !== "pending_confirm" || session.text === undefined || session.text.trim() === "") return session;
  return { ...session, status: "confirmed" };
}

export function rejectDictation(session: DictationSession): DictationSession {
  if (session.status === "confirmed") return session;
  return { ...session, status: "rejected", text: undefined };
}

export function markDictationUnavailable(session: DictationSession, reason: string): DictationSession {
  return { ...session, status: "unavailable", unavailableReason: reason, text: undefined };
}

/** Budget check helper for the UI layer: dictation apply should stay snappy. */
export function dictationApplyWithinBudget(startedAtMs: number, nowMs: number): boolean {
  return withinLatencyBudget("dictationApply", startedAtMs, nowMs);
}
