import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ProviderHttpError, VoiceError, withTimeout } from "../errors.js";
import { createLocalParakeetProvider, createLocalWhisperProvider, localChildEnv, parseWhisperCppJson } from "../providers/local.js";
import { createOpenRouterAsrProvider, openRouterAsrModelFromEnv } from "../providers/openrouter-audio.js";
import { createSanchoSpeechAsrProvider, createSanchoSpeechTtsProvider } from "../providers/sancho-speech.js";
import {
  createSarvamAsrProvider,
  createSarvamTtsProvider,
  sarvamRealtimeLanguageCode,
  sarvamRealtimeUrl,
  type SarvamSocketLike,
} from "../providers/sarvam.js";
import { createWhisperProvider } from "../providers/whisper.js";
import type { AsrStreamEvent } from "../types.js";

const signal = () => new AbortController().signal;
const WAV_BYTES = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x41, 0x56, 0x45]);

interface CapturedCall {
  readonly url: string;
  readonly init: RequestInit;
}

function stubJsonFetch(status: number, body: unknown): { readonly fetch: typeof fetch; readonly calls: CapturedCall[] } {
  const calls: CapturedCall[] = [];
  const fetchFn = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  }) as unknown as typeof fetch;
  return { fetch: fetchFn, calls };
}

afterEach(() => {
  delete process.env.DIRGHA_OPENROUTER_ASR_MODEL;
});

describe("whisper provider (Groq / OpenAI / custom endpoint)", () => {
  it("posts multipart audio with verbose_json segments and parses confidence/language", async () => {
    const { fetch, calls } = stubJsonFetch(200, {
      text: " hello world ",
      language: "english",
      segments: [
        { text: "hello", start: 0, end: 0.4, avg_logprob: -0.1053605 },
        { text: "world", start: 0.4, end: 0.9, avg_logprob: -2.302585 },
      ],
    });
    const provider = createWhisperProvider({
      id: "groq",
      baseUrl: "https://api.groq.com/openai/v1/audio/transcriptions",
      apiKey: "synthetic-key",
      model: "whisper-large-v3-turbo",
      fetch,
    });
    const out = await provider.transcribe({ audio: WAV_BYTES, languageTag: "en-IN", signal: signal() });
    expect(out.provider).toBe("groq");
    expect(out.model).toBe("whisper-large-v3-turbo");
    expect(out.transcript).toBe("hello world");
    expect(out.confidence).toBeCloseTo(0.1, 6);
    // "english" is a full name, not a code-shaped tag: not forwarded as a language tag.
    expect(out.languageTag).toBeUndefined();
    expect(out.segments).toHaveLength(2);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe("https://api.groq.com/openai/v1/audio/transcriptions");
    const headers = calls[0]?.init.headers as Headers;
    expect(headers.get("Authorization")).toBe("Bearer synthetic-key");
    const form = calls[0]?.init.body as FormData;
    expect(form.get("model")).toBe("whisper-large-v3-turbo");
    expect(form.get("response_format")).toBe("verbose_json");
    expect(form.get("timestamp_granularities[]")).toBe("segment");
    expect(form.get("language")).toBe("en");
    const file = form.get("file") as Blob;
    expect(file.type).toBe("audio/wav");
  });

  it("accepts the custom whisper-http `transcript` contract and json response format", async () => {
    const { fetch, calls } = stubJsonFetch(200, { transcript: "custom words", language: "hi" });
    const provider = createWhisperProvider({
      id: "whisper-http",
      baseUrl: "https://whisper.internal/v1/audio/transcriptions",
      apiKey: "k",
      model: "whisper-1",
      verbose: false,
      fetch,
    });
    const out = await provider.transcribe({ audio: WAV_BYTES, languageTag: "hi-Latn", signal: signal() });
    expect(out).toEqual({ provider: "whisper-http", model: "whisper-1", transcript: "custom words", languageTag: "hi" });
    const form = calls[0]?.init.body as FormData;
    expect(form.get("response_format")).toBe("json");
    expect(form.get("language")).toBe("hi");
  });

  it("throws ProviderHttpError on non-2xx and on a malformed body", async () => {
    const failing = stubJsonFetch(401, { error: "nope" });
    const provider = createWhisperProvider({ id: "openai", baseUrl: "https://api.openai.com/v1/audio/transcriptions", apiKey: "k", model: "whisper-1", fetch: failing.fetch });
    await expect(provider.transcribe({ audio: WAV_BYTES, languageTag: "en", signal: signal() })).rejects.toBeInstanceOf(ProviderHttpError);
    const malformed = stubJsonFetch(200, { unexpected: true });
    const provider2 = createWhisperProvider({ id: "openai", baseUrl: "https://api.openai.com/v1/audio/transcriptions", apiKey: "k", model: "whisper-1", fetch: malformed.fetch });
    await expect(provider2.transcribe({ audio: WAV_BYTES, languageTag: "en", signal: signal() })).rejects.toBeInstanceOf(ProviderHttpError);
  });
});

describe("OpenRouter ASR provider", () => {
  it("transcribes via multipart form-data with model, language and audio file", async () => {
    const { fetch, calls } = stubJsonFetch(200, { text: "  I have fever since yesterday  " });
    const provider = createOpenRouterAsrProvider({ apiKey: "synthetic-key", fetch });
    const out = await provider.transcribe({ audio: WAV_BYTES, languageTag: "en-IN", signal: signal() });
    expect(out).toEqual({ provider: "openrouter", model: "openai/whisper-large-v3-turbo", transcript: "I have fever since yesterday" });
    expect(calls[0]?.url).toBe("https://openrouter.ai/api/v1/audio/transcriptions");
    const form = calls[0]?.init.body as FormData;
    expect(form.get("model")).toBe("openai/whisper-large-v3-turbo");
    expect(form.get("language")).toBe("en");
    expect(form.get("response_format")).toBe("verbose_json");
    expect(form.get("timestamp_granularities[]")).toBe("segment");
    expect((form.get("file") as Blob).type).toBe("audio/wav");
  });

  it("honours the DIRGHA_OPENROUTER_ASR_MODEL env override and maps Hindi tags", async () => {
    process.env.DIRGHA_OPENROUTER_ASR_MODEL = "openai/whisper-1";
    expect(openRouterAsrModelFromEnv()).toBe("openai/whisper-1");
    const { fetch, calls } = stubJsonFetch(200, { text: "बुखार है", language: "hi" });
    const provider = createOpenRouterAsrProvider({ apiKey: "k", fetch });
    const out = await provider.transcribe({ audio: WAV_BYTES, languageTag: "hi-Latn", signal: signal() });
    expect(out.model).toBe("openai/whisper-1");
    expect(out.languageTag).toBe("hi");
    expect((calls[0]?.init.body as FormData).get("language")).toBe("hi");
  });

  it("returns verbose_json segments and worst-segment confidence", async () => {
    const { fetch } = stubJsonFetch(200, {
      text: "hello world",
      language: "en",
      segments: [
        { text: "hello", start: 0, end: 0.4, avg_logprob: -0.1053605 },
        { text: "world", start: 0.4, end: 0.9, avg_logprob: -2.302585 },
      ],
    });
    const provider = createOpenRouterAsrProvider({ apiKey: "k", fetch });
    const out = await provider.transcribe({ audio: WAV_BYTES, languageTag: "en", signal: signal() });
    expect(out.confidence).toBeCloseTo(0.1, 6);
    expect(out.segments).toHaveLength(2);
  });

  it("throws ProviderHttpError on non-2xx and on a malformed body", async () => {
    const failing = stubJsonFetch(401, { error: "nope" });
    await expect(createOpenRouterAsrProvider({ apiKey: "k", fetch: failing.fetch }).transcribe({ audio: WAV_BYTES, languageTag: "en", signal: signal() })).rejects.toBeInstanceOf(ProviderHttpError);
    const malformed = stubJsonFetch(200, { unexpected: true });
    await expect(createOpenRouterAsrProvider({ apiKey: "k", fetch: malformed.fetch }).transcribe({ audio: WAV_BYTES, languageTag: "en", signal: signal() })).rejects.toBeInstanceOf(ProviderHttpError);
  });
});

describe("sancho-speech self-hosted adapter", () => {
  it("posts multipart audio, normalized language and final=true to /v1/stt", async () => {
    const { fetch, calls } = stubJsonFetch(200, { text: "मुझे कल से बुखार है", language: "hi" });
    const provider = createSanchoSpeechAsrProvider({ baseUrl: "http://10.0.8.4:8000/", fetch });
    const out = await provider.transcribe({ audio: new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 1, 2]), languageTag: "hi-Latn", signal: signal() });
    expect(out).toEqual({ provider: "sancho-speech", model: "whisper-small", transcript: "मुझे कल से बुखार है", languageTag: "hi" });
    expect(calls[0]?.url).toBe("http://10.0.8.4:8000/v1/stt");
    const form = calls[0]?.init.body as FormData;
    expect(form.get("language")).toBe("hi");
    expect(form.get("final")).toBe("true");
    expect((form.get("audio") as Blob).type).toBe("audio/webm");
  });

  it("forwards confidence and segments when the service supplies them", async () => {
    const { fetch } = stubJsonFetch(200, {
      text: "hello",
      language: "en",
      confidence: 0.91,
      segments: [{ text: "hello", startMs: 0, endMs: 300, confidence: 0.9 }],
    });
    const out = await createSanchoSpeechAsrProvider({ baseUrl: "http://x", fetch }).transcribe({ audio: WAV_BYTES, languageTag: "en", signal: signal() });
    expect(out.confidence).toBe(0.91);
    expect(out.segments).toHaveLength(1);
  });

  it("TTS posts JSON to /v1/tts and returns WAV bytes", async () => {
    const calls: CapturedCall[] = [];
    const fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), init: init ?? {} });
      return new Response(WAV_BYTES, { status: 200 });
    }) as typeof fetch;
    const provider = createSanchoSpeechTtsProvider({ baseUrl: "http://speech.local", fetch });
    const out = await provider.speak({ text: "नमस्ते", languageTag: "hi-IN", signal: signal() });
    expect(out.provider).toBe("sancho-speech-tts");
    expect(out.model).toBe("piper-hi-pratham");
    expect(out.mime).toBe("audio/wav");
    expect(out.audio).toEqual(WAV_BYTES);
    expect(calls[0]?.url).toBe("http://speech.local/v1/tts");
    expect(JSON.parse(String(calls[0]?.init.body))).toEqual({ text: "नमस्ते", language: "hi" });
  });

  it("rejects a blank baseUrl", () => {
    expect(() => createSanchoSpeechAsrProvider({ baseUrl: "   " })).toThrow();
    expect(() => createSanchoSpeechTtsProvider({ baseUrl: "" })).toThrow();
  });
});

class FakeSarvamSocket implements SarvamSocketLike {
  readonly sent: string[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((event: { readonly data: unknown }) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: (() => void) | null = null;

  constructor(private readonly onEnd: (socket: FakeSarvamSocket) => void) {
    queueMicrotask(() => this.onopen?.());
  }

  send(data: string): void {
    this.sent.push(data);
    const parsed = JSON.parse(data) as { event?: string };
    if (parsed.event === "end") this.onEnd(this);
  }

  close(): void {
    this.onclose?.();
  }

  emit(payload: Record<string, unknown>): void {
    this.onmessage?.({ data: JSON.stringify(payload) });
  }
}

async function collectStream(provider: ReturnType<typeof createSarvamAsrProvider>, audio: Uint8Array, languageTag = "hi"): Promise<AsrStreamEvent[]> {
  const events: AsrStreamEvent[] = [];
  for await (const event of provider.transcribeStream!({ audio, languageTag, signal: signal() })) {
    events.push(event);
  }
  return events;
}

describe("Sarvam realtime streaming (documented contract, not live-verified)", () => {
  it("maps language tags to realtime codes and builds the documented URL", () => {
    expect(sarvamRealtimeLanguageCode("hi")).toBe("hi-IN");
    expect(sarvamRealtimeLanguageCode("hi-Latn")).toBe("hi-IN");
    expect(sarvamRealtimeLanguageCode("ta-IN")).toBe("ta-IN");
    expect(sarvamRealtimeLanguageCode("ar")).toBe("auto");
    expect(sarvamRealtimeLanguageCode("xx")).toBe("auto");
    expect(sarvamRealtimeUrl("https://api.sarvam.ai", "hi-IN")).toBe(
      "wss://api.sarvam.ai/speech-to-text-realtime/ws?language_code=hi-IN&model=saaras%3Av4&return_timestamps=true",
    );
  });

  it("streams partials and finals over a fake socket; language confidence is NOT ASR confidence", async () => {
    let socket: FakeSarvamSocket | undefined;
    let seenUrl = "";
    let seenProtocols: readonly string[] = [];
    const provider = createSarvamAsrProvider({
      apiKey: "synthetic-sarvam-key",
      fetch: vi.fn(async () => new Response("", { status: 500 })) as unknown as typeof fetch,
      webSocket: (url, protocols) => {
        seenUrl = url;
        seenProtocols = protocols;
        socket = new FakeSarvamSocket((s) => {
          s.emit({ event: "session.begin", request_id: "req-1" });
          s.emit({ event: "transcript.partial", utterance_idx: 0, text: "मुझे बुखार", language: "hi-IN" });
          s.emit({
            event: "transcript.final",
            utterance_idx: 0,
            text: "मुझे कल से बुखार है",
            language: "hi-IN",
            language_confidence: 0.99,
            start_s: 0.5,
            end_s: 1.25,
          });
          s.emit({ event: "session.end", request_id: "req-1", total_utterances: 1 });
        });
        return socket;
      },
    });
    const events = await collectStream(provider, pcm16Wav(1600));
    expect(seenUrl).toContain("language_code=hi-IN");
    expect(seenProtocols).toEqual(["api-subscription-key.synthetic-sarvam-key"]);
    expect(socket?.sent.some((line) => line.includes('"audio_input"'))).toBe(true);
    expect(socket?.sent[socket.sent.length - 1]).toContain('"end"');
    expect(events).toHaveLength(2);
    expect(events[0]).toMatchObject({ kind: "interim", text: "मुझे बुखार", confidence: null, languageTag: "hi-IN", utteranceIndex: 0 });
    expect(events[1]).toMatchObject({ kind: "final", text: "मुझे कल से बुखार है", confidence: null, languageTag: "hi-IN" });
    expect(events[1]?.segment).toEqual({
      text: "मुझे कल से बुखार है",
      startMs: 500,
      endMs: 1250,
      confidence: null,
      languageTag: "hi-IN",
    });
  });

  it("fatal wire errors surface as typed provider errors with the status only", async () => {
    const provider = createSarvamAsrProvider({
      apiKey: "synthetic-sarvam-key",
      fetch: vi.fn(async () => new Response("", { status: 500 })) as unknown as typeof fetch,
      webSocket: () =>
        new FakeSarvamSocket((s) => {
          s.emit({ event: "error", code: "invalid_subscription_key", is_fatal: true, message: "SYNTHETIC-SECRET-MARKER", status_code: 401 });
        }),
    });
    const attempt = collectStream(provider, pcm16Wav(1600));
    await expect(attempt).rejects.toBeInstanceOf(ProviderHttpError);
    await expect(attempt).rejects.toMatchObject({ status: 401 });
    await expect(attempt).rejects.not.toMatchObject({ message: expect.stringContaining("SYNTHETIC-SECRET-MARKER") });
  });

  it("non-WAV audio falls back to the batch call as one final event", async () => {
    const urls: string[] = [];
    const forms: FormData[] = [];
    const provider = createSarvamAsrProvider({
      apiKey: "synthetic-sarvam-key",
      fetch: (async (url: string | URL | Request, init?: RequestInit) => {
        urls.push(String(url));
        forms.push(init?.body as FormData);
        return new Response(JSON.stringify({ transcript: "batch words", language_code: "hi-IN" }), { status: 200 });
      }) as typeof fetch,
      webSocket: () => {
        throw new Error("socket must not open for the batch fallback");
      },
    });
    const events = await collectStream(provider, new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 9]));
    expect(events).toEqual([
      { provider: "sarvam", model: "saaras:v4", kind: "final", text: "batch words", confidence: null, languageTag: "hi-IN" },
    ]);
    expect(urls).toEqual(["https://api.sarvam.ai/speech-to-text"]);
    expect(forms[0]?.get("language_code")).toBe("hi-IN");
    await collectStream(provider, new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 9]), "xx");
    expect(forms[1]?.get("language_code")).toBe("auto");
  });

  it("TTS decodes base64 audio from /text-to-speech", async () => {
    const wav = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x41, 0x56, 0x45]);
    const fetch = (async () => new Response(JSON.stringify({ audios: [Buffer.from(wav).toString("base64")] }), { status: 200 })) as typeof fetch;
    const provider = createSarvamTtsProvider({ apiKey: "k", fetch });
    const out = await provider.speak({ text: "नमस्ते", languageTag: "hi-IN", signal: signal() });
    expect(out.provider).toBe("sarvam-tts");
    expect(out.mime).toBe("audio/wav");
    expect(out.audio).toEqual(wav);
  });
});

function pcm16Wav(samples: number, sampleRate = 16000): Uint8Array {
  const dataBytes = samples * 2;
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
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeText(36, "data");
  view.setUint32(40, dataBytes, true);
  for (let index = 0; index < samples; index += 1) view.setInt16(44 + index * 2, 1000, true);
  return bytes;
}

describe("local engines (whisper.cpp, parakeet-mlx)", () => {
  it("parses whisper.cpp -oj JSON into segments and text", () => {
    const parsed = parseWhisperCppJson({
      result: { language: "en" },
      transcription: [
        { offsets: { from: 0, to: 500 }, text: " Hello world" },
        { offsets: { from: 500, to: 1200 }, text: " second line" },
        { offsets: { from: 1200, to: 1300 }, text: "   " },
      ],
    });
    expect(parsed.text).toBe("Hello world second line");
    expect(parsed.languageTag).toBe("en");
    expect(parsed.segments).toEqual([
      { text: "Hello world", startMs: 0, endMs: 500, confidence: null, languageTag: "en" },
      { text: "second line", startMs: 500, endMs: 1200, confidence: null, languageTag: "en" },
    ]);
  });

  it("runs whisper-cli with the model, input, -oj and language, and reads the JSON sidecar", async () => {
    const calls: Array<{ command: string; args: readonly string[]; env: Readonly<Record<string, string>> }> = [];
    const modelPath = join(mkdtempSync(join(tmpdir(), "dirgha-voice-model-")), "ggml-base.en.bin");
    writeFileSync(modelPath, "model");
    const provider = createLocalWhisperProvider({
      modelPath,
      binary: "/usr/bin/whisper-cli",
      env: { PATH: "/usr/bin", GROQ_API_KEY: "must-not-leak" },
      runner: (command, args, options) => {
        calls.push({ command, args, env: options.env });
        const ofIndex = args.indexOf("-of");
        const prefix = args[ofIndex + 1]!;
        writeFileSync(`${prefix}.json`, JSON.stringify({ result: { language: "en" }, transcription: [{ offsets: { from: 0, to: 400 }, text: " local words" }] }));
        return { status: 0, stdout: "", stderr: "" };
      },
    });
    const out = await provider.transcribe({ audio: WAV_BYTES, languageTag: "en-US", signal: signal() });
    expect(out).toMatchObject({ provider: "local-whisper", model: "ggml-base.en.bin", transcript: "local words", languageTag: "en" });
    expect(calls[0]?.command).toBe("/usr/bin/whisper-cli");
    expect(calls[0]?.args).toContain("-m");
    expect(calls[0]?.args).toContain(modelPath);
    expect(calls[0]?.args).toContain("-oj");
    expect(calls[0]?.args).toContain("-l");
    expect(calls[0]?.args[calls[0].args.indexOf("-l") + 1]).toBe("en");
    expect(calls[0]?.env.GROQ_API_KEY).toBeUndefined();
  });

  it("reports a missing whisper.cpp binary with an install hint", async () => {
    const provider = createLocalWhisperProvider({ modelPath: "/models/ggml-base.en.bin", env: { PATH: "/nonexistent" } });
    await expect(provider.transcribe({ audio: WAV_BYTES, languageTag: "en", signal: signal() })).rejects.toMatchObject({ code: "missing_binary" });
  });

  it("runs parakeet-mlx with the desktop contract and reads <basename>.json", async () => {
    const calls: Array<{ command: string; args: readonly string[] }> = [];
    const provider = createLocalParakeetProvider({
      binary: "/usr/local/bin/parakeet-mlx",
      env: { PATH: "/usr/bin" },
      runner: (command, args) => {
        calls.push({ command, args });
        const outDir = args[args.indexOf("--output-dir") + 1]!;
        const input = args[0]!;
        const base = input.split("/").pop()!.replace(/\.[^.]+$/, "");
        writeFileSync(`${outDir}/${base}.json`, JSON.stringify({ text: " parakeet words " }));
        return { status: 0, stdout: "", stderr: "" };
      },
    });
    const out = await provider.transcribe({ audio: WAV_BYTES, languageTag: "en", signal: signal() });
    expect(out).toEqual({ provider: "local-parakeet", model: "mlx-community/parakeet-tdt-0.6b-v3", transcript: "parakeet words" });
    expect(calls[0]?.command).toBe("/usr/local/bin/parakeet-mlx");
    expect(calls[0]?.args).toContain("--model");
    expect(calls[0]?.args).toContain("--output-format");
    expect(calls[0]?.args).toContain("json");
    expect(calls[0]?.args).toContain("--output-dir");
  });

  it("localChildEnv forwards only the allowlisted variables", () => {
    const env = localChildEnv({ PATH: "/bin", HOME: "/home/x", OPENAI_API_KEY: "secret", GROQ_API_KEY: "secret2" });
    expect(env.PATH).toBe("/bin");
    expect(env.HOME).toBe("/home/x");
    expect(env.OPENAI_API_KEY).toBeUndefined();
    expect(env.GROQ_API_KEY).toBeUndefined();
    expect(env.NUMBA_DISABLE_JIT).toBe("1");
  });
});

describe("error mapping and deadlines", () => {
  it("maps 429 to rate_limited and other HTTP failures to provider_http with status only", async () => {
    const limited = stubJsonFetch(429, { error: "slow down" });
    const provider = createWhisperProvider({ id: "groq", baseUrl: "https://x", apiKey: "k", model: "m", fetch: limited.fetch });
    await expect(provider.transcribe({ audio: WAV_BYTES, languageTag: "en", signal: signal() })).rejects.toMatchObject({ status: 429 });
    const { mapProviderError } = await import("../errors.js");
    expect(mapProviderError(new ProviderHttpError(429)).code).toBe("rate_limited");
    expect(mapProviderError(new ProviderHttpError(500)).code).toBe("provider_http");
    expect(mapProviderError(new Error("boom")).code).toBe("provider_error");
  });

  it("withTimeout aborts the call and rejects with a typed timeout", async () => {
    const attempt = withTimeout(async (abortSignal) => {
      await new Promise((resolve) => setTimeout(resolve, 50));
      if (abortSignal.aborted) throw new Error("aborted");
      return "late";
    }, 5);
    await expect(attempt).rejects.toBeInstanceOf(VoiceError);
    await expect(attempt).rejects.toMatchObject({ code: "timeout" });
  });
});
