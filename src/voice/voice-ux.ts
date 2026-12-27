/**
 * Pure voice UX state: transcript repair evaluation, hold-to-talk / tap-mirror
 * gesture machine, spoken read-back controller with barge-in stop, and latency
 * budgets.
 *
 * Ported from Sancho's apps/web/src/voice/voiceUx.ts. All timing uses an
 * injected clock (`now`) so tests can pin budgets with a fake clock. Nothing
 * here logs transcript text: telemetry goes through the allowlisted
 * `voiceTelemetry` sanitizer.
 */

import type { TtsAdapter, TtsOutcome } from "./tts-adapter.js";
import type { VoiceRepairReason, VoiceTelemetrySink } from "./telemetry.js";

/** Design targets from the voice UX state table (tap-to-stop under 200 ms). */
export const VOICE_LATENCY_BUDGET_MS = {
  readBackStart: 400,
  bargeInStop: 200,
  repairPrompt: 300,
  dictationApply: 250,
} as const;
export type VoiceLatencyKind = keyof typeof VOICE_LATENCY_BUDGET_MS;

export function withinLatencyBudget(kind: VoiceLatencyKind, startedAtMs: number, nowMs: number): boolean {
  const elapsed = nowMs - startedAtMs;
  return elapsed >= 0 && elapsed <= VOICE_LATENCY_BUDGET_MS[kind];
}

/** A transcript below this confidence triggers system-initiated repair. */
export const LOW_CONFIDENCE_THRESHOLD = 0.55;

export type TranscriptEvaluation =
  | { readonly kind: "accepted"; readonly text: string }
  | { readonly kind: "repair"; readonly reason: VoiceRepairReason; readonly promptKey: string };

export const REPAIR_PROMPT_KEYS: Readonly<Record<VoiceRepairReason, string>> = {
  empty: "voice.repair.empty",
  low_confidence: "voice.repair.lowConfidence",
  no_speech: "voice.repair.noSpeech",
};

export function repairPromptKey(reason: VoiceRepairReason): string {
  return REPAIR_PROMPT_KEYS[reason];
}

/**
 * Decides whether a voice result is usable or needs a system-initiated
 * repair prompt. Empty and no-speech results always repair; low confidence
 * (when the provider supplies a score) repairs instead of showing a mirror
 * that implies the words were heard clearly.
 */
export function evaluateTranscriptResult(input: {
  readonly text: string;
  readonly confidence?: number | null;
  readonly hadSpeech?: boolean;
}): TranscriptEvaluation {
  if (input.hadSpeech === false) {
    return { kind: "repair", reason: "no_speech", promptKey: repairPromptKey("no_speech") };
  }
  const text = input.text.trim();
  if (text === "") {
    return { kind: "repair", reason: "empty", promptKey: repairPromptKey("empty") };
  }
  if (
    typeof input.confidence === "number" &&
    Number.isFinite(input.confidence) &&
    input.confidence < LOW_CONFIDENCE_THRESHOLD
  ) {
    return { kind: "repair", reason: "low_confidence", promptKey: repairPromptKey("low_confidence") };
  }
  return { kind: "accepted", text };
}

/* -------------------------------------------------------------------------- */
/* Hold-to-talk with a tap mirror                                             */
/* -------------------------------------------------------------------------- */

/** Presses shorter than this are treated as a tap (latch toggled listening). */
export const HOLD_THRESHOLD_MS = 350;

export type HoldToTalkPhase = "idle" | "holding" | "toggled" | "toggled_held";

export interface HoldToTalkState {
  readonly phase: HoldToTalkPhase;
  readonly startedAtMs?: number;
}

export type HoldToTalkEvent =
  | { readonly type: "pointerDown"; readonly atMs: number }
  | { readonly type: "pointerUp"; readonly atMs: number }
  | { readonly type: "cancel" }
  | { readonly type: "keyDown"; readonly atMs: number; readonly key: string }
  | { readonly type: "keyUp"; readonly atMs: number; readonly key: string }
  | { readonly type: "escape" };

export type HoldToTalkEffect = "none" | "start" | "stop" | "latch";

export interface HoldToTalkResult {
  readonly state: HoldToTalkState;
  readonly effect: HoldToTalkEffect;
}

export const IDLE_HOLD_TO_TALK: HoldToTalkState = { phase: "idle" };

export function isHoldToTalkListening(state: HoldToTalkState): boolean {
  return state.phase !== "idle";
}

function isActivationKey(key: string): boolean {
  return key === " " || key === "Space" || key === "Enter" || key === "Spacebar";
}

function releaseHold(state: HoldToTalkState, atMs: number): HoldToTalkResult {
  if (state.phase === "holding") {
    const heldFor = Math.max(0, atMs - (state.startedAtMs ?? atMs));
    if (heldFor >= HOLD_THRESHOLD_MS) return { state: IDLE_HOLD_TO_TALK, effect: "stop" };
    return { state: { phase: "toggled" }, effect: "latch" };
  }
  if (state.phase === "toggled_held") {
    return { state: IDLE_HOLD_TO_TALK, effect: "stop" };
  }
  return { state, effect: "none" };
}

/**
 * Pure gesture reducer:
 * - press-and-hold (>= HOLD_THRESHOLD_MS) listens only while held;
 * - a quick tap latches listening on (tap mirror) and the next tap stops it;
 * - cancel / Escape stops immediately (barge-in safety).
 */
export function reduceHoldToTalk(state: HoldToTalkState, event: HoldToTalkEvent): HoldToTalkResult {
  switch (event.type) {
    case "pointerDown":
      if (state.phase === "idle") return { state: { phase: "holding", startedAtMs: event.atMs }, effect: "start" };
      if (state.phase === "toggled") return { state: { phase: "toggled_held" }, effect: "none" };
      return { state, effect: "none" };
    case "pointerUp":
      return releaseHold(state, event.atMs);
    case "keyDown":
      if (!isActivationKey(event.key)) return { state, effect: "none" };
      if (state.phase === "idle") return { state: { phase: "holding", startedAtMs: event.atMs }, effect: "start" };
      if (state.phase === "toggled") return { state: { phase: "toggled_held" }, effect: "none" };
      return { state, effect: "none" };
    case "keyUp":
      if (!isActivationKey(event.key)) return { state, effect: "none" };
      return releaseHold(state, event.atMs);
    case "cancel":
    case "escape":
      if (state.phase === "idle") return { state, effect: "none" };
      return { state: IDLE_HOLD_TO_TALK, effect: "stop" };
    default:
      return { state, effect: "none" };
  }
}

/* -------------------------------------------------------------------------- */
/* Spoken read-back controller                                                */
/* -------------------------------------------------------------------------- */

export type SpeechStatus = "idle" | "speaking" | "stopped" | "unavailable" | "failed" | "blocked";

export interface ReadBackSpeechController {
  speak(text: string, languageTag: string): Promise<TtsOutcome>;
  /** Barge-in: cancels the in-flight utterance immediately. */
  stop(): void;
  status(): SpeechStatus;
}

export interface ReadBackSpeechDeps {
  readonly now?: () => number;
  readonly telemetry?: VoiceTelemetrySink;
  readonly onStatus?: (status: SpeechStatus) => void;
  readonly budgetMs?: number;
}

function statusForOutcome(outcome: TtsOutcome): SpeechStatus {
  switch (outcome) {
    case "ended":
      return "idle";
    case "stopped":
      return "stopped";
    case "unavailable":
      return "unavailable";
    case "blocked":
      return "blocked";
    case "failed":
      return "failed";
  }
}

export function createReadBackSpeechController(
  adapter: TtsAdapter,
  deps: ReadBackSpeechDeps = {},
): ReadBackSpeechController {
  const now = deps.now ?? (() => Date.now());
  const budget = deps.budgetMs ?? VOICE_LATENCY_BUDGET_MS.readBackStart;
  let status: SpeechStatus = "idle";
  let token = 0;
  let activeAbort: AbortController | null = null;

  const setStatus = (next: SpeechStatus): void => {
    if (status === next) return;
    status = next;
    deps.onStatus?.(next);
  };

  const emit = (
    outcome: TtsOutcome,
    locale: string,
    startedAt: number,
    timeToStartMs: number | undefined,
  ): void => {
    if (deps.telemetry === undefined) return;
    const finishedAt = now();
    deps.telemetry.record({
      surface: "readback",
      locale,
      adapter: adapter.name,
      outcome,
      atMs: finishedAt,
      durationMs: Math.max(0, finishedAt - startedAt),
      ...(timeToStartMs === undefined ? {} : { timeToStartMs }),
      ...(timeToStartMs === undefined ? {} : { withinBudget: timeToStartMs <= budget }),
    });
  };

  const speak = async (text: string, languageTag: string): Promise<TtsOutcome> => {
    const trimmed = text.trim();
    if (trimmed === "") return "unavailable";
    const availability = adapter.availability();
    if (!availability.available) {
      setStatus("unavailable");
      emit("unavailable", languageTag, now(), undefined);
      return "unavailable";
    }
    // Barge-in: a new read-back supersedes any utterance still speaking.
    if (status === "speaking") {
      activeAbort?.abort();
      adapter.stop();
    }
    token += 1;
    const myToken = token;
    const abort = typeof AbortController !== "undefined" ? new AbortController() : null;
    activeAbort = abort;
    const startedAt = now();
    let firstStart: number | null = null;
    setStatus("speaking");
    let outcome: TtsOutcome;
    try {
      outcome = await adapter.speak({
        text: trimmed,
        languageTag,
        ...(abort === null ? {} : { signal: abort.signal }),
        onStart: () => {
          if (token === myToken && firstStart === null) firstStart = now();
        },
      });
    } catch {
      outcome = "failed";
    }
    if (token !== myToken) {
      // Superseded by stop() or a newer speak(); the newer call owns status.
      return "stopped";
    }
    activeAbort = null;
    const timeToStartMs = firstStart === null ? undefined : Math.max(0, firstStart - startedAt);
    setStatus(statusForOutcome(outcome));
    emit(outcome, languageTag, startedAt, timeToStartMs);
    return outcome;
  };

  const stop = (): void => {
    token += 1;
    const wasSpeaking = status === "speaking";
    activeAbort?.abort();
    activeAbort = null;
    adapter.stop();
    if (wasSpeaking) setStatus("stopped");
  };

  return {
    speak,
    stop,
    status: () => status,
  };
}

/* -------------------------------------------------------------------------- */
/* Barge-in stop control (TTS + recording)                                    */
/* -------------------------------------------------------------------------- */

export interface BargeInController {
  bargeIn(): void;
  count(): number;
}

/** One stop control that cancels both in-flight speech and an active recording. */
export function createBargeInController(deps: {
  readonly stopSpeech: () => void;
  readonly stopRecording: () => void;
}): BargeInController {
  let count = 0;
  return {
    bargeIn(): void {
      count += 1;
      deps.stopSpeech();
      deps.stopRecording();
    },
    count: () => count,
  };
}

/** Small deterministic clock for fake-clock latency tests. */
export function createManualClock(startMs = 0): { now(): number; advance(ms: number): void } {
  let current = startMs;
  return {
    now: () => current,
    advance: (ms: number): void => {
      current += ms;
    },
  };
}
