/**
 * Voice provider catalogue, selection and fallback chain.
 *
 * Mirrors Sancho's provider precedence idea (apps/api/src/providers/factory.ts:
 * an explicit ordered table, later slices win per route) in a form that fits
 * a CLI: an explicit `--provider`/`--model` is strict, while the default path
 * walks an ordered chain of configured providers and falls through on failure.
 *
 * Default ASR order preserves the CLI's historical behaviour — Groq first when
 * GROQ_API_KEY is set, then OpenAI — and adds OpenRouter audio, a self-hosted
 * speech service, a custom whisper endpoint, local whisper.cpp / parakeet-mlx
 * and Sarvam streaming as fallbacks or explicit choices.
 */

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { iterateAsrStream, transcriptionFromFinals } from "./asr-stream.js";
import { ASR_TIMEOUT_MS, LOCAL_ASR_TIMEOUT_MS, VoiceError, mapProviderError, withTimeout, type VoiceErrorCode } from "./errors.js";
import { findExecutable, createLocalParakeetProvider, createLocalWhisperProvider, type LocalRunner } from "./providers/local.js";
import { createOpenRouterAsrProvider } from "./providers/openrouter-audio.js";
import { createSanchoSpeechAsrProvider, createSanchoSpeechTtsProvider } from "./providers/sancho-speech.js";
import { createSarvamAsrProvider, createSarvamTtsProvider, type SarvamSocketFactory } from "./providers/sarvam.js";
import {
  createLocalTtsProvider,
  createOpenAiTtsProvider,
  createOpenRouterTtsProvider,
  findLocalTtsBinary,
} from "./providers/tts.js";
import {
  GROQ_DEFAULT_MODEL,
  GROQ_WHISPER_URL,
  OPENAI_DEFAULT_MODEL,
  OPENAI_WHISPER_URL,
  WHISPER_HTTP_DEFAULT_MODEL,
  createWhisperProvider,
} from "./providers/whisper.js";
import type { AsrProvider, AsrStreamEvent, AsrTranscription, TtsProvider, VoiceAttempt } from "./types.js";

export type VoiceProviderKind = "asr" | "tts";

export interface VoiceModelInfo {
  readonly id: string;
  readonly label: string;
  readonly notes?: string;
  readonly default?: boolean;
}

export interface VoiceProviderInfo {
  readonly id: string;
  readonly label: string;
  readonly kind: VoiceProviderKind;
  readonly local: boolean;
  readonly streaming: boolean;
  readonly envKeys: readonly string[];
  readonly baseUrlEnv?: string;
  readonly defaultModel: string;
  readonly models: readonly VoiceModelInfo[];
  /** Executable that must be on PATH for a local engine. */
  readonly requires?: string;
  readonly notes?: string;
  /** Licence or terms shown by `dirgha voice engines` / `engines licence <id>`. */
  readonly licence?: string;
}

export const ASR_PROVIDERS: readonly VoiceProviderInfo[] = [
  {
    id: "groq",
    licence: "Groq terms of service (Whisper model: MIT)",
    label: "Groq Whisper (free tier)",
    kind: "asr",
    local: false,
    streaming: false,
    envKeys: ["GROQ_API_KEY"],
    defaultModel: GROQ_DEFAULT_MODEL,
    models: [
      { id: "whisper-large-v3-turbo", label: "Whisper Large v3 Turbo", default: true },
      { id: "whisper-large-v3", label: "Whisper Large v3" },
    ],
  },
  {
    id: "openai",
    licence: "OpenAI terms of service",
    label: "OpenAI Whisper / transcribe",
    kind: "asr",
    local: false,
    streaming: false,
    envKeys: ["OPENAI_API_KEY"],
    defaultModel: OPENAI_DEFAULT_MODEL,
    models: [
      { id: "whisper-1", label: "Whisper 1", default: true },
      { id: "gpt-4o-transcribe", label: "GPT-4o Transcribe" },
      { id: "gpt-4o-mini-transcribe", label: "GPT-4o mini Transcribe" },
    ],
  },
  {
    id: "openrouter",
    licence: "OpenRouter terms; model licences vary (Whisper: MIT)",
    label: "OpenRouter audio transcription",
    kind: "asr",
    local: false,
    streaming: false,
    envKeys: ["OPENROUTER_API_KEY"],
    defaultModel: "openai/whisper-large-v3-turbo",
    models: [
      { id: "openai/whisper-large-v3-turbo", label: "Whisper Large v3 Turbo (OpenRouter)", default: true },
      { id: "openai/whisper-large-v3", label: "Whisper Large v3 (OpenRouter)" },
    ],
  },
  {
    id: "sancho-speech",
    licence: "Self-hosted: Whisper (MIT) + Piper (MIT)",
    label: "Self-hosted speech service (Whisper/Piper)",
    kind: "asr",
    local: true,
    streaming: false,
    envKeys: [],
    baseUrlEnv: "DIRGHA_SPEECH_URL",
    defaultModel: "whisper-small",
    models: [{ id: "whisper-small", label: "Whisper Small (self-hosted)", default: true }],
    notes: "Set DIRGHA_SPEECH_URL or --base-url to the service root.",
  },
  {
    id: "whisper-http",
    licence: "Your endpoint's terms",
    label: "Custom OpenAI-compatible Whisper endpoint",
    kind: "asr",
    local: false,
    streaming: false,
    envKeys: ["DIRGHA_WHISPER_API_KEY"],
    baseUrlEnv: "DIRGHA_WHISPER_URL",
    defaultModel: WHISPER_HTTP_DEFAULT_MODEL,
    models: [{ id: "whisper-1", label: "Custom endpoint model", default: true }],
    notes: "Set DIRGHA_WHISPER_URL (and DIRGHA_WHISPER_API_KEY) or pass --base-url/--api-key.",
  },
  {
    id: "local-whisper",
    licence: "MIT (whisper.cpp)",
    label: "Local whisper.cpp",
    kind: "asr",
    local: true,
    streaming: false,
    envKeys: [],
    defaultModel: "ggml-base.en.bin",
    requires: "whisper-cli",
    models: [
      { id: "ggml-tiny.en.bin", label: "Tiny (English)" },
      { id: "ggml-base.en.bin", label: "Base (English)", default: true },
      { id: "ggml-small.en.bin", label: "Small (English)" },
      { id: "ggml-medium.en.bin", label: "Medium (English)" },
    ],
    notes: "Pass --model /path/to/ggml-*.bin or set DIRGHA_WHISPER_MODEL.",
  },
  {
    id: "local-parakeet",
    licence: "MIT (parakeet-mlx)",
    label: "Local parakeet-mlx (Apple Silicon)",
    kind: "asr",
    local: true,
    streaming: false,
    envKeys: [],
    defaultModel: "mlx-community/parakeet-tdt-0.6b-v3",
    requires: "parakeet-mlx",
    models: [{ id: "mlx-community/parakeet-tdt-0.6b-v3", label: "Parakeet TDT 0.6B v3 (MLX)", default: true }],
  },
  {
    id: "sarvam",
    licence: "Sarvam terms of service",
    label: "Sarvam Saaras (streaming)",
    kind: "asr",
    local: false,
    streaming: true,
    envKeys: ["SARVAM_API_KEY"],
    defaultModel: "saaras:v4",
    models: [{ id: "saaras:v4", label: "Saaras v4", default: true }],
    notes: "Realtime streaming contract from Sarvam's API reference; not live-verified in this build.",
  },
];

export const TTS_PROVIDERS: readonly VoiceProviderInfo[] = [
  {
    id: "openai-tts",
    licence: "OpenAI terms of service",
    label: "OpenAI TTS",
    kind: "tts",
    local: false,
    streaming: false,
    envKeys: ["OPENAI_API_KEY"],
    defaultModel: "gpt-4o-mini-tts",
    models: [
      { id: "gpt-4o-mini-tts", label: "GPT-4o mini TTS", default: true },
      { id: "tts-1", label: "TTS 1" },
      { id: "tts-1-hd", label: "TTS 1 HD" },
    ],
  },
  {
    id: "openrouter-tts",
    licence: "OpenRouter terms; HeyGen voice model",
    label: "HeyGen Voice Turbo via OpenRouter",
    kind: "tts",
    local: false,
    streaming: false,
    envKeys: ["OPENROUTER_API_KEY"],
    defaultModel: "heygen/heygen-voice-1-turbo",
    models: [{ id: "heygen/heygen-voice-1-turbo", label: "HeyGen Voice 1 Turbo", default: true }],
    notes: "Voices: bram (default), nadine (role: kamala).",
  },
  {
    id: "sancho-speech-tts",
    licence: "Self-hosted: Piper (MIT)",
    label: "Self-hosted Piper TTS",
    kind: "tts",
    local: true,
    streaming: false,
    envKeys: [],
    baseUrlEnv: "DIRGHA_SPEECH_URL",
    defaultModel: "piper-hi-pratham",
    models: [{ id: "piper-hi-pratham", label: "Piper (self-hosted)", default: true }],
  },
  {
    id: "sarvam-tts",
    licence: "Sarvam terms of service",
    label: "Sarvam Bulbul TTS",
    kind: "tts",
    local: false,
    streaming: false,
    envKeys: ["SARVAM_API_KEY"],
    defaultModel: "bulbul:v4",
    models: [{ id: "bulbul:v4", label: "Bulbul v4", default: true }],
  },
  {
    id: "local-tts",
    licence: "System speech engine (OS terms)",
    label: "System speech engine (say / espeak)",
    kind: "tts",
    local: true,
    streaming: false,
    envKeys: [],
    defaultModel: "system",
    models: [{ id: "system", label: "System voice", default: true }],
  },
];

const ASR_ALIASES: Readonly<Record<string, string>> = {
  groq: "groq",
  openai: "openai",
  openrouter: "openrouter",
  "openrouter-audio": "openrouter",
  "sancho-speech": "sancho-speech",
  speech: "sancho-speech",
  "whisper-http": "whisper-http",
  whisper: "whisper-http",
  "local-whisper": "local-whisper",
  "whisper.cpp": "local-whisper",
  "whisper-cpp": "local-whisper",
  "local-parakeet": "local-parakeet",
  parakeet: "local-parakeet",
  "parakeet-mlx": "local-parakeet",
  sarvam: "sarvam",
};

const TTS_ALIASES: Readonly<Record<string, string>> = {
  "openai-tts": "openai-tts",
  openai: "openai-tts",
  "openrouter-tts": "openrouter-tts",
  openrouter: "openrouter-tts",
  heygen: "openrouter-tts",
  "sancho-speech-tts": "sancho-speech-tts",
  "sancho-speech": "sancho-speech-tts",
  "sarvam-tts": "sarvam-tts",
  sarvam: "sarvam-tts",
  "local-tts": "local-tts",
  local: "local-tts",
  system: "local-tts",
};

export interface VoiceConfigFile {
  readonly provider?: string;
  readonly model?: string;
  readonly language?: string;
  readonly tts?: {
    readonly provider?: string;
    readonly model?: string;
    readonly voice?: string;
  };
}

/** Reads the optional `voice` block from ~/.dirgha/config.json; tolerant of a missing or corrupt file. */
export function readVoiceConfig(): VoiceConfigFile {
  try {
    const path = join(homedir(), ".dirgha", "config.json");
    if (!existsSync(path)) return {};
    const parsed = JSON.parse(readFileSync(path, "utf8")) as { voice?: unknown };
    if (typeof parsed.voice !== "object" || parsed.voice === null || Array.isArray(parsed.voice)) return {};
    const raw = parsed.voice as Record<string, unknown>;
    const str = (value: unknown): string | undefined => (typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined);
    const ttsRaw = typeof raw.tts === "object" && raw.tts !== null && !Array.isArray(raw.tts) ? (raw.tts as Record<string, unknown>) : undefined;
    const tts = ttsRaw
      ? {
          ...(str(ttsRaw.provider) === undefined ? {} : { provider: str(ttsRaw.provider) }),
          ...(str(ttsRaw.model) === undefined ? {} : { model: str(ttsRaw.model) }),
          ...(str(ttsRaw.voice) === undefined ? {} : { voice: str(ttsRaw.voice) }),
        }
      : undefined;
    return {
      ...(str(raw.provider) === undefined ? {} : { provider: str(raw.provider) }),
      ...(str(raw.model) === undefined ? {} : { model: str(raw.model) }),
      ...(str(raw.language) === undefined ? {} : { language: str(raw.language) }),
      ...(tts && Object.keys(tts).length > 0 ? { tts } : {}),
    };
  } catch {
    return {};
  }
}

export interface ProviderAvailability {
  readonly available: boolean;
  readonly reason?: string;
  /** Typed error code used when an explicit provider/model cannot be resolved. */
  readonly code?: VoiceErrorCode;
}

export function resolveLocalWhisperModelPath(
  model: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): string | null {
  const candidates: string[] = [];
  if (model.includes("/") || model.includes("\\")) candidates.push(model);
  const envModel = (env.DIRGHA_WHISPER_MODEL ?? "").trim();
  if (envModel.length > 0) candidates.push(envModel);
  candidates.push(join(homedir(), ".dirgha", "voice", "models", model));
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

export function providerAvailability(
  info: VoiceProviderInfo,
  env: Readonly<Record<string, string | undefined>> = process.env,
  platform: NodeJS.Platform = process.platform,
  modelOverride?: string,
): ProviderAvailability {
  if (info.requires !== undefined) {
    if (findExecutable(info.requires, env) === null) {
      return { available: false, code: "missing_binary", reason: `'${info.requires}' not found on PATH` };
    }
    if (info.id === "local-whisper") {
      const model = (modelOverride ?? "").trim() || (env.DIRGHA_WHISPER_MODEL ?? "").trim() || info.defaultModel;
      if (resolveLocalWhisperModelPath(model, env) === null) {
        return {
          available: false,
          code: "missing_model",
          reason: "no whisper.cpp model file (pass --model /path/to/ggml-*.bin or set DIRGHA_WHISPER_MODEL)",
        };
      }
    }
    return { available: true };
  }
  if (info.id === "local-tts") {
    return findLocalTtsBinary(env, platform) === null
      ? {
          available: false,
          code: "missing_binary",
          reason: platform === "darwin" ? "'say' not found" : "'espeak-ng'/'espeak' not found on PATH",
        }
      : { available: true };
  }
  if (info.baseUrlEnv !== undefined) {
    const url = (env[info.baseUrlEnv] ?? "").trim();
    return url.length > 0
      ? { available: true }
      : { available: false, code: "missing_base_url", reason: `set ${info.baseUrlEnv} or pass --base-url` };
  }
  if (info.envKeys.length > 0) {
    const present = info.envKeys.some((key) => (env[key] ?? "").trim().length > 0);
    return present ? { available: true } : { available: false, code: "no_api_key", reason: `set ${info.envKeys.join(" or ")}` };
  }
  return { available: true };
}

export interface VoiceFlags {
  readonly provider?: string;
  readonly model?: string;
  readonly language?: string;
  readonly baseUrl?: string;
  readonly apiKey?: string;
}

export interface VoicePlanCandidate {
  readonly provider: VoiceProviderInfo;
  readonly model: string;
}

export interface VoicePlan {
  readonly languageTag: string;
  readonly explicit: boolean;
  readonly candidates: readonly VoicePlanCandidate[];
}

function findProvider(list: readonly VoiceProviderInfo[], id: string): VoiceProviderInfo | undefined {
  const key = id.trim().toLowerCase();
  return list.find((entry) => entry.id === key);
}

function resolveAlias(aliases: Readonly<Record<string, string>>, id: string): string | undefined {
  return aliases[id.trim().toLowerCase()];
}

function inferAsrProviderForModel(model: string, env: Readonly<Record<string, string | undefined>>, config: VoiceConfigFile): VoiceProviderInfo | undefined {
  const trimmed = model.trim();
  const lower = trimmed.toLowerCase();
  for (const info of ASR_PROVIDERS) {
    if (info.models.some((entry) => entry.id.toLowerCase() === lower)) return info;
  }
  if (trimmed.includes("/") || trimmed.includes("\\") || lower.endsWith(".bin")) return findProvider(ASR_PROVIDERS, "local-whisper");
  if (lower.startsWith("mlx-community/parakeet") || lower.startsWith("parakeet")) return findProvider(ASR_PROVIDERS, "local-parakeet");
  if (lower.startsWith("saaras")) return findProvider(ASR_PROVIDERS, "sarvam");
  if (lower.startsWith("openai/whisper")) return findProvider(ASR_PROVIDERS, "openrouter");
  if (config.provider !== undefined && config.model?.toLowerCase() === lower) return findProvider(ASR_PROVIDERS, config.provider);
  if (lower.startsWith("whisper-large")) {
    return findProvider(ASR_PROVIDERS, (env.GROQ_API_KEY ?? "").trim().length > 0 ? "groq" : "openai");
  }
  return undefined;
}

function defaultChain(list: readonly VoiceProviderInfo[], env: Readonly<Record<string, string | undefined>>, platform: NodeJS.Platform): VoicePlanCandidate[] {
  const chain: VoicePlanCandidate[] = [];
  for (const info of list) {
    if (!providerAvailability(info, env, platform).available) continue;
    chain.push({ provider: info, model: info.defaultModel });
  }
  return chain;
}

/** Merges per-call `--base-url` / `--api-key` overrides into the env used for availability checks. */
function availabilityEnvFor(
  info: VoiceProviderInfo,
  env: Readonly<Record<string, string | undefined>>,
  overrides: { readonly baseUrl?: string; readonly apiKey?: string },
): Readonly<Record<string, string | undefined>> {
  if (overrides.baseUrl === undefined && overrides.apiKey === undefined) return env;
  const merged: Record<string, string | undefined> = { ...env };
  if (overrides.baseUrl !== undefined && info.baseUrlEnv !== undefined) merged[info.baseUrlEnv] = overrides.baseUrl;
  if (overrides.apiKey !== undefined && info.envKeys.length > 0) merged[info.envKeys[0]!] = overrides.apiKey;
  return merged;
}

export function resolveAsrPlan(
  flags: VoiceFlags,
  env: Readonly<Record<string, string | undefined>> = process.env,
  config: VoiceConfigFile = readVoiceConfig(),
  platform: NodeJS.Platform = process.platform,
): VoicePlan {
  const languageTag = (flags.language ?? env.DIRGHA_VOICE_LANGUAGE ?? config.language ?? "en").trim() || "en";
  const explicitProvider = flags.provider?.trim();
  if (explicitProvider !== undefined && explicitProvider.length > 0) {
    const canonical = resolveAlias(ASR_ALIASES, explicitProvider) ?? explicitProvider.toLowerCase();
    const info = findProvider(ASR_PROVIDERS, canonical);
    if (info === undefined) {
      throw new VoiceError("unsupported_provider", `Unknown voice provider "${explicitProvider}".`, {
        hint: `Known providers: ${ASR_PROVIDERS.map((entry) => entry.id).join(", ")}. Run dirgha voice --models.`,
      });
    }
    const model = flags.model?.trim() || (config.provider === info.id ? config.model : undefined) || info.defaultModel;
    const availability = providerAvailability(info, availabilityEnvFor(info, env, flags), platform, model);
    if (!availability.available) {
      throw new VoiceError(availability.code ?? "no_api_key",
        `Provider "${info.id}" is not available: ${availability.reason ?? "not configured"}.`, {
          hint: info.id === "local-whisper" ? "Install whisper.cpp and pass --model /path/to/ggml-*.bin." : `Configure ${info.envKeys.join(" or ") || info.baseUrlEnv || "the provider"} and retry.`,
        });
    }
    return { languageTag, explicit: true, candidates: [{ provider: info, model }] };
  }
  const explicitModel = flags.model?.trim();
  if (explicitModel !== undefined && explicitModel.length > 0) {
    const info = inferAsrProviderForModel(explicitModel, env, config);
    if (info === undefined) {
      throw new VoiceError("unsupported_model", `Cannot tell which provider serves model "${explicitModel}".`, {
        hint: "Pass --provider with --model, or run dirgha voice --models.",
      });
    }
    const availability = providerAvailability(info, availabilityEnvFor(info, env, flags), platform, explicitModel);
    if (!availability.available) {
      throw new VoiceError(availability.code ?? "no_api_key",
        `Provider "${info.id}" for model "${explicitModel}" is not available: ${availability.reason ?? "not configured"}.`);
    }
    return { languageTag, explicit: true, candidates: [{ provider: info, model: explicitModel }] };
  }
  const chain: VoicePlanCandidate[] = [];
  const configuredId = (env.DIRGHA_VOICE_PROVIDER ?? config.provider ?? "").trim();
  if (configuredId.length > 0) {
    const canonical = resolveAlias(ASR_ALIASES, configuredId) ?? configuredId.toLowerCase();
    const info = findProvider(ASR_PROVIDERS, canonical);
    const configuredModel = (config.provider === info?.id ? config.model : undefined) || info?.defaultModel;
    if (info !== undefined && providerAvailability(info, availabilityEnvFor(info, env, flags), platform, configuredModel).available) {
      chain.push({ provider: info, model: configuredModel ?? info.defaultModel });
    }
  }
  for (const candidate of defaultChain(ASR_PROVIDERS, env, platform)) {
    if (!chain.some((existing) => existing.provider.id === candidate.provider.id)) chain.push(candidate);
  }
  if (chain.length === 0) {
    throw new VoiceError("no_api_key", "No speech-to-text provider is configured.", {
      hint: "Set GROQ_API_KEY (free) or OPENAI_API_KEY or OPENROUTER_API_KEY; or use --provider local-whisper / local-parakeet; or run dirgha voice --models.",
    });
  }
  return { languageTag, explicit: false, candidates: chain };
}

export function resolveTtsPlan(
  flags: {
    readonly ttsProvider?: string;
    readonly ttsModel?: string;
    readonly voice?: string;
    readonly baseUrl?: string;
    readonly apiKey?: string;
  },
  env: Readonly<Record<string, string | undefined>> = process.env,
  config: VoiceConfigFile = readVoiceConfig(),
  platform: NodeJS.Platform = process.platform,
): VoicePlan {
  const languageTag = (env.DIRGHA_VOICE_LANGUAGE ?? config.language ?? "en").trim() || "en";
  const explicitProvider = flags.ttsProvider?.trim();
  if (explicitProvider !== undefined && explicitProvider.length > 0) {
    const canonical = resolveAlias(TTS_ALIASES, explicitProvider) ?? explicitProvider.toLowerCase();
    const info = findProvider(TTS_PROVIDERS, canonical);
    if (info === undefined) {
      throw new VoiceError("unsupported_provider", `Unknown TTS provider "${explicitProvider}".`, {
        hint: `Known TTS providers: ${TTS_PROVIDERS.map((entry) => entry.id).join(", ")}.`,
      });
    }
    const model = flags.ttsModel?.trim() || (config.tts?.provider === info.id ? config.tts.model : undefined) || info.defaultModel;
    const availability = providerAvailability(info, availabilityEnvFor(info, env, flags), platform);
    if (!availability.available) {
      throw new VoiceError("tts_unavailable", `TTS provider "${info.id}" is not available: ${availability.reason ?? "not configured"}.`);
    }
    return { languageTag, explicit: true, candidates: [{ provider: info, model }] };
  }
  const chain: VoicePlanCandidate[] = [];
  const configuredId = (env.DIRGHA_TTS_PROVIDER ?? config.tts?.provider ?? "").trim();
  if (configuredId.length > 0) {
    const canonical = resolveAlias(TTS_ALIASES, configuredId) ?? configuredId.toLowerCase();
    const info = findProvider(TTS_PROVIDERS, canonical);
    if (info !== undefined && providerAvailability(info, availabilityEnvFor(info, env, flags), platform).available) {
      chain.push({ provider: info, model: (config.tts?.provider === info.id ? config.tts?.model : undefined) || info.defaultModel });
    }

  }
  for (const candidate of defaultChain(TTS_PROVIDERS, env, platform)) {
    if (!chain.some((existing) => existing.provider.id === candidate.provider.id)) chain.push(candidate);
  }
  if (chain.length === 0) {
    throw new VoiceError("tts_unavailable", "No text-to-speech provider is configured.", {
      hint: "Set OPENAI_API_KEY or OPENROUTER_API_KEY, or install espeak-ng (Linux) / use macOS say for local speech.",
    });
  }
  return { languageTag, explicit: false, candidates: chain };
}

export interface ProviderBuildOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly fetch?: typeof fetch;
  readonly baseUrl?: string;
  readonly apiKey?: string;
  readonly voice?: string;
  readonly runner?: LocalRunner;
  readonly webSocket?: SarvamSocketFactory;
  readonly platform?: NodeJS.Platform;
}

function envKey(env: Readonly<Record<string, string | undefined>>, names: readonly string[]): string {
  for (const name of names) {
    const value = (env[name] ?? "").trim();
    if (value.length > 0) return value;
  }
  return "";
}

export function createAsrProvider(providerId: string, model: string, options: ProviderBuildOptions = {}): AsrProvider {
  const env = options.env ?? process.env;
  switch (providerId) {
    case "groq":
      return createWhisperProvider({
        id: "groq",
        baseUrl: options.baseUrl ?? GROQ_WHISPER_URL,
        apiKey: options.apiKey ?? envKey(env, ["GROQ_API_KEY"]),
        model,
        fetch: options.fetch,
        verbose: true,
      });
    case "openai":
      return createWhisperProvider({
        id: "openai",
        baseUrl: options.baseUrl ?? OPENAI_WHISPER_URL,
        apiKey: options.apiKey ?? envKey(env, ["OPENAI_API_KEY"]),
        model,
        fetch: options.fetch,
        verbose: true,
      });
    case "openrouter":
      return createOpenRouterAsrProvider({
        apiKey: options.apiKey ?? envKey(env, ["OPENROUTER_API_KEY"]),
        model,
        baseUrl: options.baseUrl,
        fetch: options.fetch,
      });
    case "sancho-speech":
      return createSanchoSpeechAsrProvider({
        baseUrl: options.baseUrl ?? envKey(env, ["DIRGHA_SPEECH_URL"]),
        model,
        fetch: options.fetch,
      });
    case "whisper-http":
      return createWhisperProvider({
        id: "whisper-http",
        baseUrl: options.baseUrl ?? envKey(env, ["DIRGHA_WHISPER_URL"]),
        apiKey: options.apiKey ?? envKey(env, ["DIRGHA_WHISPER_API_KEY"]),
        model,
        fetch: options.fetch,
        verbose: false,
      });
    case "local-whisper": {
      const modelPath = resolveLocalWhisperModelPath(model, env) ?? model;
      return createLocalWhisperProvider({ modelPath, runner: options.runner, env });
    }
    case "local-parakeet":
      return createLocalParakeetProvider({ model, runner: options.runner, env });
    case "sarvam":
      return createSarvamAsrProvider({
        apiKey: options.apiKey ?? envKey(env, ["SARVAM_API_KEY"]),
        model,
        baseUrl: options.baseUrl,
        fetch: options.fetch,
        webSocket: options.webSocket,
      });
    default:
      throw new VoiceError("unsupported_provider", `Unknown voice provider "${providerId}".`);
  }
}

export function createTtsProvider(providerId: string, model: string, options: ProviderBuildOptions = {}): TtsProvider {
  const env = options.env ?? process.env;
  switch (providerId) {
    case "openai-tts":
      return createOpenAiTtsProvider({
        apiKey: options.apiKey ?? envKey(env, ["OPENAI_API_KEY"]),
        model,
        voice: options.voice,
        baseUrl: options.baseUrl,
        fetch: options.fetch,
      });
    case "openrouter-tts":
      return createOpenRouterTtsProvider({
        apiKey: options.apiKey ?? envKey(env, ["OPENROUTER_API_KEY"]),
        model,
        voice: options.voice,
        env,
        fetch: options.fetch,
      });
    case "sancho-speech-tts":
      return createSanchoSpeechTtsProvider({
        baseUrl: options.baseUrl ?? envKey(env, ["DIRGHA_SPEECH_URL"]),
        model,
        fetch: options.fetch,
      });
    case "sarvam-tts":
      return createSarvamTtsProvider({
        apiKey: options.apiKey ?? envKey(env, ["SARVAM_API_KEY"]),
        model,
        baseUrl: options.baseUrl,
        fetch: options.fetch,
      });
    case "local-tts":
      return createLocalTtsProvider({ voice: options.voice, runner: options.runner, env, platform: options.platform });
    default:
      throw new VoiceError("unsupported_provider", `Unknown TTS provider "${providerId}".`);
  }
}

/** Per-candidate deadline: local engines get a longer budget than cloud providers. */
export function asrTimeoutMsFor(info: VoiceProviderInfo): number {
  return info.requires !== undefined ? LOCAL_ASR_TIMEOUT_MS : ASR_TIMEOUT_MS;
}

export interface TranscribeOptions {
  readonly audio: Uint8Array;
  readonly filename?: string;
  readonly plan: VoicePlan;
  readonly stream?: boolean;
  readonly onEvent?: (event: AsrStreamEvent) => void;
  readonly onAttempt?: (attempt: VoiceAttempt) => void;
  readonly buildOptions?: ProviderBuildOptions;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

export interface TranscribeResult {
  readonly transcription: AsrTranscription;
  readonly provider: string;
  readonly model: string;
  readonly attempts: readonly VoiceAttempt[];
  readonly streamed: boolean;
}

/**
 * Transcribes one clip through the plan's candidates in order. A candidate
 * that fails (HTTP error, timeout, empty transcript) is recorded and the next
 * candidate is tried; when every candidate fails the last typed error is
 * thrown with the attempt summary.
 */
export async function transcribeWithPlan(options: TranscribeOptions): Promise<TranscribeResult> {
  const attempts: VoiceAttempt[] = [];
  let lastError: VoiceError | undefined;
  for (const candidate of options.plan.candidates) {
    const startedAt = Date.now();
    try {
      const provider = createAsrProvider(candidate.provider.id, candidate.model, options.buildOptions);
      const timeoutMs = options.timeoutMs ?? asrTimeoutMsFor(candidate.provider);
      const result = await withTimeout(async (timeoutSignal) => {
        const call = {
          audio: options.audio,
          languageTag: options.plan.languageTag,
          signal: timeoutSignal,
          ...(options.filename === undefined ? {} : { filename: options.filename }),
        };
        if (options.stream === true) {
          const native = provider.transcribeStream !== undefined;
          const events: AsrStreamEvent[] = [];
          for await (const event of iterateAsrStream(provider, call)) {
            events.push(event);
            options.onEvent?.(event);
          }
          const finals = events.filter((event) => event.kind === "final");
          if (finals.length === 0) {
            throw new VoiceError("empty_transcript", "The streaming provider returned no final transcript.");
          }
          return { transcription: transcriptionFromFinals(finals, { provider: provider.id, model: provider.model }), streamed: native };
        }
        const transcription = await provider.transcribe(call);
        return { transcription, streamed: false };
      }, timeoutMs);
      if (result.transcription.transcript.trim().length === 0) {
        throw new VoiceError("empty_transcript", "Transcription returned empty.");
      }
      const attempt: VoiceAttempt = { provider: candidate.provider.id, model: candidate.model, ok: true, durationMs: Date.now() - startedAt };
      attempts.push(attempt);
      options.onAttempt?.(attempt);
      return {
        transcription: result.transcription,
        provider: candidate.provider.id,
        model: candidate.model,
        attempts,
        streamed: result.streamed,
      };
    } catch (error) {
      const mapped = mapProviderError(error);
      lastError = mapped;
      const attempt: VoiceAttempt = {
        provider: candidate.provider.id,
        model: candidate.model,
        ok: false,
        errorCode: mapped.code,
        errorMessage: mapped.message,
        durationMs: Date.now() - startedAt,
      };
      attempts.push(attempt);
      options.onAttempt?.(attempt);
    }
  }
  const summary = attempts.map((attempt) => `${attempt.provider}: ${attempt.errorCode ?? "error"}`).join(", ");
  const code = lastError?.code ?? "provider_error";
  const message =
    attempts.length > 1
      ? `All transcription providers failed (${summary}).`
      : lastError?.message ?? "Transcription failed.";
  throw new VoiceError(code, message, {
    ...(lastError?.hint === undefined ? {} : { hint: lastError.hint }),
    ...(lastError?.status === undefined ? {} : { status: lastError.status }),
  });
}

export interface VoiceModelListing {
  readonly provider: string;
  readonly label: string;
  readonly kind: VoiceProviderKind;
  readonly local: boolean;
  readonly streaming: boolean;
  readonly available: boolean;
  readonly reason?: string;
  readonly defaultModel: string;
  readonly models: readonly VoiceModelInfo[];
  readonly notes?: string;
  readonly requires?: string;
  readonly licence?: string;
}

export function listVoiceModels(
  env: Readonly<Record<string, string | undefined>> = process.env,
  platform: NodeJS.Platform = process.platform,
): VoiceModelListing[] {
  const all = [...ASR_PROVIDERS, ...TTS_PROVIDERS];
  return all.map((info) => {
    const availability = providerAvailability(info, env, platform);
    return {
      provider: info.id,
      label: info.label,
      kind: info.kind,
      local: info.local,
      streaming: info.streaming,
      available: availability.available,
      ...(availability.reason === undefined ? {} : { reason: availability.reason }),
      defaultModel: info.defaultModel,
      models: info.models,
      ...(info.notes === undefined ? {} : { notes: info.notes }),
      ...(info.requires === undefined ? {} : { requires: info.requires }),
      ...(info.licence === undefined ? {} : { licence: info.licence }),
    };
  });
}
