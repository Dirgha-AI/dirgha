/**
 * CLI text-to-speech playback: synthesize through a TtsProvider, optionally
 * save to a file (`--out`) and play through the system audio player.
 *
 * The read-back controller (voice-ux.ts) speaks through the `TtsAdapter`
 * built here, so barge-in, status and sanitized telemetry behave the same as
 * Sancho's web read-back path. Playback uses whatever player the machine has
 * (afplay, ffplay, mpv, paplay, aplay, sox play); when none exists the audio
 * is still saved with `--out` and the adapter reports `unavailable`.
 */

import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TTS_TIMEOUT_MS, VoiceError, withTimeout } from "./errors.js";
import { findExecutable } from "./providers/local.js";
import type { TtsAdapter, TtsAvailability, TtsOutcome, TtsSpeakOptions } from "./tts-adapter.js";
import type { TtsProvider, TtsSynthesis } from "./types.js";

/** Rough spoken duration used for progress and safety timers (Sancho's estimate). */
export function estimateSpeechDurationMs(text: string): number {
  const words = text.trim().split(/\s+/).filter(Boolean).length;
  return Math.min(4200, Math.max(1100, words * 280));
}

export interface AudioPlayer {
  readonly binary: string;
  readonly args: (path: string) => readonly string[];
}

export function detectAudioPlayer(
  env: Readonly<Record<string, string | undefined>> = process.env,
  platform: NodeJS.Platform = process.platform,
): AudioPlayer | null {
  const candidates: Array<{ name: string; args: (path: string) => readonly string[] }> =
    platform === "darwin"
      ? [{ name: "afplay", args: (path) => [path] }]
      : platform === "win32"
        ? [{ name: "ffplay", args: (path) => ["-nodisp", "-autoexit", "-loglevel", "error", path] }]
        : [
            { name: "ffplay", args: (path) => ["-nodisp", "-autoexit", "-loglevel", "error", path] },
            { name: "mpv", args: (path) => ["--no-video", "--really-quiet", path] },
            { name: "paplay", args: (path) => [path] },
            { name: "aplay", args: (path) => ["-q", path] },
            { name: "play", args: (path) => ["-q", path] },
          ];
  for (const candidate of candidates) {
    const binary = findExecutable(candidate.name, env);
    if (binary !== null) return { binary, args: candidate.args };
  }
  return null;
}

export interface PlayOptions {
  readonly player?: AudioPlayer | null;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly platform?: NodeJS.Platform;
  readonly run?: (binary: string, args: readonly string[]) => { readonly status: number | null };
}

/** Plays an audio file through the system player. Returns false when no player exists or it fails. */
export function playAudioFile(path: string, options: PlayOptions = {}): boolean {
  const player = options.player === undefined ? detectAudioPlayer(options.env, options.platform) : options.player;
  if (player === null) return false;
  const run = options.run ?? ((binary: string, args: readonly string[]) => spawnSync(binary, [...args], { stdio: "ignore", timeout: 120_000 }));
  try {
    return run(player.binary, player.args(path)).status === 0;
  } catch {
    return false;
  }
}

function extensionForMime(mime: string): string {
  if (mime === "audio/wav" || mime === "audio/x-wav") return "wav";
  if (mime === "audio/mpeg") return "mp3";
  if (mime === "audio/ogg") return "ogg";
  return "bin";
}

export interface SynthesizeOptions {
  readonly text: string;
  readonly languageTag: string;
  readonly voice?: string;
  readonly timeoutMs?: number;
}

/** One synthesis through a provider under a deadline. */
export async function synthesizeSpeech(provider: TtsProvider, options: SynthesizeOptions): Promise<TtsSynthesis> {
  const timeoutMs = options.timeoutMs ?? TTS_TIMEOUT_MS;
  return withTimeout(
    (signal) =>
      provider.speak({
        text: options.text,
        languageTag: options.languageTag,
        signal,
        ...(options.voice === undefined ? {} : { voice: options.voice }),
      }),
    timeoutMs,
  );
}

export interface CliTtsAdapterOptions {
  readonly provider: TtsProvider;
  readonly languageTag: string;
  readonly voice?: string;
  /** Save the synthesized audio to this path. */
  readonly outPath?: string;
  /** Play through the system player (default true). */
  readonly play?: boolean;
  readonly player?: AudioPlayer | null;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly platform?: NodeJS.Platform;
  readonly run?: (binary: string, args: readonly string[]) => { readonly status: number | null };
  /** Override playback entirely (tests inject a recorder instead of a speaker). */
  readonly playFile?: (path: string) => boolean;
  readonly timeoutMs?: number;
}

/** TtsAdapter over a provider + optional file save + system playback. */
export function createCliTtsAdapter(options: CliTtsAdapterOptions): TtsAdapter {
  const provider = options.provider;
  const shouldPlay = options.play ?? true;
  let activeAbort: AbortController | null = null;
  return {
    name: provider.id,
    offlineCapable: provider.id === "local-tts" || provider.id === "sancho-speech-tts",
    availability(): TtsAvailability {
      if (shouldPlay && options.outPath === undefined) {
        const player = options.player === undefined ? detectAudioPlayer(options.env, options.platform) : options.player;
        if (player === null) return { available: false, reason: "no_speech_synthesis" };
      }
      return { available: true };
    },
    async speak(speakOptions: TtsSpeakOptions): Promise<TtsOutcome> {
      if (speakOptions.signal?.aborted) return "stopped";
      const abort = new AbortController();
      activeAbort = abort;
      const onCallerAbort = (): void => abort.abort();
      speakOptions.signal?.addEventListener?.("abort", onCallerAbort, { once: true });
      let workDir: string | null = null;
      try {
        const synthesis = await synthesizeSpeech(provider, {
          text: speakOptions.text,
          languageTag: options.languageTag,
          ...(options.voice === undefined ? {} : { voice: options.voice }),
          ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
        });
        if (speakOptions.signal?.aborted) return "stopped";
        if (options.outPath !== undefined) {
          writeFileSync(options.outPath, synthesis.audio);
        }
        if (shouldPlay) {
          workDir = mkdtempSync(join(tmpdir(), "dirgha-voice-play-"));
          const audioPath = join(workDir, `speech.${extensionForMime(synthesis.mime)}`);
          writeFileSync(audioPath, synthesis.audio);
          speakOptions.onStart?.();
          const played = options.playFile !== undefined
            ? options.playFile(audioPath)
            : playAudioFile(audioPath, {
                ...(options.player === undefined ? {} : { player: options.player }),
                ...(options.env === undefined ? {} : { env: options.env }),
                ...(options.platform === undefined ? {} : { platform: options.platform }),
                ...(options.run === undefined ? {} : { run: options.run }),
              });
          if (!played) return "failed";
        } else {
          speakOptions.onStart?.();
        }
        speakOptions.onEnd?.();
        return "ended";
      } catch (error) {
        if (speakOptions.signal?.aborted) return "stopped";
        if (error instanceof VoiceError && error.code === "tts_unavailable") return "unavailable";
        return "failed";
      } finally {
        speakOptions.signal?.removeEventListener?.("abort", onCallerAbort);
        if (activeAbort === abort) activeAbort = null;
        if (workDir !== null) rmSync(workDir, { recursive: true, force: true });
      }
    },
    stop(): void {
      activeAbort?.abort();
      activeAbort = null;
    },
  };
}
