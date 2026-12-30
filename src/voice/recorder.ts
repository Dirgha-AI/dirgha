/**
 * Microphone recording and audio input device listing.
 *
 * Keeps the CLI's existing recorders (arecord on Linux, sox on macOS, ffmpeg
 * anywhere) and adds:
 * - `--list`: audio input devices (arecord -l on Linux, ffmpeg avfoundation /
 *   dshow elsewhere) — previously documented in help but not implemented;
 * - `--device`: pass a specific input device to the recorder;
 * - `--auto-stop`: stream raw PCM16 and stop after ~3 s of silence using the
 *   endpointing ported from Sancho's voice transport, wrapping the captured
 *   PCM in a WAV container.
 */

import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { VoiceError } from "./errors.js";
import { wrapPcm16Wav } from "./audio-format.js";
import { createEndpointDetector, MAX_TAKE_MS, NO_SPEECH_TIMEOUT_MS, SILENCE_ENDPOINT_MS, SPEECH_RMS_THRESHOLD, rmsLevel } from "./endpointing.js";
import { findExecutable } from "./providers/local.js";

export type RecorderName = "arecord" | "sox" | "ffmpeg";

export const MAX_AUDIO_FILE_BYTES = 25_000_000;

export interface SpawnResult {
  readonly status: number | null;
  readonly error?: string;
}

export type SyncRunner = (
  command: string,
  args: readonly string[],
  options: { readonly timeoutMs: number; readonly stdio: "inherit" | "ignore" },
) => SpawnResult;

const defaultSyncRunner: SyncRunner = (command, args, options) => {
  const result = spawnSync(command, [...args], { stdio: options.stdio, timeout: options.timeoutMs });
  return { status: result.status, ...(result.error ? { error: result.error.message } : {}) };
};

export function detectRecorder(env: Readonly<Record<string, string | undefined>> = process.env): RecorderName | null {
  for (const cmd of ["arecord", "sox", "ffmpeg"] as const) {
    if (findExecutable(cmd, env) !== null) return cmd;
  }
  return null;
}

export interface RecordOptions {
  readonly device?: string;
  readonly runner?: SyncRunner;
  readonly platform?: NodeJS.Platform;
}

/** ffmpeg capture input for the host platform: ALSA on Linux, AVFoundation on macOS, dshow on Windows. */
function ffmpegInputArgs(platform: NodeJS.Platform, device?: string): string[] {
  if (platform === "win32") return ["-f", "dshow", "-i", `audio=${device ?? "default"}`];
  if (platform === "darwin") return ["-f", "avfoundation", "-i", `:${device ?? "0"}`];
  return ["-f", "alsa", "-i", device ?? "default"];
}

/** Records a fixed number of seconds to a 16 kHz mono 16-bit WAV file. */
export function recordAudio(recorder: RecorderName, outPath: string, durationSec: number, options: RecordOptions = {}): boolean {
  const runner = options.runner ?? defaultSyncRunner;
  const platform = options.platform ?? process.platform;
  const timeoutMs = (durationSec + 5) * 1000;
  try {
    if (recorder === "arecord") {
      const args = ["-d", String(durationSec), "-f", "S16_LE", "-r", "16000", "-c", "1"];
      if (options.device) args.push("-D", options.device);
      args.push(outPath);
      return runner("arecord", args, { timeoutMs, stdio: "inherit" }).status === 0;
    }
    if (recorder === "sox") {
      const args = options.device ? ["-t", "alsa", options.device] : ["-d"];
      args.push("-r", "16000", "-c", "1", "-e", "signed-integer", "-b", "16", outPath, "trim", "0", String(durationSec));
      return runner("sox", args, { timeoutMs, stdio: "inherit" }).status === 0;
    }
    if (recorder === "ffmpeg") {
      const args = [...ffmpegInputArgs(platform, options.device), "-ar", "16000", "-ac", "1", "-y", outPath];
      return runner("ffmpeg", args, { timeoutMs, stdio: "inherit" }).status === 0;
    }
    return false;
  } catch {
    return false;
  }
}

export interface RecorderChild {
  readonly stdout: { on(event: "data", listener: (chunk: Uint8Array) => void): unknown } | null;
  on(event: "error", listener: (error: Error) => void): unknown;
  on(event: "close", listener: (code: number | null) => void): unknown;
  kill(signal?: string): void;
}

export type SpawnFactory = (command: string, args: readonly string[]) => RecorderChild;

const defaultSpawn: SpawnFactory = (command, args) => {
  const child = spawn(command, [...args], { stdio: ["ignore", "pipe", "ignore"] });
  return child as unknown as RecorderChild;
};

export interface AutoStopOptions {
  readonly device?: string;
  readonly maxDurationMs?: number;
  readonly silenceMs?: number;
  readonly speechThreshold?: number;
  readonly noSpeechTimeoutMs?: number;
  readonly spawnFactory?: SpawnFactory;
  readonly now?: () => number;
  readonly platform?: NodeJS.Platform;
}

export interface AutoStopResult {
  readonly wav: Uint8Array;
  readonly reason: "stopped" | "no_speech" | "max_duration" | "error";
  readonly heardSpeech: boolean;
  readonly durationMs: number;
}

function rawCaptureArgs(recorder: RecorderName, device: string | undefined, platform: NodeJS.Platform): readonly string[] {
  if (recorder === "arecord") {
    return ["-f", "S16_LE", "-r", "16000", "-c", "1", "-t", "raw", ...(device ? ["-D", device] : []), "-"];
  }
  if (recorder === "sox") {
    return [...(device ? ["-t", "alsa", device] : ["-d"]), "-r", "16000", "-c", "1", "-e", "signed-integer", "-b", "16", "-t", "raw", "-"];
  }
  return ["-hide_banner", "-loglevel", "error", ...ffmpegInputArgs(platform, device), "-f", "s16le", "-ar", "16000", "-ac", "1", "-"];
}

/**
 * Records raw PCM16 until the endpoint detector decides the take is over
 * (silence after speech, no speech, or the hard cap), then wraps the captured
 * bytes in a WAV container.
 */
export function recordUntilSilence(recorder: RecorderName, options: AutoStopOptions = {}): Promise<AutoStopResult> {
  const spawnFactory = options.spawnFactory ?? defaultSpawn;
  const now = options.now ?? (() => Date.now());
  const maxDurationMs = options.maxDurationMs ?? MAX_TAKE_MS;
  const detector = createEndpointDetector({
    ...(options.silenceMs === undefined ? {} : { silenceMs: options.silenceMs }),
    ...(options.speechThreshold === undefined ? {} : { speechThreshold: options.speechThreshold }),
    ...(options.noSpeechTimeoutMs === undefined ? {} : { noSpeechTimeoutMs: options.noSpeechTimeoutMs }),
    maxDurationMs,
  });
  return new Promise<AutoStopResult>((resolve) => {
    const chunks: Uint8Array[] = [];
    const startedAt = now();
    let settled = false;
    let reason: AutoStopResult["reason"] = "max_duration";
    let child: RecorderChild;
    const finish = (finalReason: AutoStopResult["reason"]): void => {
      if (settled) return;
      settled = true;
      reason = finalReason;
      clearTimeout(capTimer);
      const total = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
      const pcm = new Uint8Array(total);
      let offset = 0;
      for (const chunk of chunks) {
        pcm.set(chunk, offset);
        offset += chunk.byteLength;
      }
      resolve({
        wav: wrapPcm16Wav(pcm, 16000),
        reason,
        heardSpeech: detector.heardSpeech(),
        durationMs: Math.max(0, now() - startedAt),
      });
    };
    const stopChild = (): void => {
      try {
        child.kill("SIGTERM");
      } catch {
        // The child may already have exited.
      }
    };
    const capTimer = setTimeout(() => {
      reason = "max_duration";
      stopChild();
      finish("max_duration");
    }, maxDurationMs + 250);
    try {
      child = spawnFactory(recorder, rawCaptureArgs(recorder, options.device, options.platform ?? process.platform));
    } catch {
      finish("error");
      return;
    }
    child.on("error", () => finish("error"));
    child.on("close", () => finish(reason));
    child.stdout?.on("data", (chunk: Uint8Array) => {
      if (settled) return;
      chunks.push(new Uint8Array(chunk));
      const decision = detector.pushLevel(rmsLevel(chunk), now());
      if (decision === "stop") {
        reason = "stopped";
        stopChild();
        finish("stopped");
      } else if (decision === "no_speech") {
        reason = "no_speech";
        stopChild();
        finish("no_speech");
      }
    });
  });
}

export interface AudioInputDevice {
  readonly id: string;
  readonly name: string;
}

export interface DeviceListResult {
  readonly recorder: RecorderName | null;
  readonly devices: readonly AudioInputDevice[];
  readonly raw: string;
}

export type TextRunner = (
  command: string,
  args: readonly string[],
) => { readonly status: number | null; readonly stdout: string; readonly stderr: string; readonly error?: string };

const defaultTextRunner: TextRunner = (command, args) => {
  const result = spawnSync(command, [...args], { encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "pipe"] });
  return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "", ...(result.error ? { error: result.error.message } : {}) };
};

/** Parses `arecord -l` output into capture devices. */
export function parseArecordDevices(output: string): AudioInputDevice[] {
  const devices: AudioInputDevice[] = [];
  for (const line of output.split("\n")) {
    const match = /^card (\d+):\s+(\S+)\s+\[([^\]]*)\],\s+device (\d+):\s+([^\[]*)\[([^\]]*)\]/.exec(line.trim());
    if (!match) continue;
    const [, card, , cardName, device, deviceName] = match;
    devices.push({
      id: `hw:${card},${device}`,
      name: `card ${card}: ${cardName} — device ${device}: ${deviceName?.trim() ?? ""}`.trim(),
    });
  }
  return devices;
}

/** Parses ffmpeg `-list_devices true` output for avfoundation (macOS) or dshow (Windows). */
export function parseFfmpegDevices(output: string, platform: NodeJS.Platform): AudioInputDevice[] {
  const devices: AudioInputDevice[] = [];
  const lines = output.split("\n");
  if (platform === "darwin") {
    let inAudio = false;
    for (const line of lines) {
      if (/AVFoundation audio devices:/i.test(line)) {
        inAudio = true;
        continue;
      }
      if (inAudio) {
        const match = /\[(\d+)\]\s+(.+)$/.exec(line);
        if (match) devices.push({ id: match[1] ?? "0", name: (match[2] ?? "").trim() });
      }
    }
    return devices;
  }
  for (const line of lines) {
    const match = /"([^"]+)"\s+\(audio\)/.exec(line);
    if (match) devices.push({ id: match[1] ?? "", name: match[1] ?? "" });
  }
  return devices;
}

export function listAudioInputDevices(options: {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly platform?: NodeJS.Platform;
  readonly run?: TextRunner;
} = {}): DeviceListResult {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const run = options.run ?? defaultTextRunner;
  const recorder = detectRecorder(env);
  if (platform === "linux") {
    if (findExecutable("arecord", env) !== null) {
      const result = run("arecord", ["-l"]);
      const raw = `${result.stdout}${result.stderr}`;
      return { recorder, devices: parseArecordDevices(raw), raw };
    }
    return { recorder, devices: [], raw: "" };
  }
  if (findExecutable("ffmpeg", env) !== null) {
    const args = platform === "darwin"
      ? ["-hide_banner", "-f", "avfoundation", "-list_devices", "true", "-i", ""]
      : ["-hide_banner", "-f", "dshow", "-list_devices", "true", "-i", ""];
    const result = run("ffmpeg", args);
    const raw = `${result.stdout}${result.stderr}`;
    return { recorder, devices: parseFfmpegDevices(raw, platform), raw };
  }
  return { recorder, devices: [], raw: "" };
}

/** Reads an audio file for `--file`, enforcing the same 25 MB cap as the studio STT tool. */
export function readAudioFile(path: string): Uint8Array {
  if (!existsSync(path)) {
    throw new VoiceError("audio_file_not_found", `Audio file not found: ${path}`);
  }
  let size: number;
  try {
    const stats = statSync(path);
    if (!stats.isFile()) throw new VoiceError("audio_file_not_found", `Not a file: ${path}`);
    size = stats.size;
  } catch (error) {
    if (error instanceof VoiceError) throw error;
    throw new VoiceError("audio_file_not_found", `Cannot read audio file: ${path}`);
  }
  if (size === 0) throw new VoiceError("invalid_audio", `Audio file is empty: ${path}`);
  if (size > MAX_AUDIO_FILE_BYTES) {
    throw new VoiceError("audio_file_too_large", `Audio file is too large (${size} bytes; max ${MAX_AUDIO_FILE_BYTES}).`);
  }
  return new Uint8Array(readFileSync(path));
}

export { MAX_TAKE_MS, NO_SPEECH_TIMEOUT_MS, SILENCE_ENDPOINT_MS, SPEECH_RMS_THRESHOLD };
