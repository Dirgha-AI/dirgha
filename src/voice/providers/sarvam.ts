/**
 * Sarvam Saaras ASR (batch + realtime WebSocket streaming) and Bulbul TTS.
 *
 * Ported from Sancho's apps/api/src/providers/sarvam.ts. The realtime
 * streaming endpoint contract was read from Sarvam's official API reference
 * (docs.sarvam.ai/api-reference/speech-to-text/transcribe/realtime/ws) and is
 * NOT live-verified here — no live call has been made. The batch path, model
 * names and response fields come from the same design document. Check every
 * entry before the first live call, and record any change in the report.
 *
 * The realtime endpoint emits NO ASR confidence on partials or finals (only
 * VAD confidence and, under `auto`, a language confidence) — segment
 * confidence therefore stays honestly `null`; the language confidence is
 * deliberately not relabelled as ASR confidence. Non-WAV16 audio (webm/opus)
 * cannot be framed as linear16 without a transcoder, so it falls back to the
 * batch call as one final event.
 */

import { extractMonoPcm16Wav } from "../asr-stream.js";
import { detectAudioFormat, fromBase64 } from "../audio-format.js";
import { ProviderHttpError, ProviderStreamAbortedError } from "../errors.js";
import type { AsrCall, AsrProvider, AsrStreamEvent, AsrTranscription, TtsCall, TtsProvider, TtsSynthesis } from "../types.js";

export const SARVAM_ENDPOINTS = {
  baseUrl: "https://api.sarvam.ai",
  asrPath: "/speech-to-text",
  asrModel: "saaras:v4",
  realtimeAsrPath: "/speech-to-text-realtime/ws",
  ttsPath: "/text-to-speech",
  ttsModel: "bulbul:v4",
} as const;

/** Minimal socket surface the realtime streamer needs; tests inject a fake, production uses the global. */
export interface SarvamSocketLike {
  send(data: string): void;
  close(): void;
  onopen: (() => void) | null;
  onmessage: ((event: { readonly data: unknown }) => void) | null;
  onerror: (() => void) | null;
  onclose: (() => void) | null;
}

export type SarvamSocketFactory = (url: string, protocols: readonly string[]) => SarvamSocketLike;

export interface SarvamOptions {
  readonly apiKey: string;
  readonly fetch?: typeof fetch;
  readonly baseUrl?: string;
  readonly model?: string;
  /** Test seam for the realtime socket; defaults to the platform WebSocket constructor. */
  readonly webSocket?: SarvamSocketFactory;
}

/** Language codes the realtime endpoint accepts (official reference), plus `auto` LID. */
const SARVAM_REALTIME_LANGUAGE_CODES: ReadonlySet<string> = new Set([
  "en-IN", "hi-IN", "bn-IN", "kn-IN", "ml-IN", "mr-IN", "or-IN", "pa-IN", "ta-IN", "te-IN", "gu-IN",
  "as-IN", "ur-IN", "ne-IN", "kok-IN", "ks-IN", "sd-IN", "sa-IN", "sat-IN", "mni-IN", "brx-IN", "mai-IN", "doi-IN",
]);

/**
 * Maps a language tag to a realtime `language_code`: an already-valid Sarvam
 * code passes through, a base language with a Sarvam `-IN` variant uses it,
 * and anything else uses `auto` (the documented detection mode).
 */
export function sarvamRealtimeLanguageCode(languageTag: string): string {
  const trimmed = languageTag.trim();
  if (SARVAM_REALTIME_LANGUAGE_CODES.has(trimmed)) {
    return trimmed;
  }
  const base = trimmed.split("-")[0]?.toLowerCase() ?? "";
  const candidate = `${base}-IN`;
  return SARVAM_REALTIME_LANGUAGE_CODES.has(candidate) ? candidate : "auto";
}

/** Realtime socket URL for a REST base URL (`https://` -> `wss://`, `http://` -> `ws://`). */
export function sarvamRealtimeUrl(baseUrl: string, languageCode: string, model: string = SARVAM_ENDPOINTS.asrModel): string {
  const wsBase = baseUrl.trim().replace(/^https:/, "wss:").replace(/^http:/, "ws:").replace(/\/+$/, "");
  const params = new URLSearchParams({
    language_code: languageCode,
    model,
    return_timestamps: "true",
  });
  return `${wsBase}${SARVAM_ENDPOINTS.realtimeAsrPath}?${params.toString()}`;
}

const SARVAM_PROVIDER = "sarvam";
const SARVAM_TTS_PROVIDER = "sarvam-tts";

/** A provider reply that does not have the expected shape is a provider error, not a value to trust. */
function expectRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new ProviderHttpError(502);
  }
  return value as Record<string, unknown>;
}

function expectString(value: unknown): string {
  if (typeof value !== "string") {
    throw new ProviderHttpError(502);
  }
  return value;
}

export function createSarvamAsrProvider(options: SarvamOptions): AsrProvider {
  const base = options.baseUrl ?? SARVAM_ENDPOINTS.baseUrl;
  const model = options.model ?? SARVAM_ENDPOINTS.asrModel;
  const send = options.fetch ?? globalThis.fetch;

  const transcribeBatch = async (call: AsrCall): Promise<AsrTranscription> => {
    const format = detectAudioFormat(call.audio);
    const form = new FormData();
    form.append("file", new Blob([new Uint8Array(call.audio)], { type: format.mime }), call.filename ?? `input.${format.ext}`);
    form.append("model", model);
    form.append("language_code", sarvamRealtimeLanguageCode(call.languageTag));
    const response = await send(`${base}${SARVAM_ENDPOINTS.asrPath}`, {
      method: "POST",
      headers: { "api-subscription-key": options.apiKey },
      body: form,
      signal: call.signal,
    });
    if (!response.ok) {
      throw new ProviderHttpError(response.status);
    }
    const reply = expectRecord((await response.json()) as unknown);
    const languageTag =
      typeof reply.language_code === "string" && reply.language_code.trim().length > 0 ? reply.language_code.trim() : undefined;
    return {
      provider: SARVAM_PROVIDER,
      model,
      transcript: expectString(reply.transcript),
      ...(languageTag === undefined ? {} : { languageTag }),
    };
  };

  const socketFactory: SarvamSocketFactory =
    options.webSocket ??
    ((url, protocols) => {
      const ctor = (globalThis as { readonly WebSocket?: unknown }).WebSocket;
      if (typeof ctor !== "function") {
        throw new ProviderHttpError(502);
      }
      return new (ctor as new (url: string, protocols: readonly string[]) => SarvamSocketLike)(url, protocols);
    });

  async function* transcribeStream(call: AsrCall): AsyncIterable<AsrStreamEvent> {
    const pcm = extractMonoPcm16Wav(call.audio);
    if (pcm === undefined) {
      const batch = await transcribeBatch(call);
      yield {
        provider: batch.provider,
        model: batch.model,
        kind: "final",
        text: batch.transcript,
        confidence: null,
        ...(batch.languageTag === undefined ? {} : { languageTag: batch.languageTag }),
      };
      return;
    }
    const languageCode = sarvamRealtimeLanguageCode(call.languageTag);
    const socket = socketFactory(sarvamRealtimeUrl(base, languageCode, model), [`api-subscription-key.${options.apiKey}`]);
    const incoming: string[] = [];
    let opened = false;
    let closed = false;
    let wake: (() => void) | undefined;
    const notify = (): void => {
      const pending = wake;
      wake = undefined;
      pending?.();
    };
    const onAbort = (): void => {
      try {
        socket.close();
      } catch {
        // Already closing; the abort path below reports the abort regardless.
      }
      notify();
    };
    socket.onopen = () => {
      opened = true;
      notify();
    };
    socket.onmessage = (event) => {
      incoming.push(String(event.data));
      notify();
    };
    socket.onerror = () => {
      closed = true;
      notify();
    };
    socket.onclose = () => {
      closed = true;
      notify();
    };
    call.signal.addEventListener("abort", onAbort, { once: true });
    try {
      while (!opened && !closed) {
        if (call.signal.aborted) throw new ProviderStreamAbortedError();
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
      }
      if (call.signal.aborted) throw new ProviderStreamAbortedError();
      if (!opened) throw new ProviderHttpError(502);
      const frameBytes = Math.max(2, Math.floor(pcm.sampleRate / 10) * 2);
      for (let offset = 0; offset < pcm.pcm.length; offset += frameBytes) {
        if (call.signal.aborted) throw new ProviderStreamAbortedError();
        const frame = pcm.pcm.subarray(offset, Math.min(pcm.pcm.length, offset + frameBytes));
        socket.send(JSON.stringify({ event: "audio_input", audio: Buffer.from(frame).toString("base64") }));
      }
      socket.send(JSON.stringify({ event: "end" }));
      const secondsToMs = (value: unknown): number | undefined => {
        const seconds = typeof value === "number" ? value : typeof value === "string" ? Number(value) : Number.NaN;
        return Number.isFinite(seconds) && seconds >= 0 ? Math.round(seconds * 1000) : undefined;
      };
      let sawFinal = false;
      for (;;) {
        while (incoming.length === 0 && !closed) {
          if (call.signal.aborted) throw new ProviderStreamAbortedError();
          await new Promise<void>((resolve) => {
            wake = resolve;
          });
        }
        if (incoming.length === 0) {
          break;
        }
        const raw = incoming.shift() ?? "";
        let parsed: unknown;
        try {
          parsed = JSON.parse(raw) as unknown;
        } catch {
          throw new ProviderHttpError(502);
        }
        const message = expectRecord(parsed);
        const eventName = typeof message.event === "string" ? message.event : "";
        if (eventName === "transcript.partial" || eventName === "transcript.final") {
          const text = expectString(message.text);
          const utteranceIndex =
            typeof message.utterance_idx === "number" && Number.isFinite(message.utterance_idx)
              ? Math.trunc(message.utterance_idx)
              : undefined;
          const detected =
            typeof message.language === "string" && message.language.trim().length > 0 ? message.language.trim() : undefined;
          const languageTag = detected ?? (languageCode === "auto" ? undefined : languageCode);
          if (eventName === "transcript.partial") {
            yield {
              provider: SARVAM_PROVIDER,
              model,
              kind: "interim",
              text,
              confidence: null,
              ...(languageTag === undefined ? {} : { languageTag }),
              ...(utteranceIndex === undefined ? {} : { utteranceIndex }),
            };
          } else {
            sawFinal = true;
            const startMs = secondsToMs(message.start_s);
            const endMs = secondsToMs(message.end_s);
            yield {
              provider: SARVAM_PROVIDER,
              model,
              kind: "final",
              text,
              confidence: null,
              ...(languageTag === undefined ? {} : { languageTag }),
              ...(utteranceIndex === undefined ? {} : { utteranceIndex }),
              segment: {
                text,
                ...(startMs === undefined ? {} : { startMs }),
                ...(endMs === undefined || (startMs !== undefined && endMs <= startMs) ? {} : { endMs }),
                confidence: null,
                ...(languageTag === undefined ? {} : { languageTag }),
              },
            };
          }
        } else if (eventName === "session.end") {
          break;
        } else if (eventName === "error") {
          if (message.is_fatal === true) {
            const status = Number(message.status_code);
            throw new ProviderHttpError(Number.isFinite(status) && status >= 400 && status <= 599 ? Math.trunc(status) : 502);
          }
          // Non-fatal wire errors (for example chunk_too_large) keep the session open; nothing to emit.
        }
        // session.begin / vad.* / config.updated / pong carry no transcript and are ignored.
      }
      if (!sawFinal && !call.signal.aborted) {
        // A clean close with no final and no error still yields no transcript
        // callers can trust: the batch path would have answered. Report it as
        // a provider error rather than an empty success.
        throw new ProviderHttpError(502);
      }
    } finally {
      call.signal.removeEventListener("abort", onAbort);
      try {
        socket.close();
      } catch {
        // Close is best-effort on every exit path.
      }
    }
  }

  return { id: SARVAM_PROVIDER, model, transcribe: transcribeBatch, transcribeStream };
}

export function createSarvamTtsProvider(options: SarvamOptions): TtsProvider {
  const base = options.baseUrl ?? SARVAM_ENDPOINTS.baseUrl;
  const model = options.model ?? SARVAM_ENDPOINTS.ttsModel;
  const send = options.fetch ?? globalThis.fetch;
  return {
    id: SARVAM_TTS_PROVIDER,
    model,
    async speak(call: TtsCall): Promise<TtsSynthesis> {
      const response = await send(`${base}${SARVAM_ENDPOINTS.ttsPath}`, {
        method: "POST",
        headers: { "content-type": "application/json", "api-subscription-key": options.apiKey },
        body: JSON.stringify({ inputs: [call.text], target_language_code: call.languageTag, model }),
        signal: call.signal,
      });
      if (!response.ok) throw new ProviderHttpError(response.status);
      const reply = expectRecord((await response.json()) as unknown);
      const audios = reply.audios;
      if (!Array.isArray(audios)) throw new ProviderHttpError(502);
      const audio = fromBase64(expectString(audios[0]));
      if (audio === null || audio.byteLength === 0) throw new ProviderHttpError(502);
      const format = detectAudioFormat(audio);
      return {
        provider: SARVAM_TTS_PROVIDER,
        model,
        audio,
        mime: format.mime === "audio/webm" ? "audio/wav" : format.mime,
      };
    },
  };
}
