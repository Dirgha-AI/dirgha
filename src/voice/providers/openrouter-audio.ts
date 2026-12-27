/**
 * OpenRouter audio transcription (Whisper) as a real-speech ASR slice.
 *
 * Ported from Sancho's apps/api/src/providers/openrouter-audio.ts:
 * POST https://openrouter.ai/api/v1/audio/transcriptions with model
 * openai/whisper-large-v3-turbo returns { text } for multipart audio.
 * verbose_json + segment timestamps are requested so confidence/language ride
 * the batch result; replies that carry only `text` still parse.
 */

import { aggregateSegmentConfidence, parseWhisperSegments } from "../asr-stream.js";
import { detectAudioFormat } from "../audio-format.js";
import { ProviderHttpError } from "../errors.js";
import type { AsrCall, AsrProvider, AsrTranscription } from "../types.js";

export const OPENROUTER_ASR = {
  baseUrl: "https://openrouter.ai/api/v1/audio/transcriptions",
  model: "openai/whisper-large-v3-turbo",
} as const;

/** Env override for the transcription model slug (DIRGHA_OPENROUTER_ASR_MODEL). */
export function openRouterAsrModelFromEnv(env: Readonly<Record<string, string | undefined>> = process.env): string {
  const v = (env.DIRGHA_OPENROUTER_ASR_MODEL ?? "").trim();
  return v.length > 0 ? v : OPENROUTER_ASR.model;
}

export interface OpenRouterAsrOptions {
  readonly apiKey: string;
  readonly fetch?: typeof fetch;
  readonly baseUrl?: string;
  readonly model?: string;
}

/** One OpenRouter transcription. Throws ProviderHttpError on non-2xx / bad body. */
export function createOpenRouterAsrProvider(options: OpenRouterAsrOptions): AsrProvider {
  const base = options.baseUrl ?? OPENROUTER_ASR.baseUrl;
  const model = options.model ?? openRouterAsrModelFromEnv();
  const send = options.fetch ?? globalThis.fetch;
  return {
    id: "openrouter",
    model,
    async transcribe(call: AsrCall): Promise<AsrTranscription> {
      const { mime, ext } = detectAudioFormat(call.audio);
      const form = new FormData();
      form.append("file", new Blob([new Uint8Array(call.audio)], { type: mime }), call.filename ?? `take.${ext}`);
      form.append("model", model);
      form.append("response_format", "verbose_json");
      form.append("timestamp_granularities[]", "segment");
      const lang = call.languageTag.trim().split("-")[0]?.toLowerCase();
      if (lang && /^[a-z]{2,3}$/.test(lang)) form.append("language", lang);
      const response = await send(base, {
        method: "POST",
        headers: { Authorization: `Bearer ${options.apiKey}` },
        body: form,
        signal: call.signal,
      });
      if (!response.ok) throw new ProviderHttpError(response.status);
      let data: unknown;
      try {
        data = await response.json();
      } catch {
        throw new ProviderHttpError(502);
      }
      const record = data as { readonly text?: unknown; readonly segments?: unknown; readonly language?: unknown } | null;
      const text = record?.text;
      if (typeof text !== "string") throw new ProviderHttpError(502);
      const segments = parseWhisperSegments(record?.segments);
      const confidence = segments === undefined ? null : aggregateSegmentConfidence(segments);
      // Whisper verbose replies name the language in full ("english") or as a
      // code; only a code-shaped value is a language tag we can honestly forward.
      const languageTag =
        typeof record?.language === "string" && /^[a-z]{2,3}(-[A-Za-z]{2,8})*$/i.test(record.language.trim())
          ? record.language.trim()
          : undefined;
      return {
        provider: "openrouter",
        model,
        transcript: text.trim(),
        ...(confidence === null ? {} : { confidence }),
        ...(languageTag === undefined ? {} : { languageTag }),
        ...(segments === undefined ? {} : { segments }),
      };
    },
  };
}
