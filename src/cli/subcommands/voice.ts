/**
 * dirgha voice — Record speech from microphone and transcribe it.
 *
 * Usage:
 *   dirgha voice              Record → transcribe → print text
 *   dirgha voice "prompt"     Record → transcribe → send as ask prompt
 *   dirgha voice --list       List audio input devices
 *
 * Requires: arecord (Linux), sox (macOS), or ffmpeg (any).
 * Transcription uses Groq Whisper (free) or OpenAI Whisper.
 */

import { spawnSync } from "node:child_process";
import { readFileSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import type { Subcommand, SubcommandCtx } from "./index.js";
import { parseFlags } from "../flags.js";
import type { AppServerClient } from "../app-server-client.js";

function detectRecorder(): string | null {
  for (const cmd of ["arecord", "sox", "ffmpeg"]) {
    // argv array, no shell: `cmd` comes from the fixed list above and is never
    // interpolated into a command line.
    const r = spawnSync("which", [cmd], { stdio: "ignore" });
    if (r.status === 0) return cmd;
  }
  return null;
}

function recordAudio(recorder: string, outPath: string, durationSec: number): boolean {
  try {
    if (recorder === "arecord") {
      // Linux: record 16-bit 16kHz mono WAV
      const r = spawnSync("arecord", [
        "-d", String(durationSec),
        "-f", "S16_LE",
        "-r", "16000",
        "-c", "1",
        outPath,
      ], { stdio: "inherit", timeout: (durationSec + 5) * 1000 });
      return r.status === 0;
    }
    if (recorder === "sox") {
      const r = spawnSync("sox", [
        "-d",
        "-r", "16000",
        "-c", "1",
        "-e", "signed-integer",
        "-b", "16",
        outPath,
        "trim", "0", String(durationSec),
      ], { stdio: "inherit", timeout: (durationSec + 5) * 1000 });
      return r.status === 0;
    }
    if (recorder === "ffmpeg") {
      const r = spawnSync("ffmpeg", [
        "-f", "alsa", "-i", "default",
        "-ar", "16000",
        "-ac", "1",
        "-y", outPath,
      ], { stdio: "inherit", timeout: (durationSec + 5) * 1000 });
      return r.status === 0;
    }
    return false;
  } catch {
    return false;
  }
}

async function transcribe(path: string): Promise<string> {
  // Try Groq first (free), fall back to OpenAI
  const groqKey = process.env.GROQ_API_KEY;
  if (groqKey && groqKey.length > 10) {
    const buf = readFileSync(path);
    const blob = new Blob([buf as any], { type: "audio/wav" });
    const fd = new FormData();
    fd.append("file", blob, "voice.wav");
    fd.append("model", "whisper-large-v3-turbo");
    fd.append("response_format", "json");
    try {
      const res = await fetch("https://api.groq.com/openai/v1/audio/transcriptions", {
        method: "POST",
        headers: { Authorization: `Bearer ${groqKey}` },
        body: fd,
        signal: AbortSignal.timeout(30_000),
      });
      if (res.ok) {
        const data = (await res.json()) as { text?: string };
        return data.text?.trim() || "";
      }
    } catch {}
  }

  // Fallback to OpenAI Whisper
  const openaiKey = process.env.OPENAI_API_KEY;
  if (openaiKey && openaiKey.length > 10) {
    const buf = readFileSync(path);
    const blob = new Blob([buf as any], { type: "audio/wav" });
    const fd = new FormData();
    fd.append("file", blob, "voice.wav");
    fd.append("model", "whisper-1");
    fd.append("response_format", "json");
    try {
      const res = await fetch("https://api.openai.com/v1/audio/transcriptions", {
        method: "POST",
        headers: { Authorization: `Bearer ${openaiKey}` },
        body: fd,
        signal: AbortSignal.timeout(30_000),
      });
      if (res.ok) {
        const data = (await res.json()) as { text?: string };
        return data.text?.trim() || "";
      }
    } catch {}
  }

  return "";
}

export interface VoiceDeps {
  /** Injectable app-server client; tests pass a fake, the CLI spawns the Python server. */
  createClient?: () => AppServerClient;
}

function savvyVoiceRequested(flags: Record<string, string | boolean>): boolean {
  return (
    flags.mode !== undefined ||
    flags.provider !== undefined ||
    flags.language !== undefined ||
    flags.local === true ||
    flags.json === true
  );
}

/** Savvy path: start a voice session on the app-server, stop it, print the result. */
async function runSavvyVoice(
  flags: Record<string, string | boolean>,
  deps: VoiceDeps,
): Promise<number> {
  // The app-server child inherits this; the savvy runtime reads it.
  if (flags.local === true) process.env["SAVVY_VOICE_LOCAL"] = "1";
  const mode = typeof flags.mode === "string" ? flags.mode : "hold";
  if (mode !== "hold" && mode !== "toggle") {
    process.stderr.write("dirgha voice: --mode must be hold or toggle\n");
    return 2;
  }
  const provider = typeof flags.provider === "string" ? flags.provider : "local";
  const json = flags.json === true;
  const factory =
    deps.createClient ??
    (await import("../app-server-client.js")).createStdioAppServerClient;
  const client = factory();
  let unsubscribe: (() => void) | undefined;
  try {
    unsubscribe = client.onNotification((method, params) => {
      if (method === "savvy.voice.partial" && !json) {
        process.stderr.write(`\r${String(params["text"] ?? "")}`);
      }
    });
    const started = await client.request("savvy/voice/start", {
      mode,
      ...(typeof flags.provider === "string" ? { provider: flags.provider } : {}),
      ...(typeof flags.language === "string" ? { language: flags.language } : {}),
    });
    const stopped = await client.request("savvy/voice/stop", {
      sessionId: String(started["sessionId"]),
    });
    const text = String(stopped["text"] ?? "");
    const refusedReason = stopped["refusedReason"];
    if (json) {
      process.stdout.write(
        `${JSON.stringify({
          ok: true,
          provider,
          transport: String(started["transport"]),
          text,
          ...(refusedReason ? { refusedReason: String(refusedReason) } : {}),
          evidence: {},
        })}\n`,
      );
    } else {
      process.stdout.write(`${text}\n`);
    }
    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (json) {
      process.stdout.write(
        `${JSON.stringify({
          ok: false,
          provider,
          transport: "unavailable",
          reason: message,
          evidence: {},
        })}\n`,
      );
    } else {
      process.stderr.write(`dirgha voice: ${message}\n`);
    }
    return 1;
  } finally {
    unsubscribe?.();
    client.close();
  }
}

export async function runVoice(
  argv: string[],
  ctx: SubcommandCtx,
  deps: VoiceDeps = {},
): Promise<number> {
  const { flags } = parseFlags(argv);
  if (savvyVoiceRequested(flags)) return runSavvyVoice(flags, deps);
  return runLegacyVoice(argv, ctx);
}

async function runLegacyVoice(argv: string[], _ctx: SubcommandCtx): Promise<number> {
    if (argv.includes("--help") || argv.includes("-h") || argv[0] === "help") {
      process.stdout.write(
        "usage:\n" +
        "  dirgha voice              Record → transcribe → print text\n" +
        "  dirgha voice \"prompt\"     Record → transcribe → send as ask prompt\n" +
        "  dirgha voice --list       List audio input devices\n" +
        "  dirgha voice --mode <hold|toggle> [--provider=] [--language=] [--local] [--json]\n" +
        "                            Run a Savvy voice session through the app-server\n",
      );
      return 0;
    }
    const recorder = detectRecorder();
    if (!recorder) {
      process.stderr.write(
        "❌ No audio recorder found.\n" +
        "Install one:\n" +
        "  Linux:  apt install alsa-utils   (arecord)\n" +
        "  macOS:  brew install sox\n" +
        "  Any:    apt install ffmpeg\n"
      );
      return 1;
    }

    // Check for API keys
    if (!process.env.GROQ_API_KEY && !process.env.OPENAI_API_KEY) {
      process.stderr.write(
        "❌ No STT API key found.\n" +
        "Set one:\n" +
        "  export GROQ_API_KEY=...    (free, recommended)\n" +
        "  export OPENAI_API_KEY=...  (paid)\n"
      );
      return 1;
    }

    const duration = 10; // seconds
    const outPath = join(tmpdir(), `dirgha-voice-${randomUUID().slice(0, 8)}.wav`);

    process.stderr.write(`🎤 Recording for ${duration} seconds... (speak now)\n`);

    const ok = recordAudio(recorder, outPath, duration);
    if (!ok) {
      process.stderr.write("❌ Recording failed.\n");
      return 1;
    }

    process.stderr.write("⏳ Transcribing...\n");
    const text = await transcribe(outPath);
    try { unlinkSync(outPath); } catch {}

    if (!text) {
      process.stderr.write("❌ Transcription returned empty. Try speaking louder or check your mic.\n");
      return 1;
    }

    // Print the transcribed text
    process.stdout.write(`${text}\n`);

    // If additional args provided, pipe transcribed text into ask
    const extra = argv.filter(a => !a.startsWith("--")).join(" ");
    if (extra) {
      const fullPrompt = `${text}\n\n${extra}`;
      process.stderr.write(`\n📤 Sending to agent...\n`);
      const { askSubcommand } = await import("./ask.js");
      return askSubcommand.run([fullPrompt], _ctx);
    }

    return 0;
}

export const voiceSubcommand: Subcommand = {
  name: "voice",
  description: "Record speech from microphone and transcribe it (or run a Savvy voice session)",
  async run(argv: string[], ctx: SubcommandCtx): Promise<number> {
    return runVoice(argv, ctx);
  },
};
