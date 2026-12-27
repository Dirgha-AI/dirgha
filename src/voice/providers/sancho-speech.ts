/**
 * Self-hosted CPU speech service adapter (`sancho-speech` FastAPI service:
 * Whisper-small ASR at `POST /v1/stt` and Piper TTS at `POST /v1/tts`).
 *
 * Ported from Sancho's apps/api/src/providers/sancho-speech.ts. The service
 * URL comes from `--base-url` or DIRGHA_SPEECH_URL; no key is required.
 */

import { aggregateSegmentConfidence, normalizeConfidence, parseAsrSegments } from "../asr-stream.js";
import { detectAudioFormat } from "../audio-format.js";
import { ProviderHttpError } from "../errors.js";
import type { AsrCall, AsrProvider, AsrTranscription, TtsCall, TtsProvider, TtsSynthesis } from "../types.js";

export const SANCHO_SPEECH_DEFAULTS = {
  provider: "sancho-speech",
  ttsProvider: "sancho-speech-tts",
  asrPath: "/v1/stt",
  ttsPath: "/v1/tts",
  asrModel: "whisper-small",
  ttsModel: "piper-hi-pratham",
} as const;

export interface SanchoSpeechOptions {
  readonly baseUrl: string;
  readonly fetch?: typeof fetch;
  readonly model?: string;
}

function resolveBaseUrl(baseUrl: string): string {
  const normalized = baseUrl.trim().replace(/\/+$/, "");
  if (normalized.length === 0) {
    throw new Error("sancho-speech baseUrl must not be blank");
  }
  return normalized;
}

function expectRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new ProviderHttpError(502);
  }
  return value as Record<string, unknown>;
}

/**
 * Extracts the primary language subtag (e.g. `hi-Latn` -> `hi`, `hi-IN` -> `hi`)
 * while preserving bare codes such as `hi` or `en`.
 */
function normalizeLanguage(languageTag: string): string {
  const trimmed = languageTag.trim();
  const base = trimmed.split("-")[0] ?? "";
  return (base.length > 0 ? base : trimmed).toLowerCase();
}

/** Creates a multipart ASR adapter targeting `POST {baseUrl}/v1/stt`. */
export function createSanchoSpeechAsrProvider(options: SanchoSpeechOptions): AsrProvider {
  const baseUrl = resolveBaseUrl(options.baseUrl);
  const fetchImpl = options.fetch;
  const model = options.model ?? SANCHO_SPEECH_DEFAULTS.asrModel;

  return {
    id: SANCHO_SPEECH_DEFAULTS.provider,
    model,
    async transcribe(call: AsrCall): Promise<AsrTranscription> {
      const format = detectAudioFormat(call.audio);
      const form = new FormData();
      form.append("audio", new Blob([new Uint8Array(call.audio)], { type: format.mime }), call.filename ?? `audio.${format.ext}`);
      form.append("language", normalizeLanguage(call.languageTag));
      form.append("final", "true");

      const send = fetchImpl ?? globalThis.fetch;
      const response = await send(`${baseUrl}${SANCHO_SPEECH_DEFAULTS.asrPath}`, {
        method: "POST",
        body: form,
        signal: call.signal,
      });
      if (!response.ok) {
        throw new ProviderHttpError(response.status);
      }

      let json: unknown;
      try {
        json = (await response.json()) as unknown;
      } catch {
        throw new ProviderHttpError(502);
      }
      const reply = expectRecord(json);
      if (typeof reply.text !== "string") {
        throw new ProviderHttpError(502);
      }

      // Forward detection detail only when the service actually sends it
      // (`language` on every reply today; `confidence`/`segments` when a
      // service build provides them). Malformed scores drop to absent, never
      // to a guessed number.
      const segments = parseAsrSegments(reply.segments);
      const confidence =
        normalizeConfidence(reply.confidence) ?? (segments === undefined ? null : aggregateSegmentConfidence(segments));
      const languageTag =
        typeof reply.language === "string" && reply.language.trim().length > 0 ? reply.language.trim() : undefined;
      return {
        provider: SANCHO_SPEECH_DEFAULTS.provider,
        model,
        transcript: reply.text,
        ...(confidence === null ? {} : { confidence }),
        ...(languageTag === undefined ? {} : { languageTag }),
        ...(segments === undefined ? {} : { segments }),
      };
    },
  };
}

/** Creates a JSON-to-WAV TTS adapter targeting `POST {baseUrl}/v1/tts`. */
export function createSanchoSpeechTtsProvider(options: SanchoSpeechOptions): TtsProvider {
  const baseUrl = resolveBaseUrl(options.baseUrl);
  const fetchImpl = options.fetch;
  const model = options.model ?? SANCHO_SPEECH_DEFAULTS.ttsModel;

  return {
    id: SANCHO_SPEECH_DEFAULTS.ttsProvider,
    model,
    async speak(call: TtsCall): Promise<TtsSynthesis> {
      const send = fetchImpl ?? globalThis.fetch;
      const response = await send(`${baseUrl}${SANCHO_SPEECH_DEFAULTS.ttsPath}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "audio/wav",
        },
        body: JSON.stringify({
          text: call.text,
          language: normalizeLanguage(call.languageTag),
        }),
        signal: call.signal,
      });
      if (!response.ok) {
        throw new ProviderHttpError(response.status);
      }

      const buf = await response.arrayBuffer();
      if (buf.byteLength === 0) {
        throw new ProviderHttpError(502);
      }

      return {
        provider: SANCHO_SPEECH_DEFAULTS.ttsProvider,
        model,
        audio: new Uint8Array(buf),
        mime: "audio/wav",
      };
    },
  };
}
