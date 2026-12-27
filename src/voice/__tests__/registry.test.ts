import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { VoiceError } from "../errors.js";
import {
  ASR_PROVIDERS,
  asrTimeoutMsFor,
  createAsrProvider,
  createTtsProvider,
  listVoiceModels,
  readVoiceConfig,
  resolveAsrPlan,
  resolveTtsPlan,
  transcribeWithPlan,
} from "../registry.js";
import type { AsrStreamEvent } from "../types.js";

function fakeBinDir(names: readonly string[]): string {
  const dir = mkdtempSync(join(tmpdir(), "dirgha-voice-bin-"));
  for (const name of names) {
    const path = join(dir, name);
    writeFileSync(path, "#!/bin/sh\nexit 0\n");
    chmodSync(path, 0o755);
  }
  return dir;
}

describe("resolveAsrPlan", () => {
  it("keeps the historical default: Groq first, then OpenAI, then OpenRouter", () => {
    const plan = resolveAsrPlan({}, { GROQ_API_KEY: "g", OPENAI_API_KEY: "o", OPENROUTER_API_KEY: "r" }, {}, "linux");
    expect(plan.explicit).toBe(false);
    expect(plan.candidates.map((candidate) => candidate.provider.id)).toEqual(["groq", "openai", "openrouter"]);
    expect(plan.candidates[0]?.model).toBe("whisper-large-v3-turbo");
    expect(plan.candidates[1]?.model).toBe("whisper-1");
    expect(plan.candidates[2]?.model).toBe("openai/whisper-large-v3-turbo");
    expect(plan.languageTag).toBe("en");
  });

  it("skips providers without keys and throws a typed error when none is configured", () => {
    const plan = resolveAsrPlan({}, { OPENAI_API_KEY: "o" }, {}, "linux");
    expect(plan.candidates.map((candidate) => candidate.provider.id)).toEqual(["openai"]);
    expect(() => resolveAsrPlan({}, {}, {}, "linux")).toThrowError(VoiceError);
    try {
      resolveAsrPlan({}, {}, {}, "linux");
    } catch (error) {
      expect((error as VoiceError).code).toBe("no_api_key");
      expect((error as VoiceError).hint).toContain("GROQ_API_KEY");
    }
  });

  it("honours an explicit provider strictly and fails fast when it is not configured", () => {
    const plan = resolveAsrPlan({ provider: "openai", model: "gpt-4o-transcribe" }, { GROQ_API_KEY: "g", OPENAI_API_KEY: "o" }, {}, "linux");
    expect(plan.explicit).toBe(true);
    expect(plan.candidates).toHaveLength(1);
    expect(plan.candidates[0]?.provider.id).toBe("openai");
    expect(plan.candidates[0]?.model).toBe("gpt-4o-transcribe");
    expect(() => resolveAsrPlan({ provider: "openai" }, { GROQ_API_KEY: "g" }, {}, "linux")).toThrowError(/not available/);
    expect(() => resolveAsrPlan({ provider: "nope" }, { GROQ_API_KEY: "g" }, {}, "linux")).toThrowError(/Unknown voice provider/);
  });

  it("lets per-call --base-url and --api-key satisfy availability", () => {
    const custom = resolveAsrPlan({ provider: "whisper-http", baseUrl: "http://127.0.0.1:9/asr" }, {}, {}, "linux");
    expect(custom.candidates[0]?.provider.id).toBe("whisper-http");
    const keyed = resolveAsrPlan({ provider: "groq", apiKey: "synthetic" }, {}, {}, "linux");
    expect(keyed.candidates[0]?.provider.id).toBe("groq");
    const inferred = resolveAsrPlan({ model: "whisper-1", apiKey: "synthetic" }, {}, {}, "linux");
    expect(inferred.candidates[0]?.provider.id).toBe("openai");
    const tts = resolveTtsPlan({ ttsProvider: "openai-tts", apiKey: "synthetic" }, {}, {}, "linux");
    expect(tts.candidates[0]?.provider.id).toBe("openai-tts");
    const speechTts = resolveTtsPlan({ ttsProvider: "sancho-speech-tts", baseUrl: "http://speech.local" }, {}, {}, "linux");
    expect(speechTts.candidates[0]?.provider.id).toBe("sancho-speech-tts");
    const configured = resolveAsrPlan({ baseUrl: "http://127.0.0.1:9/asr" }, {}, { provider: "whisper-http" }, "linux");
    expect(configured.candidates[0]?.provider.id).toBe("whisper-http");
    const configuredTts = resolveTtsPlan({ baseUrl: "http://speech.local" }, {}, { tts: { provider: "sancho-speech-tts" } }, "linux");
    expect(configuredTts.candidates[0]?.provider.id).toBe("sancho-speech-tts");
  });

  it("gives local engines a longer deadline than cloud providers", () => {
    const local = ASR_PROVIDERS.find((entry) => entry.id === "local-whisper");
    const cloud = ASR_PROVIDERS.find((entry) => entry.id === "groq");
    expect(local && asrTimeoutMsFor(local)).toBe(120_000);
    expect(cloud && asrTimeoutMsFor(cloud)).toBe(30_000);
  });

  it("accepts provider aliases (--engine whisper.cpp, parakeet, speech)", () => {
    const bin = fakeBinDir(["whisper-cli"]);
    const model = join(mkdtempSync(join(tmpdir(), "dirgha-voice-model-")), "ggml-base.en.bin");
    writeFileSync(model, "model");
    const plan = resolveAsrPlan({ provider: "whisper.cpp", model }, { PATH: bin }, {}, "linux");
    expect(plan.candidates[0]?.provider.id).toBe("local-whisper");
    expect(plan.candidates[0]?.model).toBe(model);
    const speech = resolveAsrPlan({ provider: "speech" }, { DIRGHA_SPEECH_URL: "http://speech.local" }, {}, "linux");
    expect(speech.candidates[0]?.provider.id).toBe("sancho-speech");
  });

  it("infers the provider from --model when --provider is omitted", () => {
    const env = { GROQ_API_KEY: "g", OPENAI_API_KEY: "o", OPENROUTER_API_KEY: "r" };
    expect(resolveAsrPlan({ model: "whisper-1" }, env, {}, "linux").candidates[0]?.provider.id).toBe("openai");
    expect(resolveAsrPlan({ model: "openai/whisper-large-v3" }, env, {}, "linux").candidates[0]?.provider.id).toBe("openrouter");
    expect(resolveAsrPlan({ model: "whisper-large-v3" }, env, {}, "linux").candidates[0]?.provider.id).toBe("groq");
    expect(() => resolveAsrPlan({ model: "mystery-model" }, env, {}, "linux")).toThrowError(/Cannot tell which provider/);
  });

  it("infers local-whisper from a model path and requires the binary and model file", () => {
    const bin = fakeBinDir(["whisper-cli"]);
    const model = join(mkdtempSync(join(tmpdir(), "dirgha-voice-model-")), "ggml-small.en.bin");
    writeFileSync(model, "model");
    const plan = resolveAsrPlan({ model }, { PATH: bin }, {}, "linux");
    expect(plan.candidates[0]?.provider.id).toBe("local-whisper");
    expect(() => resolveAsrPlan({ model }, { PATH: "/nonexistent" }, {}, "linux")).toThrowError(/not available/);
  });

  it("puts the configured provider first, then the default chain", () => {
    const env = { GROQ_API_KEY: "g", OPENAI_API_KEY: "o" };
    const plan = resolveAsrPlan({}, env, { provider: "openai", model: "gpt-4o-mini-transcribe" }, "linux");
    expect(plan.candidates.map((candidate) => candidate.provider.id)).toEqual(["openai", "groq"]);
    expect(plan.candidates[0]?.model).toBe("gpt-4o-mini-transcribe");
    const envPlan = resolveAsrPlan({}, { ...env, DIRGHA_VOICE_PROVIDER: "openrouter", OPENROUTER_API_KEY: "r" }, {}, "linux");
    expect(envPlan.candidates[0]?.provider.id).toBe("openrouter");
  });

  it("uses the language flag, then env, then config, then en", () => {
    expect(resolveAsrPlan({ language: "hi-IN" }, { GROQ_API_KEY: "g" }, {}, "linux").languageTag).toBe("hi-IN");
    expect(resolveAsrPlan({}, { GROQ_API_KEY: "g", DIRGHA_VOICE_LANGUAGE: "ta" }, {}, "linux").languageTag).toBe("ta");
    expect(resolveAsrPlan({}, { GROQ_API_KEY: "g" }, { language: "mr" }, "linux").languageTag).toBe("mr");
  });
});

describe("resolveTtsPlan", () => {
  it("prefers configured cloud TTS, falls back to local system speech", () => {
    expect(resolveTtsPlan({}, { OPENAI_API_KEY: "o", OPENROUTER_API_KEY: "r" }, {}, "linux").candidates.map((c) => c.provider.id)).toEqual([
      "openai-tts",
      "openrouter-tts",
    ]);
    const bin = fakeBinDir(["espeak-ng"]);
    const local = resolveTtsPlan({}, { PATH: bin }, {}, "linux");
    expect(local.candidates.map((c) => c.provider.id)).toEqual(["local-tts"]);
    expect(() => resolveTtsPlan({}, {}, {}, "linux")).toThrowError(/No text-to-speech provider/);
    expect(() => resolveTtsPlan({ ttsProvider: "openai-tts" }, {}, {}, "linux")).toThrowError(/not available/);
  });
});

describe("transcribeWithPlan", () => {
  const audio = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x41, 0x56, 0x45]);

  it("falls through to the next provider when the first fails, recording attempts", async () => {
    const calls: string[] = [];
    const fetch = vi.fn(async (url: string | URL | Request) => {
      calls.push(String(url));
      if (String(url).includes("groq")) return new Response("nope", { status: 500 });
      return new Response(
        JSON.stringify({
          text: "second provider words",
          language: "en",
          segments: [{ text: "second provider words", start: 0, end: 1, avg_logprob: -0.1 }],
        }),
        { status: 200 },
      );
    }) as unknown as typeof fetch;
    const plan = resolveAsrPlan({}, { GROQ_API_KEY: "g", OPENAI_API_KEY: "o" }, {}, "linux");
    const attempts: string[] = [];
    const result = await transcribeWithPlan({
      audio,
      plan,
      buildOptions: { env: { GROQ_API_KEY: "g", OPENAI_API_KEY: "o" }, fetch },
      onAttempt: (attempt) => attempts.push(`${attempt.provider}:${attempt.ok ? "ok" : attempt.errorCode}`),
    });
    expect(calls).toHaveLength(2);
    expect(result.provider).toBe("openai");
    expect(result.model).toBe("whisper-1");
    expect(result.transcription.transcript).toBe("second provider words");
    expect(result.transcription.confidence).toBeCloseTo(0.905, 2);
    expect(attempts).toEqual(["groq:provider_http", "openai:ok"]);
    expect(result.attempts).toHaveLength(2);
  });

  it("throws a typed error summarising every failed provider", async () => {
    const fetch = vi.fn(async () => new Response("nope", { status: 503 })) as unknown as typeof fetch;
    const plan = resolveAsrPlan({}, { GROQ_API_KEY: "g", OPENAI_API_KEY: "o" }, {}, "linux");
    const attempt = transcribeWithPlan({ audio, plan, buildOptions: { env: { GROQ_API_KEY: "g", OPENAI_API_KEY: "o" }, fetch } });
    await expect(attempt).rejects.toBeInstanceOf(VoiceError);
    await expect(attempt).rejects.toMatchObject({ code: "provider_http" });
    await expect(attempt).rejects.toThrow(/groq: provider_http, openai: provider_http/);
  });

  it("treats an empty transcript as a failure and tries the next provider", async () => {
    const fetch = vi.fn(async (url: string | URL | Request) => {
      if (String(url).includes("groq")) return new Response(JSON.stringify({ text: "   " }), { status: 200 });
      return new Response(JSON.stringify({ text: "real words" }), { status: 200 });
    }) as unknown as typeof fetch;
    const plan = resolveAsrPlan({}, { GROQ_API_KEY: "g", OPENAI_API_KEY: "o" }, {}, "linux");
    const result = await transcribeWithPlan({ audio, plan, buildOptions: { env: { GROQ_API_KEY: "g", OPENAI_API_KEY: "o" }, fetch } });
    expect(result.provider).toBe("openai");
    expect(result.attempts[0]).toMatchObject({ provider: "groq", ok: false, errorCode: "empty_transcript" });
    const emptyFetch = vi.fn(async () => new Response(JSON.stringify({ text: "" }), { status: 200 })) as unknown as typeof fetch;
    await expect(
      transcribeWithPlan({ audio, plan, buildOptions: { env: { GROQ_API_KEY: "g", OPENAI_API_KEY: "o" }, fetch: emptyFetch } }),
    ).rejects.toMatchObject({ code: "empty_transcript" });
  });

  it("streams native providers and reports interim/final events", async () => {
    const events: AsrStreamEvent[] = [];
    const plan = resolveAsrPlan({ provider: "sarvam" }, { SARVAM_API_KEY: "s" }, {}, "linux");
    const wav = new Uint8Array(44 + 3200);
    const view = new DataView(wav.buffer);
    wav.set([0x52, 0x49, 0x46, 0x46], 0);
    wav.set([0x57, 0x41, 0x56, 0x45], 8);
    wav.set([0x66, 0x6d, 0x74, 0x20], 12);
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);
    view.setUint16(22, 1, true);
    view.setUint32(24, 16000, true);
    view.setUint32(28, 32000, true);
    view.setUint16(32, 2, true);
    view.setUint16(34, 16, true);
    wav.set([0x64, 0x61, 0x74, 0x61], 36);
    view.setUint32(40, 3200, true);
    const result = await transcribeWithPlan({
      audio: wav,
      plan,
      stream: true,
      onEvent: (event) => events.push(event),
      buildOptions: {
        env: { SARVAM_API_KEY: "s" },
        webSocket: () => {
          const socket = {
            sent: [] as string[],
            onopen: null as (() => void) | null,
            onmessage: null as ((event: { data: unknown }) => void) | null,
            onerror: null as (() => void) | null,
            onclose: null as (() => void) | null,
            send(data: string) {
              socket.sent.push(data);
              if (data.includes('"end"')) {
                queueMicrotask(() => {
                  socket.onmessage?.({ data: JSON.stringify({ event: "transcript.partial", text: "hel", language: "en-IN" }) });
                  socket.onmessage?.({ data: JSON.stringify({ event: "transcript.final", text: "hello", language: "en-IN" }) });
                  socket.onmessage?.({ data: JSON.stringify({ event: "session.end" }) });
                });
              }
            },
            close() {
              socket.onclose?.();
            },
          };
          queueMicrotask(() => socket.onopen?.());
          return socket;
        },
      },
    });
    expect(result.streamed).toBe(true);
    expect(result.provider).toBe("sarvam");
    expect(result.transcription.transcript).toBe("hello");
    expect(events.map((event) => event.kind)).toEqual(["interim", "final"]);
  });

  it("serves a batch provider as one final event when --stream is requested", async () => {
    const events: AsrStreamEvent[] = [];
    const fetch = vi.fn(async () => new Response(JSON.stringify({ text: "batch only" }), { status: 200 })) as unknown as typeof fetch;
    const plan = resolveAsrPlan({ provider: "groq" }, { GROQ_API_KEY: "g" }, {}, "linux");
    const result = await transcribeWithPlan({
      audio,
      plan,
      stream: true,
      onEvent: (event) => events.push(event),
      buildOptions: { env: { GROQ_API_KEY: "g" }, fetch },
    });
    expect(result.streamed).toBe(false);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ kind: "final", text: "batch only" });
  });
});

describe("provider construction and listings", () => {
  it("constructs every ASR and TTS provider id without throwing", () => {
    const env = { GROQ_API_KEY: "g", OPENAI_API_KEY: "o", OPENROUTER_API_KEY: "r", SARVAM_API_KEY: "s", DIRGHA_SPEECH_URL: "http://x", DIRGHA_WHISPER_URL: "http://y" };
    for (const id of ["groq", "openai", "openrouter", "sancho-speech", "whisper-http", "local-whisper", "local-parakeet", "sarvam"]) {
      const provider = createAsrProvider(id, id === "local-whisper" ? "/tmp/ggml-base.en.bin" : "model", { env });
      expect(provider.id).toBe(id);
    }
    for (const id of ["openai-tts", "openrouter-tts", "sancho-speech-tts", "sarvam-tts", "local-tts"]) {
      const provider = createTtsProvider(id, "model", { env });
      expect(provider.id).toBe(id);
    }
    expect(() => createAsrProvider("nope", "m", { env })).toThrowError(/Unknown voice provider/);
  });

  it("lists availability honestly for each provider", () => {
    const listings = listVoiceModels({ GROQ_API_KEY: "g", PATH: "/nonexistent" }, "linux");
    const groq = listings.find((entry) => entry.provider === "groq");
    expect(groq).toMatchObject({ available: true, kind: "asr", defaultModel: "whisper-large-v3-turbo" });
    expect(groq?.licence).toContain("Groq");
    const openai = listings.find((entry) => entry.provider === "openai");
    expect(openai?.available).toBe(false);
    expect(openai?.reason).toContain("OPENAI_API_KEY");
    const localWhisper = listings.find((entry) => entry.provider === "local-whisper");
    expect(localWhisper?.available).toBe(false);
    expect(localWhisper?.reason).toContain("whisper-cli");
    const localTts = listings.find((entry) => entry.provider === "local-tts");
    expect(localTts?.available).toBe(false);
  });

  it("reads the voice block from ~/.dirgha/config.json and tolerates corruption", () => {
    const dir = join(homedir(), ".dirgha");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "config.json"), JSON.stringify({ voice: { provider: "openai", model: "whisper-1", language: "hi", tts: { provider: "openai-tts", voice: "nova" } } }));
    expect(readVoiceConfig()).toEqual({ provider: "openai", model: "whisper-1", language: "hi", tts: { provider: "openai-tts", voice: "nova" } });
    writeFileSync(join(dir, "config.json"), "{not json");
    expect(readVoiceConfig()).toEqual({});
  });
});
