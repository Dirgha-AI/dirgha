/**
 * Silence endpointing (VAD-lite) for hands-free recording.
 *
 * Ported from Sancho's tiered voice transport (apps/web/src/voice/transport.ts):
 * once speech has been heard, ~3 s of silence finishes the take automatically;
 * a take with no speech flushes after 12 s; a hard cap bounds the recording.
 * The level is RMS on a 0..1 scale (Sancho measured it on the byte-domain
 * 0..1 scale; here it is computed from 16-bit PCM samples), and the speech
 * trigger stays low (0.02) so quiet speech still counts.
 */

export const SPEECH_RMS_THRESHOLD = 0.02;
export const SILENCE_ENDPOINT_MS = 3000;
export const NO_SPEECH_TIMEOUT_MS = 12_000;
export const MAX_TAKE_MS = 60_000;

/** RMS level 0..1 of little-endian signed 16-bit PCM bytes. */
export function rmsLevel(pcm16: Uint8Array): number {
  const samples = Math.floor(pcm16.byteLength / 2);
  if (samples === 0) return 0;
  let sum = 0;
  for (let i = 0; i < samples; i += 1) {
    const lo = pcm16[i * 2] ?? 0;
    const hi = pcm16[i * 2 + 1] ?? 0;
    let value = (hi << 8) | lo;
    if (value >= 0x8000) value -= 0x10000;
    const normalized = value / 32768;
    sum += normalized * normalized;
  }
  return Math.sqrt(sum / samples);
}

export type EndpointDecision = "continue" | "stop" | "no_speech";

export interface EndpointDetectorOptions {
  readonly speechThreshold?: number;
  readonly silenceMs?: number;
  readonly noSpeechTimeoutMs?: number;
  readonly maxDurationMs?: number;
}

export interface EndpointDetector {
  pushLevel(level: number, nowMs: number): EndpointDecision;
  heardSpeech(): boolean;
  startedAtMs(): number;
}

export function createEndpointDetector(options: EndpointDetectorOptions = {}): EndpointDetector {
  const speechThreshold = options.speechThreshold ?? SPEECH_RMS_THRESHOLD;
  const silenceMs = options.silenceMs ?? SILENCE_ENDPOINT_MS;
  const noSpeechTimeoutMs = options.noSpeechTimeoutMs ?? NO_SPEECH_TIMEOUT_MS;
  const maxDurationMs = options.maxDurationMs ?? MAX_TAKE_MS;
  let startedAt: number | null = null;
  let heard = false;
  let silenceSinceMs: number | null = null;

  return {
    pushLevel(level: number, nowMs: number): EndpointDecision {
      if (startedAt === null) startedAt = nowMs;
      if (nowMs - startedAt >= maxDurationMs) return "stop";
      if (level > speechThreshold) {
        heard = true;
        silenceSinceMs = null;
        return "continue";
      }
      if (heard) {
        silenceSinceMs ??= nowMs;
        if (nowMs - silenceSinceMs >= silenceMs) return "stop";
        return "continue";
      }
      if (nowMs - startedAt > noSpeechTimeoutMs) return "no_speech";
      return "continue";
    },
    heardSpeech: () => heard,
    startedAtMs: () => startedAt ?? 0,
  };
}
