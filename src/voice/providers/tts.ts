/**
 * Text-to-speech providers for `dirgha voice --speak` / `--out`.
 *
 * - `openai-tts`: POST /v1/audio/speech {model, voice, input, response_format}
 * - `openrouter-tts`: HeyGen Voice Turbo via OpenRouter's audio speech endpoint
 *   (ported from Sancho's apps/api/src/providers/heygen-tts.ts: raw PCM16
 *   wrapped into a WAV container, 2500-char cap, per-role voices)
 * - `local-tts`: the operating system's own engine (`say` on macOS,
 *   `espeak-ng`/`espeak` on Linux) writing a WAV file — no network, no key.
 *
 * `sancho-speech` and `sarvam` TTS live with their ASR adapters.
 */

import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { detectAudioFormat, wrapPcm16Wav } from "../audio-format.js";
import { ProviderHttpError, VoiceError } from "../errors.js";
import { findExecutable, localChildEnv, type LocalRunner } from "./local.js";
import type { TtsCall, TtsProvider, TtsSynthesis } from "../types.js";

export const OPENAI_TTS_URL = "https://api.openai.com/v1/audio/speech";
export const OPENAI_TTS_DEFAULT_MODEL = "gpt-4o-mini-tts";
export const OPENAI_TTS_DEFAULT_VOICE = "alloy";
export const OPENAI_TTS_MAX_CHARS = 4096;

export const OPENROUTER_TTS_URL = "https://openrouter.ai/api/v1/audio/speech";
export const HEYGEN_TTS_DEFAULT_MODEL = "heygen/heygen-voice-1-turbo";
export const HEYGEN_TTS_DEFAULT_VOICE = "bram";
export const HEYGEN_TTS_KAMALA_VOICE = "nadine";
export const HEYGEN_TTS_MAX_CHARS = 2500;

function envValue(env: Readonly<Record<string, string | undefined>>, name: string): string {
  return (env[name] ?? "").trim();
}

export interface OpenAiTtsOptions {
  readonly apiKey: string;
  readonly model?: string;
  readonly voice?: string;
  readonly baseUrl?: string;
  readonly fetch?: typeof fetch;
}

export function createOpenAiTtsProvider(options: OpenAiTtsOptions): TtsProvider {
  const model = options.model ?? OPENAI_TTS_DEFAULT_MODEL;
  const voice = options.voice ?? OPENAI_TTS_DEFAULT_VOICE;
  const send = options.fetch ?? globalThis.fetch;
  return {
    id: "openai-tts",
    model,
    async speak(call: TtsCall): Promise<TtsSynthesis> {
      const response = await send(options.baseUrl ?? OPENAI_TTS_URL, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${options.apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model,
          voice: call.voice ?? voice,
          input: call.text.slice(0, OPENAI_TTS_MAX_CHARS),
          response_format: "mp3",
        }),
        signal: call.signal,
      });
      if (!response.ok) throw new ProviderHttpError(response.status);
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (bytes.byteLength === 0) throw new ProviderHttpError(502);
      const format = detectAudioFormat(bytes);
      return {
        provider: "openai-tts",
        model,
        audio: bytes,
        mime: format.mime === "audio/webm" ? "audio/mpeg" : format.mime,
      };
    },
  };
}

export interface OpenRouterTtsOptions {
  readonly apiKey: string;
  readonly voice?: string;
  readonly model?: string;
  readonly fetch?: typeof fetch;
  readonly env?: Readonly<Record<string, string | undefined>>;
}

/** HeyGen Voice Turbo TTS via OpenRouter's audio speech endpoint (PCM16 → WAV). */
export function createOpenRouterTtsProvider(options: OpenRouterTtsOptions): TtsProvider {
  const env = options.env ?? process.env;
  const voice = options.voice ?? (envValue(env, "DIRGHA_TTS_VOICE") || envValue(env, "DIRGHA_HEYGEN_TTS_VOICE") || HEYGEN_TTS_DEFAULT_VOICE);
  const model = options.model ?? (envValue(env, "DIRGHA_HEYGEN_TTS_MODEL") || HEYGEN_TTS_DEFAULT_MODEL);
  const parsedRate = Number.parseInt(envValue(env, "DIRGHA_HEYGEN_PCM_RATE"), 10);
  const pcmRate = Number.isFinite(parsedRate) && parsedRate > 0 ? parsedRate : 24000;
  const send = options.fetch ?? globalThis.fetch;
  return {
    id: "openrouter-tts",
    model,
    async speak(call: TtsCall): Promise<TtsSynthesis> {
      const effectiveVoice = call.voice === "kamala" ? HEYGEN_TTS_KAMALA_VOICE : (call.voice ?? voice);
      const text = call.text.slice(0, HEYGEN_TTS_MAX_CHARS);
      const response = await send(OPENROUTER_TTS_URL, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${options.apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ model, voice: effectiveVoice, input: text }),
        signal: call.signal,
      });
      if (!response.ok) throw new ProviderHttpError(response.status);
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (bytes.byteLength === 0) throw new ProviderHttpError(502);
      return {
        provider: "openrouter-tts",
        model,
        audio: wrapPcm16Wav(bytes, pcmRate),
        mime: "audio/wav",
      };
    },
  };
}

export interface LocalTtsOptions {
  readonly binary?: string;
  readonly voice?: string;
  readonly runner?: LocalRunner;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly timeoutMs?: number;
  readonly platform?: NodeJS.Platform;
}

const defaultRunner: LocalRunner = (command, args, options) => {
  const result = spawnSync(command, [...args], {
    encoding: "utf8",
    timeout: options.timeoutMs,
    env: { ...options.env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  return {
    status: result.status,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    ...(result.error ? { error: result.error.message } : {}),
  };
};

/** The system speech binary for this platform, or null when none is installed. */
export function findLocalTtsBinary(
  env: Readonly<Record<string, string | undefined>> = process.env,
  platform: NodeJS.Platform = process.platform,
): string | null {
  if (platform === "darwin") return findExecutable("say", env);
  for (const candidate of ["espeak-ng", "espeak"]) {
    const found = findExecutable(candidate, env);
    if (found !== null) return found;
  }
  return null;
}

export function createLocalTtsProvider(options: LocalTtsOptions = {}): TtsProvider {
  const runner = options.runner ?? defaultRunner;
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const timeoutMs = options.timeoutMs ?? 60_000;
  return {
    id: "local-tts",
    model: platform === "darwin" ? "say" : "espeak",
    async speak(call: TtsCall): Promise<TtsSynthesis> {
      const binary = options.binary ?? findLocalTtsBinary(env, platform);
      if (binary === null) {
        throw new VoiceError("tts_unavailable", "No local speech engine found.", {
          hint: platform === "darwin" ? "macOS ships 'say'." : "Install espeak-ng (apt install espeak-ng), or use --tts-provider openai-tts/openrouter-tts.",
        });
      }
      const workDir = mkdtempSync(join(tmpdir(), "dirgha-voice-tts-"));
      try {
        const outPath = join(workDir, "speech.wav");
        const voice = call.voice ?? options.voice;
        const args =
          platform === "darwin"
            ? [...(voice ? ["-v", voice] : []), "-o", outPath, "--data-format=LEI16@22050", call.text]
            : [...(voice ? ["-v", voice] : []), "-w", outPath, call.text];
        const result = runner(binary, args, { timeoutMs, env: localChildEnv(env) });
        if (result.error) {
          throw new VoiceError("tts_failed", `Local speech engine failed to start: ${result.error}`);
        }
        if (result.status !== 0 || !existsSync(outPath)) {
          const first = (result.stderr.trim().split("\n").pop() ?? "").slice(0, 200);
          throw new VoiceError("tts_failed", `Local speech engine failed${first ? `: ${first}` : ""}`);
        }
        const audio = new Uint8Array(readFileSync(outPath));
        if (audio.byteLength === 0) throw new VoiceError("tts_failed", "Local speech engine produced no audio.");
        return { provider: "local-tts", model: platform === "darwin" ? "say" : "espeak", audio, mime: "audio/wav" };
      } finally {
        rmSync(workDir, { recursive: true, force: true });
      }
    },
  };
}
