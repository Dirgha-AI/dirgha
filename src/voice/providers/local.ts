/**
 * Local (on-device) ASR engines: whisper.cpp and parakeet-mlx.
 *
 * - `local-whisper` runs the whisper.cpp CLI (`whisper-cli -m <model> -f
 *   <wav> -oj -of <prefix>`), reading the JSON sidecar it writes. whisper.cpp
 *   reports no confidence score, so segment confidence stays honestly null.
 * - `local-parakeet` matches the desktop app's local dictation contract
 *   (app_server/_upstream/core/dictation/local_runner.py): `parakeet-mlx
 *   <input> --model <model> --output-format json --output-dir <tmpdir>` and
 *   reads `<tmpdir>/<basename>.json` `{ text }`. parakeet-mlx is Apple Silicon
 *   (MLX); on other platforms the binary is simply absent.
 *
 * Both engines are user-installed: nothing is bundled and no model is
 * downloaded here. The child process gets a minimal environment (PATH, HOME,
 * temp/cache dirs) — never the CLI's provider API keys.
 */

import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, delimiter, extname, join } from "node:path";
import { VoiceError } from "../errors.js";
import type { AsrCall, AsrProvider, AsrSegment, AsrTranscription } from "../types.js";

export const LOCAL_WHISPER_DEFAULT_BINARY = "whisper-cli";
export const LOCAL_PARAKEET_DEFAULT_BINARY = "parakeet-mlx";
export const LOCAL_PARAKEET_DEFAULT_MODEL = "mlx-community/parakeet-tdt-0.6b-v3";

export interface LocalRunResult {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly error?: string;
}

export type LocalRunner = (
  command: string,
  args: readonly string[],
  options: { readonly timeoutMs: number; readonly env: Readonly<Record<string, string>> },
) => LocalRunResult;

const CHILD_ENV_KEYS = [
  "PATH",
  "HOME",
  "TMPDIR",
  "TEMP",
  "TMP",
  "LANG",
  "LC_ALL",
  "HF_HOME",
  "HF_HUB_CACHE",
  "HF_HUB_OFFLINE",
  "XDG_CACHE_HOME",
] as const;

/** Minimal environment for a local engine child: no provider API keys are forwarded. */
export function localChildEnv(env: Readonly<Record<string, string | undefined>> = process.env): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of CHILD_ENV_KEYS) {
    const value = env[key];
    if (typeof value === "string" && value.length > 0) out[key] = value;
  }
  out.NUMBA_DISABLE_JIT = "1";
  return out;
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

/** Resolves an executable on PATH (or `~/.local/bin`), or null when absent. */
export function findExecutable(name: string, env: Readonly<Record<string, string | undefined>> = process.env): string | null {
  if (name.includes("/") || name.includes("\\")) {
    return existsSync(name) ? name : null;
  }
  const pathValue = env.PATH ?? env.Path ?? "";
  const dirs = pathValue.split(delimiter).filter((entry) => entry.length > 0);
  const home = env.HOME ?? env.USERPROFILE ?? homedir();
  dirs.push(join(home, ".local", "bin"));
  const exts = process.platform === "win32" ? [".exe", ".cmd", ".bat", ""] : [""];
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = join(dir, name + ext);
      if (existsSync(candidate)) return candidate;
    }
  }
  return null;
}

function codeShapedLanguage(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return /^[a-z]{2,3}(-[A-Za-z]{2,8})*$/i.test(trimmed) ? trimmed : undefined;
}

function baseLanguage(languageTag: string): string | undefined {
  const base = languageTag.trim().split("-")[0]?.toLowerCase();
  return base && /^[a-z]{2,3}$/.test(base) ? base : undefined;
}

export interface LocalWhisperOptions {
  /** Path to a whisper.cpp model file (ggml-*.bin). */
  readonly modelPath: string;
  readonly binary?: string;
  readonly runner?: LocalRunner;
  readonly timeoutMs?: number;
  readonly env?: Readonly<Record<string, string | undefined>>;
}

/** Parses whisper.cpp `-oj` JSON output into segments and text. */
export function parseWhisperCppJson(raw: unknown): { text: string; segments: AsrSegment[]; languageTag?: string } {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new VoiceError("provider_error", "whisper.cpp returned an unexpected JSON shape.");
  }
  const record = raw as Record<string, unknown>;
  const result = record.result as Record<string, unknown> | undefined;
  const languageTag = codeShapedLanguage(result?.language);
  const transcription = Array.isArray(record.transcription) ? record.transcription : [];
  const segments: AsrSegment[] = [];
  for (const item of transcription) {
    if (typeof item !== "object" || item === null) continue;
    const entry = item as Record<string, unknown>;
    const text = typeof entry.text === "string" ? entry.text.trim() : "";
    if (text.length === 0) continue;
    const offsets = entry.offsets as Record<string, unknown> | undefined;
    const startMs = typeof offsets?.from === "number" && Number.isFinite(offsets.from) && offsets.from >= 0 ? Math.round(offsets.from) : undefined;
    const endMs = typeof offsets?.to === "number" && Number.isFinite(offsets.to) && offsets.to >= 0 ? Math.round(offsets.to) : undefined;
    segments.push({
      text,
      ...(startMs === undefined ? {} : { startMs }),
      ...(endMs === undefined || (startMs !== undefined && endMs <= startMs) ? {} : { endMs }),
      confidence: null,
      ...(languageTag === undefined ? {} : { languageTag }),
    });
  }
  const text = segments.map((segment) => segment.text).join(" ").trim();
  return { text, segments, ...(languageTag === undefined ? {} : { languageTag }) };
}

export function createLocalWhisperProvider(options: LocalWhisperOptions): AsrProvider {
  const runner = options.runner ?? defaultRunner;
  const env = options.env ?? process.env;
  const timeoutMs = options.timeoutMs ?? 120_000;
  const modelName = basename(options.modelPath);
  return {
    id: "local-whisper",
    model: modelName,
    async transcribe(call: AsrCall): Promise<AsrTranscription> {
      const binary = options.binary ?? findExecutable(LOCAL_WHISPER_DEFAULT_BINARY, env);
      if (binary === null) {
        throw new VoiceError("missing_binary", `Local whisper.cpp needs '${LOCAL_WHISPER_DEFAULT_BINARY}' on PATH.`, {
          hint: "Install whisper.cpp (brew install whisper-cpp) or use --provider groq/openai/openrouter.",
        });
      }
      if (!existsSync(options.modelPath)) {
        throw new VoiceError("missing_model", `whisper.cpp model not found: ${options.modelPath}`, {
          hint: "Pass --model /path/to/ggml-base.en.bin or set DIRGHA_WHISPER_MODEL.",
        });
      }
      const workDir = mkdtempSync(join(tmpdir(), "dirgha-voice-whisper-"));
      try {
        const inputPath = join(workDir, `input${extname(call.filename ?? "") || ".wav"}`);
        writeFileSync(inputPath, call.audio);
        const outPrefix = join(workDir, "out");
        const language = baseLanguage(call.languageTag) ?? "auto";
        const args = ["-m", options.modelPath, "-f", inputPath, "-oj", "-of", outPrefix, "-l", language];
        const result = runner(binary, args, { timeoutMs, env: localChildEnv(env) });
        if (result.error) {
          throw new VoiceError("provider_error", `whisper.cpp failed to start: ${result.error}`);
        }
        if (result.status !== 0) {
          const first = (result.stderr.trim().split("\n").pop() ?? "").slice(0, 200);
          throw new VoiceError("provider_error", `whisper.cpp exited with code ${result.status}${first ? `: ${first}` : ""}`);
        }
        const jsonPath = `${outPrefix}.json`;
        if (!existsSync(jsonPath)) {
          throw new VoiceError("provider_error", "whisper.cpp did not write its JSON output.");
        }
        let parsed: unknown;
        try {
          parsed = JSON.parse(readFileSync(jsonPath, "utf8")) as unknown;
        } catch {
          throw new VoiceError("provider_error", "whisper.cpp returned invalid JSON.");
        }
        const { text, segments, languageTag } = parseWhisperCppJson(parsed);
        return {
          provider: "local-whisper",
          model: modelName,
          transcript: text,
          ...(languageTag === undefined ? {} : { languageTag }),
          ...(segments.length > 0 ? { segments } : {}),
        };
      } finally {
        rmSync(workDir, { recursive: true, force: true });
      }
    },
  };
}

export interface LocalParakeetOptions {
  readonly model?: string;
  readonly binary?: string;
  readonly runner?: LocalRunner;
  readonly timeoutMs?: number;
  readonly env?: Readonly<Record<string, string | undefined>>;
}

export function createLocalParakeetProvider(options: LocalParakeetOptions = {}): AsrProvider {
  const runner = options.runner ?? defaultRunner;
  const env = options.env ?? process.env;
  const timeoutMs = options.timeoutMs ?? 120_000;
  const model = options.model ?? LOCAL_PARAKEET_DEFAULT_MODEL;
  return {
    id: "local-parakeet",
    model,
    async transcribe(call: AsrCall): Promise<AsrTranscription> {
      const binary = options.binary ?? findExecutable(LOCAL_PARAKEET_DEFAULT_BINARY, env);
      if (binary === null) {
        throw new VoiceError("missing_binary", `Local parakeet needs '${LOCAL_PARAKEET_DEFAULT_BINARY}' on PATH.`, {
          hint: "Install it with: pip install parakeet-mlx (Apple Silicon), or use another provider.",
        });
      }
      const workDir = mkdtempSync(join(tmpdir(), "dirgha-voice-parakeet-"));
      try {
        const inputPath = join(workDir, `input${extname(call.filename ?? "") || ".wav"}`);
        writeFileSync(inputPath, call.audio);
        const args = [inputPath, "--model", model, "--output-format", "json", "--output-dir", workDir];
        const language = baseLanguage(call.languageTag);
        if (language !== undefined) args.push("--language", language);
        const result = runner(binary, args, { timeoutMs, env: localChildEnv(env) });
        if (result.error) {
          throw new VoiceError("provider_error", `parakeet-mlx failed to start: ${result.error}`);
        }
        if (result.status !== 0) {
          const first = (result.stderr.trim().split("\n").pop() ?? "").slice(0, 200);
          throw new VoiceError("provider_error", `parakeet-mlx exited with code ${result.status}${first ? `: ${first}` : ""}`);
        }
        const jsonPath = join(workDir, `${basename(inputPath, extname(inputPath))}.json`);
        if (!existsSync(jsonPath)) {
          return { provider: "local-parakeet", model, transcript: "" };
        }
        let parsed: unknown;
        try {
          parsed = JSON.parse(readFileSync(jsonPath, "utf8")) as unknown;
        } catch {
          throw new VoiceError("provider_error", "parakeet-mlx returned invalid JSON.");
        }
        const text = typeof (parsed as { text?: unknown })?.text === "string" ? ((parsed as { text: string }).text) : "";
        return { provider: "local-parakeet", model, transcript: text.trim() };
      } finally {
        rmSync(workDir, { recursive: true, force: true });
      }
    },
  };
}
