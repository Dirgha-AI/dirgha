/**
 * Pluggable text-to-speech adapter contract for voice read-back.
 *
 * Ported from Sancho's apps/web/src/voice/ttsAdapter.ts. The CLI never calls
 * a speech engine directly: it speaks through `TtsAdapter`, so tests inject
 * `FakeTtsAdapter`, an offline device uses a local engine only, and a machine
 * with no TTS reports `unavailable` honestly instead of pretending to speak.
 * No transcript or audio metadata is logged: adapters emit sanitized
 * telemetry (locale, adapter name, outcome, timing) through `voiceTelemetry`.
 */

import type { VoiceTelemetryOutcome, VoiceTelemetrySink } from "./telemetry.js";

export type TtsOutcome = "ended" | "stopped" | "unavailable" | "failed" | "blocked";

export type TtsUnavailableReason = "no_speech_synthesis" | "no_matching_voice" | "no_local_voice_offline";

export type TtsAvailability =
  | { readonly available: true }
  | { readonly available: false; readonly reason: TtsUnavailableReason };

export interface TtsSpeakOptions {
  readonly text: string;
  readonly languageTag: string;
  readonly signal?: AbortSignal;
  readonly onStart?: () => void;
  readonly onEnd?: () => void;
}

export interface TtsAdapter {
  readonly name: string;
  /** True when this adapter can speak without any network path. */
  readonly offlineCapable: boolean;
  availability(): TtsAvailability;
  speak(options: TtsSpeakOptions): Promise<TtsOutcome>;
  stop(): void;
}

export function resolveSpeechLocale(languageTag: string): string {
  const tag = languageTag.toLowerCase();
  if (tag === "hi" || tag === "hi-latn" || tag.startsWith("hi-")) return "hi-IN";
  if (tag === "ta" || tag.startsWith("ta-")) return "ta-IN";
  if (tag === "ar" || tag.startsWith("ar-")) return "ar-SA";
  return "en-IN";
}

export interface SpeechVoiceLike {
  readonly lang: string;
  readonly name: string;
  readonly localService?: boolean;
}

/** Picks a voice for a locale, preferring an on-device voice when available. */
export function pickVoiceForLocale<T extends SpeechVoiceLike>(voices: readonly T[], locale: string): T | null {
  if (voices.length === 0) return null;
  const target = locale.toLowerCase();
  const base = target.split("-")[0] ?? "en";
  const exact = voices.filter((voice) => voice.lang.toLowerCase().replace("_", "-") === target);
  const prefix = voices.filter((voice) => {
    const lang = voice.lang.toLowerCase().replace("_", "-");
    return lang.startsWith(`${base}-`) || lang === base;
  });
  const pool = exact.length > 0 ? exact : prefix;
  if (pool.length === 0) return null;
  return pool.find((voice) => voice.localService === true) ?? pool[0] ?? null;
}

export interface FakeTtsOptions {
  readonly available?: boolean;
  readonly unavailableReason?: TtsUnavailableReason;
  readonly offlineCapable?: boolean;
  /** When true, `speak` stays pending until `releaseAll()` or `stop()`. */
  readonly holdOpen?: boolean;
  readonly fail?: boolean;
  readonly blocked?: boolean;
  readonly startLatencyMs?: number;
  readonly clock?: { advance(ms: number): void };
  readonly now?: () => number;
  readonly telemetry?: VoiceTelemetrySink;
}

/**
 * Scripted test double. It records only closed-set metadata (adapter, locale,
 * outcome, timing) — never the spoken text — mirroring production telemetry.
 */
export class FakeTtsAdapter implements TtsAdapter {
  readonly name = "fake";
  readonly offlineCapable: boolean;
  readonly metadata: { readonly locale: string; readonly outcome: TtsOutcome; readonly timeToStartMs: number }[] = [];
  speakCalls = 0;
  stopCalls = 0;
  private readonly options: FakeTtsOptions;
  private readonly pending: ((outcome: TtsOutcome) => void)[] = [];

  constructor(options: FakeTtsOptions = {}) {
    this.options = options;
    this.offlineCapable = options.offlineCapable ?? true;
  }

  availability(): TtsAvailability {
    if (this.options.available === false) {
      return { available: false, reason: this.options.unavailableReason ?? "no_speech_synthesis" };
    }
    return { available: true };
  }

  speak(options: TtsSpeakOptions): Promise<TtsOutcome> {
    this.speakCalls += 1;
    const locale = resolveSpeechLocale(options.languageTag);
    const startedAt = this.options.now?.() ?? 0;
    if (this.availability().available === false) {
      this.metadata.push({ locale, outcome: "unavailable", timeToStartMs: 0 });
      return Promise.resolve("unavailable");
    }
    if (options.signal?.aborted) {
      this.metadata.push({ locale, outcome: "stopped", timeToStartMs: 0 });
      return Promise.resolve("stopped");
    }
    if (this.options.fail === true) {
      this.metadata.push({ locale, outcome: "failed", timeToStartMs: 0 });
      return Promise.resolve("failed");
    }
    if (this.options.blocked === true) {
      this.metadata.push({ locale, outcome: "blocked", timeToStartMs: 0 });
      return Promise.resolve("blocked");
    }
    const latency = this.options.startLatencyMs ?? 0;
    if (latency > 0) this.options.clock?.advance(latency);
    options.onStart?.();
    const timeToStartMs = Math.max(0, (this.options.now?.() ?? startedAt + latency) - startedAt);

    if (this.options.holdOpen === true) {
      return new Promise<TtsOutcome>((resolve) => {
        let done = false;
        const settle = (outcome: TtsOutcome): void => {
          if (done) return;
          done = true;
          this.metadata.push({ locale, outcome, timeToStartMs });
          if (outcome === "ended" || outcome === "stopped") options.onEnd?.();
          this.options.telemetry?.record({
            surface: "readback",
            locale,
            adapter: this.name,
            outcome: outcome as VoiceTelemetryOutcome,
            atMs: startedAt + timeToStartMs,
            timeToStartMs,
          });
          resolve(outcome);
        };
        this.pending.push(settle);
        options.signal?.addEventListener?.("abort", () => settle("stopped"), { once: true });
      });
    }
    this.metadata.push({ locale, outcome: "ended", timeToStartMs });
    options.onEnd?.();
    return Promise.resolve("ended");
  }

  /** Settles every held utterance (tests use "ended"). */
  releaseAll(outcome: TtsOutcome = "ended"): void {
    const list = this.pending.splice(0);
    for (const settle of list) settle(outcome);
  }

  stop(): void {
    this.stopCalls += 1;
    const list = this.pending.splice(0);
    for (const settle of list) settle("stopped");
  }
}
