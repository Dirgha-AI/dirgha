/**
 * Shared voice contracts for the Dirgha CLI.
 *
 * Ported from Sancho's provider interfaces (apps/api/src/providers/types.ts)
 * with the clinician-specific fields (consentId, fixtureId) removed: the CLI
 * has no consent ledger, and audio leaves the machine only to the provider the
 * user selected for that command.
 */

export interface AsrSegment {
  readonly text: string;
  readonly startMs?: number;
  readonly endMs?: number;
  /** Provider score in [0, 1], or null when the provider emits none. */
  readonly confidence: number | null;
  readonly languageTag?: string;
}

export interface AsrTranscription {
  readonly provider: string;
  readonly model: string;
  readonly transcript: string;
  /** Worst (minimum) segment score when segments exist; absent when unknown. */
  readonly confidence?: number;
  readonly languageTag?: string;
  readonly segments?: readonly AsrSegment[];
}

export interface AsrStreamEvent {
  readonly provider: string;
  readonly model: string;
  readonly kind: "interim" | "final";
  readonly text: string;
  readonly confidence: number | null;
  readonly languageTag?: string;
  readonly segment?: AsrSegment;
  readonly segments?: readonly AsrSegment[];
  readonly utteranceIndex?: number;
}

export interface AsrCall {
  readonly audio: Uint8Array;
  readonly languageTag: string;
  readonly signal: AbortSignal;
  readonly filename?: string;
}

export interface AsrProvider {
  readonly id: string;
  readonly model: string;
  transcribe(call: AsrCall): Promise<AsrTranscription>;
  /**
   * Optional native streaming path: interim transcripts as they arrive, then
   * a final event per utterance. Providers without it are served by the batch
   * fallback in `asr-stream.ts` (one final event, no invented interims).
   */
  readonly transcribeStream?: (call: AsrCall) => AsyncIterable<AsrStreamEvent>;
}

export interface TtsCall {
  readonly text: string;
  readonly languageTag: string;
  readonly signal: AbortSignal;
  readonly voice?: string;
}

export interface TtsSynthesis {
  readonly provider: string;
  readonly model: string;
  readonly audio: Uint8Array;
  readonly mime: string;
}

export interface TtsProvider {
  readonly id: string;
  readonly model: string;
  speak(call: TtsCall): Promise<TtsSynthesis>;
}

export interface VoiceAttempt {
  readonly provider: string;
  readonly model: string;
  readonly ok: boolean;
  readonly errorCode?: string;
  readonly errorMessage?: string;
  readonly durationMs?: number;
}
