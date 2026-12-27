import { describe, expect, it } from "vitest";
import {
  aggregateSegmentConfidence,
  confidenceFromAvgLogprob,
  extractMonoPcm16Wav,
  iterateAsrStream,
  normalizeConfidence,
  parseAsrSegments,
  parseWhisperSegments,
  transcriptionFromFinals,
} from "../asr-stream.js";
import { ProviderStreamAbortedError } from "../errors.js";
import type { AsrProvider, AsrStreamEvent } from "../types.js";

const signal = () => new AbortController().signal;
const AUDIO = new Uint8Array([1, 2, 3, 4]);

async function collect(provider: AsrProvider, languageTag = "en", audio: Uint8Array = AUDIO): Promise<AsrStreamEvent[]> {
  const events: AsrStreamEvent[] = [];
  for await (const event of iterateAsrStream(provider, { languageTag, signal: signal(), audio })) {
    events.push(event);
  }
  return events;
}

/** Builds a minimal PCM16 WAV (mono, 16 kHz, `samples` frames of one int16 value). */
function pcm16Wav(samples: number, sampleRate = 16000, channels = 1): Uint8Array {
  const dataBytes = samples * 2 * channels;
  const bytes = new Uint8Array(44 + dataBytes);
  const view = new DataView(bytes.buffer);
  const writeText = (offset: number, text: string) => {
    for (let index = 0; index < text.length; index += 1) bytes[offset + index] = text.charCodeAt(index);
  };
  writeText(0, "RIFF");
  view.setUint32(4, 36 + dataBytes, true);
  writeText(8, "WAVE");
  writeText(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, channels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2 * channels, true);
  view.setUint16(32, 2 * channels, true);
  view.setUint16(34, 16, true);
  writeText(36, "data");
  view.setUint32(40, dataBytes, true);
  for (let index = 0; index < samples; index += 1) {
    view.setInt16(44 + index * 2 * channels, 1000, true);
  }
  return bytes;
}

describe("ASR confidence helpers", () => {
  it("normalizes only finite in-range numbers, everything else is unknown", () => {
    expect(normalizeConfidence(0)).toBe(0);
    expect(normalizeConfidence(1)).toBe(1);
    expect(normalizeConfidence(0.5)).toBe(0.5);
    expect(normalizeConfidence(null)).toBeNull();
    expect(normalizeConfidence(undefined)).toBeNull();
    expect(normalizeConfidence(Number.NaN)).toBeNull();
    expect(normalizeConfidence(1.01)).toBeNull();
    expect(normalizeConfidence(-0.01)).toBeNull();
    expect(normalizeConfidence("0.9")).toBeNull();
  });

  it("derives segment confidence from Whisper avg_logprob as exp(mean logprob)", () => {
    expect(confidenceFromAvgLogprob(0)).toBe(1);
    expect(confidenceFromAvgLogprob(-0.1053605)).toBeCloseTo(0.9, 6);
    expect(confidenceFromAvgLogprob(-2.302585)).toBeCloseTo(0.1, 6);
    expect(confidenceFromAvgLogprob("high")).toBeNull();
    expect(confidenceFromAvgLogprob(undefined)).toBeNull();
  });

  it("aggregates the worst segment and refuses to average away a missing score", () => {
    const segment = (confidence: number | null) => ({ text: "x", confidence });
    expect(aggregateSegmentConfidence([segment(0.9), segment(0.8), segment(0.95)])).toBe(0.8);
    expect(aggregateSegmentConfidence([segment(0.9), segment(null)])).toBeNull();
    expect(aggregateSegmentConfidence([])).toBeNull();
  });

  it("parses verbose_json segments defensively (seconds to ms, bad items dropped)", () => {
    const segments = parseWhisperSegments([
      { text: " hello", start: 0, end: 0.5, avg_logprob: -0.1053605 },
      { text: "world", start: 0.5, end: 1.25, avg_logprob: -2.302585 },
      { noText: true },
      "junk",
    ]);
    expect(segments).toHaveLength(2);
    expect(segments?.[0]).toMatchObject({ text: " hello", startMs: 0, endMs: 500 });
    expect(segments?.[0]?.confidence).toBeCloseTo(0.9, 6);
    expect(segments?.[1]).toMatchObject({ text: "world", startMs: 500, endMs: 1250 });
    expect(parseWhisperSegments(undefined)).toBeUndefined();
    expect(parseWhisperSegments([{ noText: true }])).toBeUndefined();
  });

  it("parses pass-through segments in ms or seconds and keeps malformed confidence null", () => {
    const segments = parseAsrSegments([
      { text: "a", startMs: 0, endMs: 400, confidence: 0.9, languageTag: "hi" },
      { text: "b", start: 0.4, end: 0.9, confidence: 2 },
      { text: 42 },
    ]);
    expect(segments).toEqual([
      { text: "a", startMs: 0, endMs: 400, confidence: 0.9, languageTag: "hi" },
      { text: "b", startMs: 400, endMs: 900, confidence: null },
    ]);
    expect(parseAsrSegments("nope")).toBeUndefined();
  });

  it("extracts mono PCM16 from WAV and rejects anything the realtime endpoint cannot consume raw", () => {
    const mono = extractMonoPcm16Wav(pcm16Wav(1600));
    expect(mono?.sampleRate).toBe(16000);
    expect(mono?.pcm.length).toBe(3200);
    const stereo = extractMonoPcm16Wav(pcm16Wav(100, 8000, 2));
    expect(stereo?.sampleRate).toBe(8000);
    expect(stereo?.pcm.length).toBe(200);
    expect(extractMonoPcm16Wav(new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 1, 2]))).toBeUndefined();
    expect(extractMonoPcm16Wav(pcm16Wav(100, 44100))).toBeUndefined();
  });
});

describe("iterateAsrStream batch fallback", () => {
  it("serves a batch-only provider as exactly one final event carrying its segments", async () => {
    const provider: AsrProvider = {
      id: "batchy",
      model: "batch-1",
      async transcribe() {
        return {
          provider: "batchy",
          model: "batch-1",
          transcript: "hello world",
          languageTag: "en",
          segments: [
            { text: "hello", startMs: 0, endMs: 400, confidence: 0.9 },
            { text: "world", startMs: 400, endMs: 900, confidence: 0.8 },
          ],
          confidence: 0.8,
        };
      },
    };
    const events = await collect(provider);
    expect(events).toEqual([
      {
        provider: "batchy",
        model: "batch-1",
        kind: "final",
        text: "hello world",
        confidence: 0.8,
        languageTag: "en",
        segments: [
          { text: "hello", startMs: 0, endMs: 400, confidence: 0.9 },
          { text: "world", startMs: 400, endMs: 900, confidence: 0.8 },
        ],
      },
    ]);
    const finals = events.filter((event) => event.kind === "final");
    expect(transcriptionFromFinals(finals, { provider: "x", model: "y" })).toMatchObject({
      transcript: "hello world",
      confidence: 0.8,
      languageTag: "en",
    });
  });

  it("never invents interims or confidence for a bare batch provider", async () => {
    const provider: AsrProvider = {
      id: "bare",
      model: "b1",
      async transcribe() {
        return { provider: "bare", model: "b1", transcript: "words" };
      },
    };
    expect(await collect(provider)).toEqual([
      { provider: "bare", model: "b1", kind: "final", text: "words", confidence: null },
    ]);
  });

  it("streams native interim/final events and collapses finals in order", async () => {
    const provider: AsrProvider = {
      id: "streamy",
      model: "s1",
      async transcribe() {
        throw new Error("batch path must not run when transcribeStream exists");
      },
      async *transcribeStream() {
        yield { provider: "streamy", model: "s1", kind: "interim", text: "hel", confidence: null };
        yield { provider: "streamy", model: "s1", kind: "final", text: "hello", confidence: null, languageTag: "en" };
        yield { provider: "streamy", model: "s1", kind: "final", text: "world", confidence: null, languageTag: "en" };
      },
    };
    const events = await collect(provider);
    expect(events.map((event) => event.kind)).toEqual(["interim", "final", "final"]);
    const collapsed = transcriptionFromFinals(events.filter((event) => event.kind === "final"), { provider: "x", model: "y" });
    expect(collapsed).toMatchObject({ provider: "streamy", model: "s1", transcript: "hello world", languageTag: "en" });
    expect(collapsed.confidence).toBeUndefined();
  });

  it("throws ProviderStreamAbortedError when the signal is already aborted", async () => {
    const provider: AsrProvider = {
      id: "p",
      model: "m",
      async transcribe() {
        return { provider: "p", model: "m", transcript: "x" };
      },
    };
    const controller = new AbortController();
    controller.abort();
    const attempt = (async () => {
      for await (const _event of iterateAsrStream(provider, { languageTag: "en", signal: controller.signal, audio: AUDIO })) {
        // unreachable
      }
    })();
    await expect(attempt).rejects.toBeInstanceOf(ProviderStreamAbortedError);
  });
});
