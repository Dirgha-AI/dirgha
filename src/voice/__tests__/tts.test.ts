import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { ProviderHttpError, VoiceError } from "../errors.js";
import {
  HEYGEN_TTS_DEFAULT_MODEL,
  HEYGEN_TTS_DEFAULT_VOICE,
  createLocalTtsProvider,
  createOpenAiTtsProvider,
  createOpenRouterTtsProvider,
} from "../providers/tts.js";
import { createCliTtsAdapter, detectAudioPlayer, estimateSpeechDurationMs, playAudioFile, synthesizeSpeech } from "../tts.js";
import type { TtsProvider } from "../types.js";

const signal = () => new AbortController().signal;
const MP3_BYTES = new Uint8Array([0xff, 0xfb, 0x90, 0x44, 0x01, 0x02]);
const PCM_BYTES = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);

function stubBytesFetch(status: number, bytes: Uint8Array) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fetchFn = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    return new Response(bytes, { status });
  }) as unknown as typeof fetch;
  return { fetch: fetchFn, calls };
}

describe("OpenAI TTS provider", () => {
  it("posts model/voice/input/response_format and returns mp3 bytes", async () => {
    const { fetch, calls } = stubBytesFetch(200, MP3_BYTES);
    const provider = createOpenAiTtsProvider({ apiKey: "synthetic-key", fetch });
    const out = await provider.speak({ text: "hello", languageTag: "en", signal: signal() });
    expect(out).toMatchObject({ provider: "openai-tts", model: "gpt-4o-mini-tts", mime: "audio/mpeg" });
    expect(out.audio).toEqual(MP3_BYTES);
    expect(calls[0]?.url).toBe("https://api.openai.com/v1/audio/speech");
    const headers = calls[0]?.init.headers as Record<string, string>;
    expect(headers.Authorization).toBe("Bearer synthetic-key");
    const body = JSON.parse(String(calls[0]?.init.body)) as { model: string; voice: string; input: string; response_format: string };
    expect(body).toEqual({ model: "gpt-4o-mini-tts", voice: "alloy", input: "hello", response_format: "mp3" });
  });

  it("throws ProviderHttpError on non-2xx and on empty audio", async () => {
    const failing = stubBytesFetch(429, new Uint8Array());
    await expect(createOpenAiTtsProvider({ apiKey: "k", fetch: failing.fetch }).speak({ text: "hi", languageTag: "en", signal: signal() })).rejects.toBeInstanceOf(ProviderHttpError);
    const empty = stubBytesFetch(200, new Uint8Array());
    await expect(createOpenAiTtsProvider({ apiKey: "k", fetch: empty.fetch }).speak({ text: "hi", languageTag: "en", signal: signal() })).rejects.toBeInstanceOf(ProviderHttpError);
  });
});

describe("OpenRouter HeyGen TTS provider", () => {
  it("wraps raw PCM16 into a WAV container with model/voice/input and bearer auth", async () => {
    const { fetch, calls } = stubBytesFetch(200, PCM_BYTES);
    const provider = createOpenRouterTtsProvider({ apiKey: "test-key", fetch, env: {} });
    const out = await provider.speak({ text: "Hello, this is Dirgha.", languageTag: "en", signal: signal() });
    expect(out.provider).toBe("openrouter-tts");
    expect(out.model).toBe(HEYGEN_TTS_DEFAULT_MODEL);
    expect(out.mime).toBe("audio/wav");
    expect(Buffer.from(out.audio.subarray(0, 4)).toString("ascii")).toBe("RIFF");
    expect(out.audio.byteLength).toBe(44 + PCM_BYTES.byteLength);
    expect(Buffer.from(out.audio.subarray(44)).equals(Buffer.from(PCM_BYTES))).toBe(true);
    const view = new DataView(out.audio.buffer, out.audio.byteOffset, out.audio.byteLength);
    expect(view.getUint32(24, true)).toBe(24000);
    expect(calls[0]?.url).toBe("https://openrouter.ai/api/v1/audio/speech");
    const headers = calls[0]?.init.headers as Record<string, string>;
    expect(headers.Authorization).toBe("Bearer test-key");
    const body = JSON.parse(String(calls[0]?.init.body)) as { model: string; voice: string; input: string };
    expect(body).toEqual({ model: HEYGEN_TTS_DEFAULT_MODEL, voice: HEYGEN_TTS_DEFAULT_VOICE, input: "Hello, this is Dirgha." });
  });

  it("maps the kamala role to nadine, applies env voice to agent only, and caps input at 2500 chars", async () => {
    const { fetch, calls } = stubBytesFetch(200, PCM_BYTES);
    const provider = createOpenRouterTtsProvider({ apiKey: "k", env: { DIRGHA_TTS_VOICE: "gareth" }, fetch });
    const bodyVoice = (index: number): string => (JSON.parse(String(calls[index]?.init.body)) as { voice: string }).voice;
    await provider.speak({ text: "a", languageTag: "en", signal: signal(), voice: "agent" });
    await provider.speak({ text: "b", languageTag: "en", signal: signal() });
    await provider.speak({ text: "c", languageTag: "en", signal: signal(), voice: "kamala" });
    expect([bodyVoice(0), bodyVoice(1), bodyVoice(2)]).toEqual(["gareth", "gareth", "nadine"]);
    await provider.speak({ text: "x".repeat(3000), languageTag: "en", signal: signal() });
    const body = JSON.parse(String(calls[3]?.init.body)) as { input: string };
    expect(body.input).toHaveLength(2500);
  });

  it("throws ProviderHttpError on non-2xx", async () => {
    const { fetch } = stubBytesFetch(429, new Uint8Array());
    await expect(createOpenRouterTtsProvider({ apiKey: "k", fetch, env: {} }).speak({ text: "hi", languageTag: "en", signal: signal() })).rejects.toBeInstanceOf(ProviderHttpError);
  });
});

describe("local system TTS provider", () => {
  it("runs espeak-ng -w on Linux and returns the WAV bytes", async () => {
    const calls: Array<{ command: string; args: readonly string[] }> = [];
    const provider = createLocalTtsProvider({
      binary: "/usr/bin/espeak-ng",
      platform: "linux",
      env: { PATH: "/usr/bin" },
      runner: (command, args) => {
        calls.push({ command, args });
        const out = args[args.indexOf("-w") + 1]!;
        writeFileSync(out, new Uint8Array([0x52, 0x49, 0x46, 0x46, 1, 2, 3, 4]));
        return { status: 0, stdout: "", stderr: "" };
      },
    });
    const out = await provider.speak({ text: "hello", languageTag: "en", signal: signal() });
    expect(out).toMatchObject({ provider: "local-tts", model: "espeak", mime: "audio/wav" });
    expect(out.audio.byteLength).toBe(8);
    expect(calls[0]?.command).toBe("/usr/bin/espeak-ng");
    expect(calls[0]?.args).toContain("-w");
    expect(calls[0]?.args[calls[0].args.length - 1]).toBe("hello");
  });

  it("runs say -o on macOS with the requested voice", async () => {
    const calls: Array<{ command: string; args: readonly string[] }> = [];
    const provider = createLocalTtsProvider({
      binary: "/usr/bin/say",
      platform: "darwin",
      env: { PATH: "/usr/bin" },
      runner: (command, args) => {
        calls.push({ command, args });
        const out = args[args.indexOf("-o") + 1]!;
        writeFileSync(out, new Uint8Array([0x52, 0x49, 0x46, 0x46]));
        return { status: 0, stdout: "", stderr: "" };
      },
    });
    const out = await provider.speak({ text: "hello", languageTag: "en", signal: signal(), voice: "Samantha" });
    expect(out.model).toBe("say");
    expect(calls[0]?.args.slice(0, 2)).toEqual(["-v", "Samantha"]);
    expect(calls[0]?.args).toContain("--data-format=LEI16@22050");
  });

  it("reports tts_unavailable when no local engine exists", async () => {
    const provider = createLocalTtsProvider({ platform: "linux", env: { PATH: "/nonexistent" } });
    await expect(provider.speak({ text: "hi", languageTag: "en", signal: signal() })).rejects.toMatchObject({ code: "tts_unavailable" });
  });
});

describe("CLI TTS adapter and playback", () => {
  const fakeProvider = (bytes = MP3_BYTES): TtsProvider => ({
    id: "fake-tts",
    model: "fake-1",
    async speak(call) {
      return { provider: "fake-tts", model: "fake-1", audio: bytes, mime: "audio/mpeg" };
    },
  });

  it("synthesizes, saves --out and plays through the injected player", async () => {
    const dir = mkdtempSync(join(tmpdir(), "dirgha-tts-test-"));
    const outPath = join(dir, "speech.mp3");
    const played: string[] = [];
    const adapter = createCliTtsAdapter({
      provider: fakeProvider(),
      languageTag: "en",
      outPath,
      play: true,
      playFile: (path) => {
        played.push(path);
        return true;
      },
    });
    expect(adapter.availability()).toEqual({ available: true });
    const outcome = await adapter.speak({ text: "hello", languageTag: "en" });
    expect(outcome).toBe("ended");
    expect(existsSync(outPath)).toBe(true);
    expect(readFileSync(outPath)).toEqual(Buffer.from(MP3_BYTES));
    expect(played).toHaveLength(1);
    expect(played[0]).toMatch(/speech\.mp3$/);
  });

  it("saves without playing when play is false", async () => {
    const dir = mkdtempSync(join(tmpdir(), "dirgha-tts-test-"));
    const outPath = join(dir, "speech.mp3");
    let played = 0;
    const adapter = createCliTtsAdapter({
      provider: fakeProvider(),
      languageTag: "en",
      outPath,
      play: false,
      playFile: () => {
        played += 1;
        return true;
      },
    });
    expect(await adapter.speak({ text: "hello", languageTag: "en" })).toBe("ended");
    expect(played).toBe(0);
    expect(existsSync(outPath)).toBe(true);
  });

  it("reports unavailable when playback is requested with no player and no --out", () => {
    const adapter = createCliTtsAdapter({ provider: fakeProvider(), languageTag: "en", play: true, player: null });
    expect(adapter.availability()).toEqual({ available: false, reason: "no_speech_synthesis" });
  });

  it("returns failed when the provider errors or playback fails", async () => {
    const failing: TtsProvider = {
      id: "failing",
      model: "m",
      async speak() {
        throw new VoiceError("provider_error", "boom");
      },
    };
    const adapter = createCliTtsAdapter({ provider: failing, languageTag: "en", play: false, outPath: join(tmpdir(), "never-written.mp3") });
    expect(await adapter.speak({ text: "hello", languageTag: "en" })).toBe("failed");
    const badPlay = createCliTtsAdapter({ provider: fakeProvider(), languageTag: "en", play: true, playFile: () => false });
    expect(await badPlay.speak({ text: "hello", languageTag: "en" })).toBe("failed");
  });

  it("detects a player from PATH and plays through an injected runner", () => {
    const bin = mkdtempSync(join(tmpdir(), "dirgha-player-"));
    writeFileSync(join(bin, "ffplay"), "#!/bin/sh\nexit 0\n");
    chmodSync(join(bin, "ffplay"), 0o755);
    const player = detectAudioPlayer({ PATH: bin }, "linux");
    expect(player?.binary).toBe(join(bin, "ffplay"));
    const calls: string[][] = [];
    const played = playAudioFile("/tmp/a.wav", {
      player,
      run: (_binary, args) => {
        calls.push([...args]);
        return { status: 0 };
      },
    });
    expect(played).toBe(true);
    expect(calls[0]).toEqual(["-nodisp", "-autoexit", "-loglevel", "error", "/tmp/a.wav"]);
    expect(playAudioFile("/tmp/a.wav", { player: null })).toBe(false);
  });

  it("estimates spoken duration and synthesizes under a deadline", async () => {
    expect(estimateSpeechDurationMs("one two three")).toBe(1100);
    expect(estimateSpeechDurationMs("word ".repeat(30))).toBe(4200);
    const out = await synthesizeSpeech(fakeProvider(), { text: "hi", languageTag: "en" });
    expect(out.provider).toBe("fake-tts");
  });
});
