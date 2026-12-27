import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { runVoice, type VoiceCommandDeps } from "../../cli/subcommands/voice.js";
import { createMemorySpeechPackStore } from "../speech-packs.js";

const WAV = new Uint8Array(44 + 3200);
{
  const view = new DataView(WAV.buffer);
  WAV.set([0x52, 0x49, 0x46, 0x46], 0);
  WAV.set([0x57, 0x41, 0x56, 0x45], 8);
  WAV.set([0x66, 0x6d, 0x74, 0x20], 12);
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, 16000, true);
  view.setUint32(28, 32000, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  WAV.set([0x64, 0x61, 0x74, 0x61], 36);
  view.setUint32(40, 3200, true);
}

function fixtureFile(): string {
  const dir = mkdtempSync(join(tmpdir(), "dirgha-voice-fixture-"));
  const path = join(dir, "clip.wav");
  writeFileSync(path, WAV);
  return path;
}

async function run(args: string[], deps: VoiceCommandDeps = {}): Promise<{ code: number; out: string; err: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runVoice(args, { cwd: process.cwd() }, {
    stdout: (text) => out.push(text),
    stderr: (text) => err.push(text),
    ...deps,
  });
  return { code, out: out.join(""), err: err.join("") };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

const VERBOSE_REPLY = {
  text: "hello world",
  language: "english",
  segments: [
    { text: "hello", start: 0, end: 0.4, avg_logprob: -0.1053605 },
    { text: "world", start: 0.4, end: 0.9, avg_logprob: -0.1053605 },
  ],
};

describe("dirgha voice CLI", () => {
  it("transcribes a file through an explicit provider and prints JSON with sanitized telemetry", async () => {
    const fetch = vi.fn(async () => jsonResponse(VERBOSE_REPLY)) as unknown as typeof fetch;
    const result = await run(["--file", fixtureFile(), "--provider", "groq", "--json"], {
      env: { GROQ_API_KEY: "synthetic-key" },
      fetch,
      platform: "linux",
    });
    expect(result.code).toBe(0);
    const payload = JSON.parse(result.out) as Record<string, unknown>;
    expect(payload).toMatchObject({
      text: "hello world",
      status: "accepted",
      provider: "groq",
      model: "whisper-large-v3-turbo",
      language: "en",
      streamed: false,
    });
    expect(payload.confidence).toBeCloseTo(0.9, 2);
    expect((payload.segments as unknown[]).length).toBe(2);
    expect(payload.attempts).toEqual([expect.objectContaining({ provider: "groq", ok: true })]);
    const telemetry = payload.telemetry as Array<Record<string, unknown>>;
    expect(telemetry).toHaveLength(1);
    expect(telemetry[0]).toMatchObject({ surface: "cli", adapter: "groq", outcome: "accepted", locale: "en" });
    expect(JSON.stringify(telemetry)).not.toContain("hello world");
    expect(result.err).toContain("⏳ Transcribing...");
  });

  it("prints plain text without --json (existing behaviour)", async () => {
    const fetch = vi.fn(async () => jsonResponse({ text: "plain words" })) as unknown as typeof fetch;
    const result = await run(["--file", fixtureFile(), "--provider", "openai"], {
      env: { OPENAI_API_KEY: "k" },
      fetch,
      platform: "linux",
    });
    expect(result.code).toBe(0);
    expect(result.out).toBe("plain words\n");
  });

  it("accepts --base-url for whisper-http without any env key", async () => {
    const fetch = vi.fn(async () => jsonResponse({ text: "custom endpoint words" })) as unknown as typeof fetch;
    const result = await run(["--file", fixtureFile(), "--provider", "whisper-http", "--base-url", "http://127.0.0.1:9/asr"], {
      env: {},
      fetch,
      platform: "linux",
    });
    expect(result.code).toBe(0);
    expect(result.out).toBe("custom endpoint words\n");
  });

  it("falls through to the next configured provider and reports attempts with --verbose", async () => {
    const urls: string[] = [];
    const fetch = vi.fn(async (url: string | URL | Request) => {
      urls.push(String(url));
      if (String(url).includes("groq")) return new Response("down", { status: 503 });
      return jsonResponse({ text: "from openai" });
    }) as unknown as typeof fetch;
    const result = await run(["--file", fixtureFile(), "--json", "--verbose"], {
      env: { GROQ_API_KEY: "g", OPENAI_API_KEY: "o" },
      fetch,
      platform: "linux",
    });
    expect(result.code).toBe(0);
    const payload = JSON.parse(result.out) as { provider: string; attempts: Array<{ provider: string; ok: boolean; errorCode?: string }> };
    expect(payload.provider).toBe("openai");
    expect(payload.attempts.map((attempt) => `${attempt.provider}:${attempt.ok ? "ok" : attempt.errorCode}`)).toEqual(["groq:provider_http", "openai:ok"]);
    expect(urls).toHaveLength(2);
    expect(result.err).toContain("[voice] groq/whisper-large-v3-turbo failed (provider_http)");
  });

  it("repairs low-confidence transcripts instead of printing or sending them", async () => {
    const fetch = vi.fn(async () =>
      jsonResponse({ text: "mumbled words", segments: [{ text: "mumbled words", start: 0, end: 1, avg_logprob: -2.3 }] }),
    ) as unknown as typeof fetch;
    const ask = vi.fn(async () => 0);
    const result = await run(["--file", fixtureFile(), "--provider", "groq", "--json", "explain this"], {
      env: { GROQ_API_KEY: "g" },
      fetch,
      platform: "linux",
      ask,
    });
    expect(result.code).toBe(1);
    expect(result.err).toContain("confidence is too low");
    expect(result.err).toContain("mumbled words");
    expect(ask).not.toHaveBeenCalled();
    const payload = JSON.parse(result.out) as { status: string; repairReason: string };
    expect(payload).toMatchObject({ status: "repair", repairReason: "low_confidence" });
  });

  it('sends the transcript plus the trailing prompt to ask (dirgha voice "prompt")', async () => {
    const fetch = vi.fn(async () => jsonResponse({ text: "fix the bug" })) as unknown as typeof fetch;
    const ask = vi.fn(async () => 0);
    const result = await run(["--file", fixtureFile(), "--provider", "groq", "in", "calc.py"], {
      env: { GROQ_API_KEY: "g" },
      fetch,
      platform: "linux",
      ask,
    });
    expect(result.code).toBe(0);
    expect(result.out).toBe("fix the bug\n");
    expect(ask).toHaveBeenCalledWith("fix the bug\n\nin calc.py", expect.anything());
    expect(result.err).toContain("Sending to agent");
  });

  it("records for --seconds with the detected recorder and transcribes the clip", async () => {
    const dir = mkdtempSync(join(tmpdir(), "dirgha-voice-rec-"));
    const calls: Array<{ recorder: string; duration: number; device?: string }> = [];
    const fetch = vi.fn(async () => jsonResponse({ text: "recorded words" })) as unknown as typeof fetch;
    const result = await run(["--provider", "groq", "--seconds", "5", "--device", "hw:1,0"], {
      env: { GROQ_API_KEY: "g" },
      fetch,
      platform: "linux",
      tempDir: dir,
      detectRecorder: () => "arecord",
      recordAudio: (recorder, outPath, duration, options) => {
        calls.push({ recorder, duration, ...(options?.device === undefined ? {} : { device: options.device }) });
        writeFileSync(outPath, WAV);
        return true;
      },
    });
    expect(result.code).toBe(0);
    expect(result.out).toBe("recorded words\n");
    expect(calls).toEqual([{ recorder: "arecord", duration: 5, device: "hw:1,0" }]);
    expect(result.err).toContain("🎤 Recording for 5 seconds... (speak now)");
  });

  it("supports --auto-stop recording and reports no speech honestly", async () => {
    const fetch = vi.fn(async () => jsonResponse({ text: "auto words" })) as unknown as typeof fetch;
    const ok = await run(["--provider", "groq", "--auto-stop"], {
      env: { GROQ_API_KEY: "g" },
      fetch,
      platform: "linux",
      detectRecorder: () => "arecord",
      recordUntilSilence: async () => ({ wav: WAV, reason: "stopped", heardSpeech: true, durationMs: 4200 }),
    });
    expect(ok.code).toBe(0);
    expect(ok.out).toBe("auto words\n");
    const silent = await run(["--provider", "groq", "--auto-stop"], {
      env: { GROQ_API_KEY: "g" },
      fetch,
      platform: "linux",
      detectRecorder: () => "arecord",
      recordUntilSilence: async () => ({ wav: new Uint8Array(44), reason: "no_speech", heardSpeech: false, durationMs: 12000 }),
    });
    expect(silent.code).toBe(1);
    expect(silent.err).toContain("No speech detected");
  });

  it("fails before recording when no provider is configured or the recorder is missing", async () => {
    const noKey = await run(["--file", fixtureFile()], { env: {}, platform: "linux" });
    expect(noKey.code).toBe(1);
    expect(noKey.err).toContain("No speech-to-text provider is configured");
    expect(noKey.err).toContain("GROQ_API_KEY");
    const noRecorder = await run([], { env: { GROQ_API_KEY: "g" }, platform: "linux", detectRecorder: () => null });
    expect(noRecorder.code).toBe(1);
    expect(noRecorder.err).toContain("No audio recorder found");
    const missingFile = await run(["--file", "/nonexistent/clip.wav", "--provider", "groq"], { env: { GROQ_API_KEY: "g" }, platform: "linux" });
    expect(missingFile.code).toBe(1);
    expect(missingFile.err).toContain("Audio file not found");
  });

  it("streams interim/final events to stderr for --stream (batch provider emits one final)", async () => {
    const fetch = vi.fn(async () => jsonResponse({ text: "streamed words" })) as unknown as typeof fetch;
    const result = await run(["--file", fixtureFile(), "--provider", "groq", "--stream"], {
      env: { GROQ_API_KEY: "g" },
      fetch,
      platform: "linux",
    });
    expect(result.code).toBe(0);
    expect(result.out).toBe("streamed words\n");
    expect(result.err).toContain("✓ streamed words");
  });

  it("lists providers/models and engines with licence info", async () => {
    const models = await run(["--models"], { env: { GROQ_API_KEY: "g", PATH: "/nonexistent" }, platform: "linux" });
    expect(models.code).toBe(0);
    expect(models.out).toContain("Speech-to-text providers:");
    expect(models.out).toContain("✓ groq");
    expect(models.out).toContain("— openai");
    expect(models.out).toContain("whisper-large-v3-turbo (default)");
    const json = await run(["--models", "--json"], { env: { GROQ_API_KEY: "g", PATH: "/nonexistent" }, platform: "linux" });
    const listings = JSON.parse(json.out) as Array<{ provider: string; available: boolean; licence?: string }>;
    expect(listings.find((entry) => entry.provider === "groq")).toMatchObject({ available: true });
    expect(listings.find((entry) => entry.provider === "local-whisper")?.licence).toContain("MIT");
    const engines = await run(["engines"], { env: { PATH: "/nonexistent" }, platform: "linux" });
    expect(engines.code).toBe(0);
    expect(engines.out).toContain("Offline speech packs");
    expect(engines.out).toContain("streaming-zipformer-en-20m-mobile");
    const licence = await run(["engines", "licence", "streaming-zipformer-en-20m-mobile"], { env: {}, platform: "linux" });
    expect(licence.code).toBe(0);
    expect(licence.out).toContain("Apache-2.0");
    expect(licence.out).toContain("sha256");
    const providerLicence = await run(["engines", "licence", "local-whisper"], { env: {}, platform: "linux" });
    expect(providerLicence.out).toContain("MIT (whisper.cpp)");
    const unknown = await run(["engines", "licence", "nope"], { env: {}, platform: "linux" });
    expect(unknown.code).toBe(1);
  });

  it("lists, fails-closed on install, and removes speech packs", async () => {
    const store = createMemorySpeechPackStore();
    const packs = await run(["--packs"], { env: {}, platform: "linux", speechPackStore: store });
    expect(packs.code).toBe(0);
    expect(packs.out).toContain("streaming-zipformer-en-20m-mobile");
    expect(packs.out).toContain("[not_installed]");
    const tampered = await run(["--install-pack", "streaming-zipformer-en-20m-mobile"], {
      env: {},
      platform: "linux",
      speechPackStore: store,
      speechPackFetcher: async () => ({
        ok: true,
        status: 200,
        headers: { get: () => null },
        arrayBuffer: async () => new TextEncoder().encode("tampered").buffer as ArrayBuffer,
      }),
    });
    expect(tampered.code).toBe(1);
    expect(tampered.err).toContain("checksum_mismatch");
    expect(store.storedBytes("streaming-zipformer-en-20m-mobile")).toBeUndefined();
    const removed = await run(["--remove-pack", "streaming-zipformer-en-20m-mobile"], { env: {}, platform: "linux", speechPackStore: store });
    expect(removed.code).toBe(0);
    expect(removed.out).toContain("Removed speech pack");
  });

  it("lists audio input devices for --list and fails with install hints when no recorder exists", async () => {
    const listed = await run(["--list"], {
      env: {},
      platform: "linux",
      listAudioInputDevices: () => ({ recorder: "arecord", devices: [{ id: "hw:0,0", name: "card 0: PCH — device 0: Mic" }], raw: "" }),
    });
    expect(listed.code).toBe(0);
    expect(listed.out).toContain("Recorder: arecord");
    expect(listed.out).toContain("hw:0,0");
    const json = await run(["--list", "--json"], {
      env: {},
      platform: "linux",
      listAudioInputDevices: () => ({ recorder: "arecord", devices: [{ id: "hw:0,0", name: "Mic" }], raw: "" }),
    });
    expect(JSON.parse(json.out)).toEqual({ recorder: "arecord", devices: [{ id: "hw:0,0", name: "Mic" }] });
    const none = await run(["--list"], { env: {}, platform: "linux", listAudioInputDevices: () => ({ recorder: null, devices: [], raw: "" }) });
    expect(none.code).toBe(1);
    expect(none.err).toContain("No audio recorder found");
  });

  it("speaks the transcript back with --speak and saves audio with --out", async () => {
    const dir = mkdtempSync(join(tmpdir(), "dirgha-voice-tts-"));
    const outPath = join(dir, "reply.mp3");
    const played: string[] = [];
    const fetch = vi.fn(async (url: string | URL | Request) => {
      if (String(url).includes("audio/speech")) return new Response(new Uint8Array([0xff, 0xfb, 0x90, 0x44]), { status: 200 });
      return jsonResponse({ text: "speak me" });
    }) as unknown as typeof fetch;
    const result = await run(["--file", fixtureFile(), "--provider", "groq", "--speak", "--out", outPath, "--tts-provider", "openai-tts"], {
      env: { GROQ_API_KEY: "g", OPENAI_API_KEY: "o" },
      fetch,
      platform: "linux",
      playAudioFile: (path) => {
        played.push(path);
        return true;
      },
    });
    expect(result.code).toBe(0);
    expect(result.out).toBe("speak me\n");
    expect(existsSync(outPath)).toBe(true);
    expect(readFileSync(outPath)).toEqual(Buffer.from([0xff, 0xfb, 0x90, 0x44]));
    expect(played).toHaveLength(1);
    const saveOnly = await run(["--file", fixtureFile(), "--provider", "groq", "--out", outPath, "--tts-provider", "openai-tts"], {
      env: { GROQ_API_KEY: "g", OPENAI_API_KEY: "o" },
      fetch,
      platform: "linux",
      playAudioFile: () => {
        throw new Error("must not play when --speak is absent");
      },
    });
    expect(saveOnly.code).toBe(0);
  });

  it("reports TTS failures with a non-zero exit after printing the transcript", async () => {
    const fetch = vi.fn(async (url: string | URL | Request) => {
      if (String(url).includes("audio/speech")) return new Response("nope", { status: 500 });
      return jsonResponse({ text: "speak me" });
    }) as unknown as typeof fetch;
    const result = await run(["--file", fixtureFile(), "--provider", "groq", "--speak", "--tts-provider", "openai-tts"], {
      env: { GROQ_API_KEY: "g", OPENAI_API_KEY: "o" },
      fetch,
      platform: "linux",
      playAudioFile: () => true,
    });
    expect(result.code).toBe(1);
    expect(result.out).toBe("speak me\n");
    expect(result.err).toContain("Speech synthesis failed");
  });

  it("prints usage for --help and rejects unknown options", async () => {
    const help = await run(["--help"], { env: {} });
    expect(help.code).toBe(0);
    expect(help.out).toContain("usage:");
    expect(help.out).toContain("--provider");
    const bad = await run(["--nope"], { env: {} });
    expect(bad.code).toBe(1);
    expect(bad.err).toContain("Unknown option --nope");
    const badSeconds = await run(["--seconds", "0"], { env: {} });
    expect(badSeconds.code).toBe(1);
    expect(badSeconds.err).toContain("Invalid --seconds");
  });
});
