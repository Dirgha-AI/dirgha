/**
 * OpenAI-compatible multipart ASR (Groq, OpenAI, custom whisper-http).
 *
 * Ported from Sancho's apps/api/src/providers/whisper-http.ts and the Groq /
 * OpenAI paths that lived inline in the Dirgha CLI. The key appears only in
 * the Authorization header; verbose_json is requested so segment timings,
 * worst-segment confidence and a detected language ride the batch result when
 * the endpoint supplies them (text-only replies still parse).
 */

import { aggregateSegmentConfidence, parseWhisperSegments } from "../asr-stream.js";
import { detectAudioFormat } from "../audio-format.js";
import { ProviderHttpError } from "../errors.js";
import type { AsrCall, AsrProvider, AsrTranscription } from "../types.js";

export const GROQ_WHISPER_URL = "https://api.groq.com/openai/v1/audio/transcriptions";
export const OPENAI_WHISPER_URL = "https://api.openai.com/v1/audio/transcriptions";
export const GROQ_DEFAULT_MODEL = "whisper-large-v3-turbo";
export const OPENAI_DEFAULT_MODEL = "whisper-1";
export const WHISPER_HTTP_DEFAULT_MODEL = "whisper-1";

export interface WhisperProviderOptions {
  readonly id: string;
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly model: string;
  readonly fetch?: typeof fetch;
  /** Request verbose_json + segment timestamps (Groq/OpenAI). Custom endpoints use json. */
  readonly verbose?: boolean;
}

function expectRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new ProviderHttpError(502);
  return value as Record<string, unknown>;
}

function baseLanguage(languageTag: string): string | undefined {
  const base = languageTag.trim().split("-")[0]?.toLowerCase();
  return base && /^[a-z]{2,3}$/.test(base) ? base : undefined;
}

/** A language tag we can honestly forward: a code-shaped value, never a full name like "english". */
function codeShapedLanguage(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return /^[a-z]{2,3}(-[A-Za-z]{2,8})*$/i.test(trimmed) ? trimmed : undefined;
}

export function createWhisperProvider(options: WhisperProviderOptions): AsrProvider {
  const send = options.fetch ?? globalThis.fetch;
  const verbose = options.verbose ?? true;
  return {
    id: options.id,
    model: options.model,
    async transcribe(call: AsrCall): Promise<AsrTranscription> {
      const format = detectAudioFormat(call.audio);
      const form = new FormData();
      form.append("file", new Blob([new Uint8Array(call.audio)], { type: format.mime }), call.filename ?? `audio.${format.ext}`);
      form.append("model", options.model);
      form.append("response_format", verbose ? "verbose_json" : "json");
      if (verbose) form.append("timestamp_granularities[]", "segment");
      const language = baseLanguage(call.languageTag);
      if (language !== undefined) form.append("language", language);

      const headers = new Headers();
      headers.set("Authorization", `Bearer ${options.apiKey}`);
      const response = await send(options.baseUrl, { method: "POST", headers, body: form, signal: call.signal });
      if (!response.ok) throw new ProviderHttpError(response.status);
      let json: unknown;
      try {
        json = (await response.json()) as unknown;
      } catch {
        throw new ProviderHttpError(502);
      }
      const reply = expectRecord(json);
      const text = typeof reply.text === "string" ? reply.text : typeof reply.transcript === "string" ? reply.transcript : undefined;
      if (text === undefined) throw new ProviderHttpError(502);
      const segments = parseWhisperSegments(reply.segments);
      const confidence = segments === undefined ? null : aggregateSegmentConfidence(segments);
      const languageTag = codeShapedLanguage(reply.language);
      return {
        provider: options.id,
        model: options.model,
        transcript: text.trim(),
        ...(confidence === null ? {} : { confidence }),
        ...(languageTag === undefined ? {} : { languageTag }),
        ...(segments === undefined ? {} : { segments }),
      };
    },
  };
}
