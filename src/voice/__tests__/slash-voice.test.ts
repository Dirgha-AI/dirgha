import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  pendingVoiceDictation,
  resetVoiceSlashStateForTests,
  runVoiceSlash,
  type VoiceSlashDeps,
} from "../../cli/slash/voice.js";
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
  const dir = mkdtempSync(join(tmpdir(), "dirgha-slash-fixture-"));
  const path = join(dir, "clip.wav");
  writeFileSync(path, WAV);
  return path;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function makeCtx(): { ctx: { submitPrompt: (prompt: string) => void }; submitted: string[] } {
  const submitted: string[] = [];
  return { ctx: { submitPrompt: (prompt: string) => submitted.push(prompt) }, submitted };
}

beforeEach(() => {
  resetVoiceSlashStateForTests();
});

describe("/voice slash command", () => {
  it("transcribes a file, returns the text and queues it as the next prompt", async () => {
    const fetch = vi.fn(async () => jsonResponse({ text: "  fix the tests  " })) as unknown as typeof fetch;
    const { ctx, submitted } = makeCtx();
    const deps: VoiceSlashDeps = { env: { GROQ_API_KEY: "g" }, fetch, platform: "linux" };
    const output = await runVoiceSlash(["--file", fixtureFile(), "--provider", "groq"], ctx, deps);
    expect(output).toBe("fix the tests");
    expect(submitted).toEqual(["fix the tests"]);
  });

  it("appends trailing words to the submitted prompt", async () => {
    const fetch = vi.fn(async () => jsonResponse({ text: "fix the bug" })) as unknown as typeof fetch;
    const { ctx, submitted } = makeCtx();
    const output = await runVoiceSlash(["--file", fixtureFile(), "--provider", "groq", "in", "calc.py"], ctx, {
      env: { GROQ_API_KEY: "g" },
      fetch,
      platform: "linux",
    });
    expect(output).toBe("fix the bug\n\nin calc.py");
    expect(submitted).toEqual(["fix the bug\n\nin calc.py"]);
  });

  it("returns a repair message and never submits low-confidence transcripts", async () => {
    const fetch = vi.fn(async () =>
      jsonResponse({ text: "mumbled", segments: [{ text: "mumbled", start: 0, end: 1, avg_logprob: -2.3 }] }),
    ) as unknown as typeof fetch;
    const { ctx, submitted } = makeCtx();
    const output = await runVoiceSlash(["--file", fixtureFile(), "--provider", "groq"], ctx, {
      env: { GROQ_API_KEY: "g" },
      fetch,
      platform: "linux",
    });
    expect(output).toContain("low confidence");
    expect(output).toContain("mumbled");
    expect(submitted).toEqual([]);
  });

  it("holds a transcript for confirmation with --review and confirms with /voice confirm", async () => {
    const fetch = vi.fn(async () => jsonResponse({ text: "deploy the fix" })) as unknown as typeof fetch;
    const { ctx, submitted } = makeCtx();
    const deps: VoiceSlashDeps = { env: { GROQ_API_KEY: "g" }, fetch, platform: "linux" };
    const review = await runVoiceSlash(["--file", fixtureFile(), "--provider", "groq", "--review"], ctx, deps);
    expect(review).toContain('Heard: "deploy the fix"');
    expect(review).toContain("/voice confirm");
    expect(submitted).toEqual([]);
    expect(pendingVoiceDictation()?.status).toBe("pending_confirm");
    const confirmed = await runVoiceSlash(["confirm"], ctx, deps);
    expect(confirmed).toBe("deploy the fix");
    expect(submitted).toEqual(["deploy the fix"]);
    expect(pendingVoiceDictation()).toBeNull();
    expect(await runVoiceSlash(["confirm"], ctx, deps)).toBe("Nothing to confirm.");
  });

  it("resolves a held dictation from a spoken confirm/reject intent", async () => {
    const { ctx, submitted } = makeCtx();
    const reviewFetch = vi.fn(async () => jsonResponse({ text: "run the suite" })) as unknown as typeof fetch;
    const deps: VoiceSlashDeps = { env: { GROQ_API_KEY: "g" }, fetch: reviewFetch, platform: "linux" };
    await runVoiceSlash(["--file", fixtureFile(), "--provider", "groq", "--review"], ctx, deps);
    const confirmFetch = vi.fn(async () => jsonResponse({ text: "Confirm" })) as unknown as typeof fetch;
    const confirmed = await runVoiceSlash(["--file", fixtureFile(), "--provider", "groq"], ctx, { ...deps, fetch: confirmFetch });
    expect(confirmed).toBe("run the suite");
    expect(submitted).toEqual(["run the suite"]);

    resetVoiceSlashStateForTests();
    const second = makeCtx();
    await runVoiceSlash(["--file", fixtureFile(), "--provider", "groq", "--review"], second.ctx, deps);
    const rejectFetch = vi.fn(async () => jsonResponse({ text: "cancel" })) as unknown as typeof fetch;
    expect(await runVoiceSlash(["--file", fixtureFile(), "--provider", "groq"], second.ctx, { ...deps, fetch: rejectFetch })).toBe("Discarded.");
    expect(second.submitted).toEqual([]);
  });

  it("rejects a held dictation with /voice reject", async () => {
    const fetch = vi.fn(async () => jsonResponse({ text: "never mind" })) as unknown as typeof fetch;
    const { ctx, submitted } = makeCtx();
    const deps: VoiceSlashDeps = { env: { GROQ_API_KEY: "g" }, fetch, platform: "linux" };
    await runVoiceSlash(["--file", fixtureFile(), "--provider", "groq", "--review"], ctx, deps);
    expect(await runVoiceSlash(["reject"], ctx, deps)).toBe("Discarded.");
    expect(submitted).toEqual([]);
    expect(pendingVoiceDictation()).toBeNull();
  });

  it("records for /voice 5 using the detected recorder", async () => {
    const dir = mkdtempSync(join(tmpdir(), "dirgha-slash-rec-"));
    const durations: number[] = [];
    const fetch = vi.fn(async () => jsonResponse({ text: "five seconds" })) as unknown as typeof fetch;
    const { ctx, submitted } = makeCtx();
    const output = await runVoiceSlash(["5"], ctx, {
      env: { GROQ_API_KEY: "g" },
      fetch,
      platform: "linux",
      tempDir: dir,
      detectRecorder: () => "arecord",
      recordAudio: (_recorder, outPath, duration) => {
        durations.push(duration);
        writeFileSync(outPath, WAV);
        return true;
      },
    });
    expect(output).toBe("five seconds");
    expect(durations).toEqual([5]);
    expect(submitted).toEqual(["five seconds"]);
  });

  it("reports missing recorder, missing provider and missing files as messages", async () => {
    const { ctx } = makeCtx();
    expect(await runVoiceSlash([], ctx, { env: { GROQ_API_KEY: "g" }, platform: "linux", detectRecorder: () => null })).toContain("No audio recorder");
    expect(await runVoiceSlash(["--file", fixtureFile()], ctx, { env: {}, platform: "linux" })).toContain("No speech-to-text provider");
    expect(await runVoiceSlash(["--file", "/nonexistent/x.wav", "--provider", "groq"], ctx, { env: { GROQ_API_KEY: "g" }, platform: "linux" })).toContain("Audio file not found");
  });

  it("lists models, engines, packs and devices as strings", async () => {
    const { ctx } = makeCtx();
    const models = await runVoiceSlash(["--models"], ctx, { env: { GROQ_API_KEY: "g", PATH: "/nonexistent" }, platform: "linux" });
    expect(models).toContain("Speech-to-text providers:");
    expect(models).toContain("✓ groq");
    const engines = await runVoiceSlash(["engines"], ctx, { env: { PATH: "/nonexistent" }, platform: "linux" });
    expect(engines).toContain("Offline speech packs");
    const licence = await runVoiceSlash(["engines", "licence", "groq"], ctx, { env: {}, platform: "linux" });
    expect(licence).toContain("Groq terms");
    const packs = await runVoiceSlash(["--packs"], ctx, { env: {}, platform: "linux" });
    expect(packs).toContain("streaming-zipformer-en-20m-mobile");
    const devices = await runVoiceSlash(["--list"], ctx, {
      env: {},
      platform: "linux",
      listAudioInputDevices: () => ({ recorder: "arecord", devices: [{ id: "hw:0,0", name: "Mic" }], raw: "" }),
    });
    expect(devices).toContain("hw:0,0");
    const help = await runVoiceSlash(["--help"], ctx, { env: {} });
    expect(help).toContain("usage:");
  });

  it("installs and removes speech packs through /voice without --packs", async () => {
    const { ctx } = makeCtx();
    const store = createMemorySpeechPackStore();
    const tampered = await runVoiceSlash(["--install-pack", "streaming-zipformer-en-20m-mobile"], ctx, {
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
    expect(tampered).toContain("checksum_mismatch");
    expect(store.storedBytes("streaming-zipformer-en-20m-mobile")).toBeUndefined();
    const removed = await runVoiceSlash(["--remove-pack", "streaming-zipformer-en-20m-mobile"], ctx, {
      env: {},
      platform: "linux",
      speechPackStore: store,
    });
    expect(removed).toContain("Removed speech pack");
    const unknown = await runVoiceSlash(["--install-pack", "nope"], ctx, { env: {}, platform: "linux", speechPackStore: store });
    expect(unknown).toContain("Unknown speech pack");
  });

  it("speaks back with --speak and saves with --out", async () => {
    const dir = mkdtempSync(join(tmpdir(), "dirgha-slash-tts-"));
    const outPath = join(dir, "reply.mp3");
    const played: string[] = [];
    const fetch = vi.fn(async (url: string | URL | Request) => {
      if (String(url).includes("audio/speech")) return new Response(new Uint8Array([0xff, 0xfb, 0x90, 0x44]), { status: 200 });
      return jsonResponse({ text: "say this" });
    }) as unknown as typeof fetch;
    const { ctx, submitted } = makeCtx();
    const output = await runVoiceSlash(["--file", fixtureFile(), "--provider", "groq", "--speak", "--out", outPath, "--tts-provider", "openai-tts"], ctx, {
      env: { GROQ_API_KEY: "g", OPENAI_API_KEY: "o" },
      fetch,
      platform: "linux",
      playAudioFile: (path) => {
        played.push(path);
        return true;
      },
    });
    expect(output).toBe("say this");
    expect(submitted).toEqual(["say this"]);
    expect(existsSync(outPath)).toBe(true);
    expect(readFileSync(outPath)).toEqual(Buffer.from([0xff, 0xfb, 0x90, 0x44]));
    expect(played).toHaveLength(1);
  });

  it("appends a warning when requested playback fails but still submits the transcript", async () => {
    const fetch = vi.fn(async (url: string | URL | Request) => {
      if (String(url).includes("audio/speech")) return new Response("nope", { status: 500 });
      return jsonResponse({ text: "still useful" });
    }) as unknown as typeof fetch;
    const { ctx, submitted } = makeCtx();
    const output = await runVoiceSlash(["--file", fixtureFile(), "--provider", "groq", "--speak", "--tts-provider", "openai-tts"], ctx, {
      env: { GROQ_API_KEY: "g", OPENAI_API_KEY: "o" },
      fetch,
      platform: "linux",
      playAudioFile: () => true,
    });
    expect(output).toContain("still useful");
    expect(output).toContain("Speech playback failed");
    expect(submitted).toEqual(["still useful"]);
  });
});
