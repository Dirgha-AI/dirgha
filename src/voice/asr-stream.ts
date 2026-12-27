/**
 * Streaming-ASR plumbing shared by every provider.
 *
 * Ported from Sancho's apps/api/src/providers/asr-stream.ts (X10):
 * `iterateAsrStream` is the one streaming entry point — a provider with a
 * native `transcribeStream` streams interim/final events, and every other
 * provider is served by the unchanged batch `transcribe` as a single final
 * event (no invented interims, no invented confidence). Confidence values pass
 * through `normalizeConfidence` so a malformed upstream score becomes honest
 * `null` (unknown), never a number the dictation guard could mistake for a
 * real measurement.
 */

import { ProviderStreamAbortedError } from "./errors.js";
import type { AsrCall, AsrProvider, AsrSegment, AsrStreamEvent, AsrTranscription } from "./types.js";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A usable confidence is a finite number in [0, 1]; anything else is unknown (`null`). */
export function normalizeConfidence(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 1) {
    return null;
  }
  return value;
}

/**
 * Whisper `verbose_json` reports `avg_logprob` per segment, not a calibrated
 * probability. exp(avg_logprob) is the long-used Whisper confidence proxy (a
 * mean token probability in (0, 1]); it is exposed as the segment confidence
 * and consumed only as a tightening signal by the dictation guard — never as a
 * claim of calibrated accuracy.
 */
export function confidenceFromAvgLogprob(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return null;
  }
  const probability = Math.exp(value);
  if (!Number.isFinite(probability)) {
    return null;
  }
  return Math.min(1, Math.max(0, probability));
}

/** Worst-segment confidence: the minimum, or `null` when any segment lacks a usable score. */
export function aggregateSegmentConfidence(segments: readonly AsrSegment[]): number | null {
  if (segments.length === 0) {
    return null;
  }
  let minimum: number | null = null;
  for (const segment of segments) {
    const confidence = normalizeConfidence(segment.confidence);
    if (confidence === null) {
      return null;
    }
    minimum = minimum === null ? confidence : Math.min(minimum, confidence);
  }
  return minimum;
}

function segmentTimingMs(start: unknown, end: unknown): { startMs?: number; endMs?: number } {
  const toMs = (seconds: unknown): number | undefined =>
    typeof seconds === "number" && Number.isFinite(seconds) && seconds >= 0 ? Math.round(seconds * 1000) : undefined;
  const startMs = toMs(start);
  const endMs = toMs(end);
  if (startMs !== undefined && endMs !== undefined && endMs <= startMs) {
    return startMs !== undefined ? { startMs } : {};
  }
  return {
    ...(startMs === undefined ? {} : { startMs }),
    ...(endMs === undefined ? {} : { endMs }),
  };
}

/**
 * Parses Whisper `verbose_json` segments (`{ text, start, end, avg_logprob }`,
 * seconds) defensively: items without string text are dropped, and a reply
 * with no usable segment yields `undefined` (no segments were supplied) rather
 * than an empty list masquerading as measured detail.
 */
export function parseWhisperSegments(value: unknown): AsrSegment[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  const segments: AsrSegment[] = [];
  for (const item of value) {
    if (!isRecord(item) || typeof item.text !== "string") {
      continue;
    }
    const languageTag = typeof item.language === "string" && item.language.trim().length > 0 ? item.language.trim() : undefined;
    segments.push({
      text: item.text,
      ...segmentTimingMs(item.start, item.end),
      confidence: confidenceFromAvgLogprob(item.avg_logprob),
      ...(languageTag === undefined ? {} : { languageTag }),
    });
  }
  return segments.length > 0 ? segments : undefined;
}

/**
 * Parses segment lists from providers that already speak our shape
 * (sancho-speech pass-through): accepts millisecond timings (`startMs`/`endMs`)
 * or second timings (`start`/`end`), keeps only well-typed items.
 */
export function parseAsrSegments(value: unknown): AsrSegment[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  const segments: AsrSegment[] = [];
  for (const item of value) {
    if (!isRecord(item) || typeof item.text !== "string") {
      continue;
    }
    const startMs =
      typeof item.startMs === "number" && Number.isFinite(item.startMs) && item.startMs >= 0
        ? Math.round(item.startMs)
        : undefined;
    const endMs =
      typeof item.endMs === "number" && Number.isFinite(item.endMs) && item.endMs >= 0 ? Math.round(item.endMs) : undefined;
    const timing =
      startMs !== undefined || endMs !== undefined
        ? {
            ...(startMs === undefined ? {} : { startMs }),
            ...(endMs !== undefined && (startMs === undefined || endMs > startMs) ? { endMs } : {}),
          }
        : segmentTimingMs(item.start, item.end);
    const languageTag =
      typeof item.languageTag === "string" && item.languageTag.trim().length > 0 ? item.languageTag.trim() : undefined;
    segments.push({
      text: item.text,
      ...timing,
      confidence: normalizeConfidence(item.confidence),
      ...(languageTag === undefined ? {} : { languageTag }),
    });
  }
  return segments.length > 0 ? segments : undefined;
}

export interface Pcm16Wav {
  readonly pcm: Uint8Array;
  readonly sampleRate: number;
}

/**
 * Extracts mono linear16 PCM from a WAV clip (Sarvam realtime accepts raw PCM
 * only). Stereo is downmixed by averaging each pair. Anything else (compressed
 * codec, 8/24-bit, a rate the realtime endpoint rejects) returns `undefined`
 * so the caller falls back to the batch path instead of sending a guess.
 */
export function extractMonoPcm16Wav(audio: Uint8Array): Pcm16Wav | undefined {
  if (audio.length < 44 || audio[0] !== 0x52 || audio[1] !== 0x49 || audio[2] !== 0x46 || audio[3] !== 0x46) {
    return undefined;
  }
  const view = new DataView(audio.buffer, audio.byteOffset, audio.byteLength);
  const readU16 = (offset: number): number => view.getUint16(offset, true);
  const readU32 = (offset: number): number => view.getUint32(offset, true);
  // "WAVE" then chunks: [id][size][payload][pad byte when size is odd].
  let format: { channels: number; sampleRate: number; bitsPerSample: number } | undefined;
  let dataStart = -1;
  let dataLength = 0;
  for (let offset = 12; offset + 8 <= audio.length; ) {
    const id = String.fromCharCode(audio[offset] ?? 0, audio[offset + 1] ?? 0, audio[offset + 2] ?? 0, audio[offset + 3] ?? 0);
    const size = readU32(offset + 4);
    const payload = offset + 8;
    if (payload + size > audio.length) {
      break;
    }
    if (id === "fmt " && size >= 16) {
      format = {
        channels: readU16(payload + 2),
        sampleRate: readU32(payload + 4),
        bitsPerSample: readU16(payload + 14),
      };
    }
    if (id === "data") {
      dataStart = payload;
      dataLength = size;
      break;
    }
    offset = payload + size + (size % 2);
  }
  if (
    format === undefined ||
    format.bitsPerSample !== 16 ||
    (format.sampleRate !== 8000 && format.sampleRate !== 16000) ||
    (format.channels !== 1 && format.channels !== 2) ||
    dataStart < 0
  ) {
    return undefined;
  }
  const frameBytes = 2 * format.channels;
  const usable = dataLength - (dataLength % frameBytes);
  const samples = new Int16Array(Math.floor(usable / frameBytes));
  for (let index = 0; index < samples.length; index += 1) {
    const at = dataStart + index * frameBytes;
    const first = view.getInt16(at, true);
    samples[index] = format.channels === 2 ? Math.round((first + view.getInt16(at + 2, true)) / 2) : first;
  }
  return { pcm: new Uint8Array(samples.buffer, samples.byteOffset, samples.byteLength), sampleRate: format.sampleRate };
}

/**
 * Streams one transcription through the provider interface. Native streamers
 * yield their own events; all others fall back to the batch call and yield
 * exactly one final event carrying whatever confidence / language / segments
 * the batch result supplied (possibly none).
 */
export async function* iterateAsrStream(
  provider: AsrProvider,
  call: AsrCall,
): AsyncIterable<AsrStreamEvent> {
  if (call.signal.aborted) {
    throw new ProviderStreamAbortedError();
  }
  if (provider.transcribeStream !== undefined) {
    for await (const event of provider.transcribeStream(call)) {
      if (call.signal.aborted) {
        throw new ProviderStreamAbortedError();
      }
      yield event;
    }
    return;
  }
  const result = await provider.transcribe(call);
  yield {
    provider: result.provider,
    model: result.model,
    kind: "final",
    text: result.transcript,
    confidence: normalizeConfidence(result.confidence),
    ...(result.languageTag === undefined ? {} : { languageTag: result.languageTag }),
    ...(result.segments === undefined ? {} : { segments: result.segments }),
  };
}

/**
 * Collapses the final events of a stream into the batch transcription shape:
 * transcript is the finished utterances joined in order, segments are every
 * segment the finals carried, confidence is the worst segment score when
 * segments exist (otherwise the minimum final score when every final carried
 * one).
 */
export function transcriptionFromFinals(
  finals: readonly AsrStreamEvent[],
  fallback: { readonly provider: string; readonly model: string },
): AsrTranscription {
  const first = finals[0];
  const provider = first?.provider ?? fallback.provider;
  const model = first?.model ?? fallback.model;
  const transcript = finals
    .map((event) => event.text.trim())
    .filter((text) => text.length > 0)
    .join(" ");
  const segments: AsrSegment[] = [];
  for (const event of finals) {
    if (event.segments !== undefined) {
      segments.push(...event.segments);
    } else if (event.segment !== undefined) {
      segments.push(event.segment);
    }
  }
  let confidence: number | undefined;
  if (segments.length > 0) {
    confidence = aggregateSegmentConfidence(segments) ?? undefined;
  } else if (finals.length > 0 && finals.every((event) => normalizeConfidence(event.confidence) !== null)) {
    confidence = Math.min(...finals.map((event) => normalizeConfidence(event.confidence) ?? 1));
  }
  const languageTag = [...finals].reverse().find((event) => event.languageTag !== undefined)?.languageTag;
  return {
    provider,
    model,
    transcript,
    ...(confidence === undefined ? {} : { confidence }),
    ...(languageTag === undefined ? {} : { languageTag }),
    ...(segments.length > 0 ? { segments } : {}),
  };
}
