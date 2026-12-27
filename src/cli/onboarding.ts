/**
 * First-run onboarding for a fresh HOME.
 *
 * Flow:
 *   1. Detect whether the home directory already has configuration (config,
 *      stored keys, credentials, or provider env vars). Existing setups skip
 *      the wizard and continue straight into the app.
 *   2. On a fresh HOME, probe local model servers (Ollama on :11434, LM Studio
 *      on :1234) through an injectable prober. Probing never throws: an absent
 *      server is reported honestly as unavailable.
 *   3. Offer a one-action provider pick: a detected local model, a BYOK cloud
 *      key (pasted directly or via the menu), or skip.
 *   4. Persist the chosen model to `~/.dirgha/config.json` (and a BYOK key to
 *      `~/.dirgha/keys.json`) and return `launch` so the first prompt can run
 *      immediately. Local selection takes one action; BYOK takes at most two.
 *
 * Offline mode (`DIRGHA_OFFLINE=1` / `--offline`) skips every probe so no
 * network call is attempted, and reports both local servers as unavailable.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { stdin, stdout } from "node:process";
import { createInterface } from "node:readline";
import { detectProviderFromKey, PROVIDER_DEFAULTS } from "./first-run.js";
import { isOfflineMode } from "../providers/offline.js";
import { isCleanMode } from "./clean-mode.js";
import {
  validateOpenRouterDefault,
  type LiveModelValidation,
} from "./live-catalogue.js";

export type LocalServerKind = "ollama" | "lmstudio";

export interface LocalServerStatus {
  kind: LocalServerKind;
  label: string;
  available: boolean;
  url: string;
  baseUrl: string;
  models: string[];
  /** Honest reason when unavailable (for example "not running", "offline mode"). */
  reason?: string;
}

export interface LocalServerPair {
  ollama: LocalServerStatus;
  lmstudio: LocalServerStatus;
}

export interface LocalProbeOptions {
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
  ollamaUrl?: string;
  lmStudioUrl?: string;
}

const DEFAULT_OLLAMA = "http://127.0.0.1:11434";
const DEFAULT_LMSTUDIO = "http://127.0.0.1:1234";
const DEFAULT_PROBE_TIMEOUT_MS = 500;

export const ONBOARDING_ENV_KEYS = [
  "OPENROUTER_API_KEY",
  "ANTHROPIC_API_KEY",
  "OPENAI_API_KEY",
  "DEEPSEEK_API_KEY",
  "NVIDIA_API_KEY",
  "GEMINI_API_KEY",
  "FIREWORKS_API_KEY",
  "GROQ_API_KEY",
  "MISTRAL_API_KEY",
  "COHERE_API_KEY",
  "CEREBRAS_API_KEY",
  "TOGETHER_API_KEY",
  "PERPLEXITY_API_KEY",
  "XAI_API_KEY",
  "ZAI_API_KEY",
] as const;

function resolveOllamaUrls(
  opts: LocalProbeOptions,
): { probeUrl: string; baseUrl: string } {
  const env = opts.env ?? process.env;
  const raw = (
    opts.ollamaUrl ||
    env.DIRGHA_OLLAMA_URL?.trim() ||
    env.OLLAMA_URL?.trim() ||
    DEFAULT_OLLAMA
  ).replace(/\/+$/, "");
  const baseUrl = raw.replace(/\/api\/tags$/, "").replace(/\/v1$/, "");
  const probeUrl = /\/api\/tags$/.test(raw) ? raw : `${baseUrl}/api/tags`;
  return { probeUrl, baseUrl };
}

function resolveLmStudioUrls(
  opts: LocalProbeOptions,
): { probeUrl: string; baseUrl: string } {
  const env = opts.env ?? process.env;
  const raw = (
    opts.lmStudioUrl ||
    env.LMSTUDIO_URL?.trim() ||
    env.LM_STUDIO_URL?.trim() ||
    DEFAULT_LMSTUDIO
  ).replace(/\/+$/, "");
  const baseUrl = raw.replace(/\/v1\/models$/, "").replace(/\/models$/, "");
  const normalizedBase = /\/v1$/.test(baseUrl) ? baseUrl : `${baseUrl}/v1`;
  const probeUrl = /\/v1\/models$/.test(raw) ? raw : `${normalizedBase}/models`;
  return { probeUrl, baseUrl: normalizedBase };
}

function unavailable(
  kind: LocalServerKind,
  url: string,
  baseUrl: string,
  reason: string,
): LocalServerStatus {
  return {
    kind,
    label: kind === "ollama" ? "Ollama" : "LM Studio",
    available: false,
    url,
    baseUrl,
    models: [],
    reason,
  };
}

async function probeOne(
  kind: LocalServerKind,
  probeUrl: string,
  baseUrl: string,
  fetchImpl: typeof fetch | undefined,
  timeoutMs: number,
  offline: boolean,
): Promise<LocalServerStatus> {
  if (offline) return unavailable(kind, probeUrl, baseUrl, "offline mode");
  if (typeof fetchImpl !== "function") {
    return unavailable(kind, probeUrl, baseUrl, "fetch unavailable");
  }
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<LocalServerStatus>((resolve) => {
    timer = setTimeout(() => {
      resolve(unavailable(kind, probeUrl, baseUrl, "timed out"));
      try {
        controller.abort();
      } catch {
        /* ignore */
      }
    }, timeoutMs);
    if (
      typeof timer === "object" &&
      timer !== null &&
      "unref" in timer &&
      typeof timer.unref === "function"
    ) {
      timer.unref();
    }
  });

  const probe = (async (): Promise<LocalServerStatus> => {
    try {
      const res = await fetchImpl(probeUrl, {
        method: "GET",
        signal: controller.signal,
        headers: { accept: "application/json" },
      });
      if (!res.ok) {
        return unavailable(kind, probeUrl, baseUrl, `HTTP ${res.status}`);
      }
      const body = (await res.json()) as {
        models?: Array<{ name?: unknown; model?: unknown }>;
        data?: Array<{ id?: unknown }>;
      };
      const models: string[] = [];
      if (Array.isArray(body.models)) {
        for (const entry of body.models) {
          if (typeof entry?.name === "string") models.push(entry.name);
          else if (typeof entry?.model === "string") models.push(entry.model);
        }
      }
      if (Array.isArray(body.data)) {
        for (const entry of body.data) {
          if (typeof entry?.id === "string") models.push(entry.id);
        }
      }
      const unique = [...new Set(models.filter((m) => m.length > 0))];
      return {
        kind,
        label: kind === "ollama" ? "Ollama" : "LM Studio",
        available: true,
        url: probeUrl,
        baseUrl,
        models: unique,
      };
    } catch (err) {
      const reason =
        err instanceof Error && err.message ? err.message : "not running";
      return unavailable(kind, probeUrl, baseUrl, reason);
    }
  })();

  try {
    return await Promise.race([probe, timedOut]);
  } finally {
    if (timer) clearTimeout(timer);
    try {
      controller.abort();
    } catch {
      /* ignore */
    }
  }
}

/**
 * Probe local Ollama and LM Studio servers. Never throws: any transport error
 * or timeout resolves to `available: false` with an honest reason.
 */
export async function probeLocalServers(
  options: LocalProbeOptions = {},
): Promise<LocalServerPair> {
  const env = options.env ?? process.env;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
  const offline = isOfflineMode(env);
  const ollamaUrls = resolveOllamaUrls(options);
  const lmStudioUrls = resolveLmStudioUrls(options);
  const [ollama, lmstudio] = await Promise.all([
    probeOne(
      "ollama",
      ollamaUrls.probeUrl,
      ollamaUrls.baseUrl,
      fetchImpl,
      timeoutMs,
      offline,
    ),
    probeOne(
      "lmstudio",
      lmStudioUrls.probeUrl,
      lmStudioUrls.baseUrl,
      fetchImpl,
      timeoutMs,
      offline,
    ),
  ]);
  return { ollama, lmstudio };
}

export interface OnboardingState {
  freshHome: boolean;
  dir: string;
  existing: {
    config: boolean;
    keys: boolean;
    credentials: boolean;
    envKey: boolean;
    localEnv: boolean;
  };
  configuredModel?: string;
}

function hasNonEmptyJson(
  path: string,
  exists: (path: string) => boolean = existsSync,
): boolean {
  if (!exists(path)) return false;
  try {
    const raw = readFileSync(path, "utf8").trim();
    if (!raw) return false;
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === "object") {
      return Object.keys(parsed as Record<string, unknown>).length > 0;
    }
    return false;
  } catch {
    // Corrupt file still counts as an existing setup attempt, not fresh.
    return true;
  }
}

export function detectOnboardingState(
  options: {
    home?: string;
    env?: NodeJS.ProcessEnv;
    exists?: (path: string) => boolean;
  } = {},
): OnboardingState {
  const home = options.home ?? homedir();
  const env = options.env ?? process.env;
  const exists = options.exists ?? existsSync;
  const dirghaDir = join(home, ".dirgha");
  const configPath = join(dirghaDir, "config.json");
  const keysPath = join(dirghaDir, "keys.json");
  const credentialsPath = join(dirghaDir, "credentials.json");

  const config = hasNonEmptyJson(configPath, exists);
  const keys = hasNonEmptyJson(keysPath, exists);
  const credentials = hasNonEmptyJson(credentialsPath, exists);
  const envKey = ONBOARDING_ENV_KEYS.some((key) => {
    const value = env[key];
    return typeof value === "string" && value.trim().length > 0;
  });
  const localEnv = ["DIRGHA_OLLAMA_URL", "OLLAMA_URL", "LMSTUDIO_URL", "LM_STUDIO_URL"].some(
    (key) => {
      const value = env[key];
      return typeof value === "string" && value.trim().length > 0;
    },
  );

  let configuredModel: string | undefined;
  if (config) {
    try {
      const parsed = JSON.parse(readFileSync(configPath, "utf8")) as {
        model?: unknown;
      };
      if (typeof parsed.model === "string") configuredModel = parsed.model;
    } catch {
      /* ignore */
    }
  }

  const freshHome = !(config || keys || credentials || envKey || localEnv);
  return {
    freshHome,
    dir: dirghaDir,
    existing: { config, keys, credentials, envKey, localEnv },
    ...(configuredModel ? { configuredModel } : {}),
  };
}

export interface OnboardingPersistPatch {
  model: string;
  provider?: string;
  localBaseUrl?: string;
}

function ensureDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
}

export function persistOnboardingConfig(
  home: string,
  patch: OnboardingPersistPatch,
): void {
  const dir = join(home, ".dirgha");
  ensureDir(dir);
  const path = join(dir, "config.json");
  let current: Record<string, unknown> = {};
  try {
    if (existsSync(path)) {
      current = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    }
  } catch {
    current = {};
  }
  current.model = patch.model;
  if (patch.provider) current.provider = patch.provider;
  if (patch.localBaseUrl) current.localBaseUrl = patch.localBaseUrl;
  writeFileSync(path, `${JSON.stringify(current, null, 2)}\n`, "utf8");
}

export function persistOnboardingKey(
  home: string,
  envVar: string,
  value: string,
  env: NodeJS.ProcessEnv = process.env,
): void {
  const dir = join(home, ".dirgha");
  ensureDir(dir);
  const path = join(dir, "keys.json");
  let store: Record<string, string> = {};
  try {
    if (existsSync(path)) {
      store = JSON.parse(readFileSync(path, "utf8")) as Record<string, string>;
    }
  } catch {
    store = {};
  }
  store[envVar] = value;
  writeFileSync(path, `${JSON.stringify(store, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  env[envVar] = value;
}

export type OnboardingOutcome = "existing" | "launch" | "skip" | "exit";

export interface OnboardingOptions {
  isTTY?: boolean;
  readLine?: (prompt: string) => Promise<string | null>;
  home?: string;
  env?: NodeJS.ProcessEnv;
  write?: (chunk: string) => void;
  probeLocal?: () => Promise<LocalServerPair> | LocalServerPair;
  persistConfig?: (home: string, patch: OnboardingPersistPatch) => void;
  saveKey?: (envVar: string, value: string) => Promise<void> | void;
  /**
   * Override live-catalogue validation of the BYOK default model. Defaults
   * to validating OpenRouter's default against its live `/models` endpoint.
   */
  validateModel?: (
    envVar: string,
    apiKey: string,
    candidate: string,
  ) => Promise<LiveModelValidation> | LiveModelValidation;
}

export interface OnboardingResult {
  outcome: OnboardingOutcome;
  actions: number;
  state: OnboardingState;
  model?: string;
  provider?: string;
  local?: LocalServerPair;
}

async function defaultReadLine(prompt: string): Promise<string | null> {
  const rl = createInterface({ input: stdin, output: stdout });
  stdout.write(prompt);
  return new Promise<string | null>((resolve) => {
    let settled = false;
    const finish = (line: string | null): void => {
      if (settled) return;
      settled = true;
      rl.close();
      resolve(line);
    };
    rl.once("line", (line) => finish(line.trim()));
    rl.once("close", () => finish(null));
  });
}

function formatLocalStatus(server: LocalServerStatus): string {
  if (!server.available) {
    return `  · Local ${server.label}: unavailable (${server.reason ?? "not running"})`;
  }
  const models = server.models.length
    ? server.models.slice(0, 3).join(", ")
    : "no models installed";
  return `  ✓ Local ${server.label}: available (${models})`;
}

/**
 * Interactive first-run wizard. Fully injectable for scripted tests.
 */
export async function runOnboarding(
  options: OnboardingOptions = {},
): Promise<OnboardingResult> {
  const env = options.env ?? process.env;
  const home = options.home ?? homedir();
  const write = options.write ?? ((chunk: string) => stdout.write(chunk));
  if (isCleanMode(env)) {
    // Safe mode starts from built-in defaults: never read or write user
    // onboarding state (and never probe) on behalf of a clean session.
    write(
      `  Clean mode: saved configuration ignored; starting from defaults.\n` +
        `  Use /connect inside the session to pick a provider.\n`,
    );
    return {
      outcome: "existing",
      actions: 0,
      state: {
        freshHome: true,
        dir: join(home, ".dirgha"),
        existing: {
          config: false,
          keys: false,
          credentials: false,
          envKey: false,
          localEnv: false,
        },
      },
    };
  }
  const state = detectOnboardingState({ home, env });

  if (!state.freshHome) {
    const modelHint = state.configuredModel ? ` (${state.configuredModel})` : "";
    write(
      `  Existing configuration detected in ${state.dir}${modelHint} — skipping onboarding.\n` +
        `  Use /connect inside the session to switch providers.\n`,
    );
    return {
      outcome: "existing",
      actions: 0,
      state,
      ...(state.configuredModel ? { model: state.configuredModel } : {}),
    };
  }

  const isTTY = options.isTTY ?? Boolean(stdin.isTTY);
  if (!isTTY) {
    write(
      `  No provider configured.\n` +
        `  Non-interactive setup:\n` +
        `    dirgha keys set <ENV_VAR> <key>   (or export a provider API key)\n` +
        `    dirgha setup                      (guided wizard)\n` +
        `    dirgha -m ollama/<model>          (local Ollama)\n`,
    );
    return { outcome: "exit", actions: 0, state };
  }

  write(`\n  ◆  DIRGHA CODE\n  Local-first · BYOK or local models · No mandatory proxy\n\n`);

  let local: LocalServerPair;
  if (isOfflineMode(env)) {
    local = {
      ollama: unavailable(
        "ollama",
        "offline",
        "offline",
        "offline mode",
      ),
      lmstudio: unavailable(
        "lmstudio",
        "offline",
        "offline",
        "offline mode",
      ),
    };
  } else {
    try {
      local = await (
        options.probeLocal ??
        (() => probeLocalServers({ env }))
      )();
    } catch {
      local = {
        ollama: unavailable("ollama", "unknown", "unknown", "probe failed"),
        lmstudio: unavailable("lmstudio", "unknown", "unknown", "probe failed"),
      };
    }
  }

  write(`${formatLocalStatus(local.ollama)}\n`);
  write(`${formatLocalStatus(local.lmstudio)}\n\n`);

  type ChoiceAction = "ollama" | "lmstudio" | "byok" | "skip";
  interface Choice {
    key: string;
    action: ChoiceAction;
    label: string;
  }
  const choices: Choice[] = [];
  let next = 1;
  const ollamaModel = local.ollama.available ? local.ollama.models[0] : undefined;
  const lmStudioModel = local.lmstudio.available
    ? local.lmstudio.models[0]
    : undefined;
  if (ollamaModel) {
    choices.push({
      key: String(next++),
      action: "ollama",
      label: `Use local Ollama (${ollamaModel})`,
    });
  }
  if (lmStudioModel) {
    choices.push({
      key: String(next++),
      action: "lmstudio",
      label: `Use local LM Studio (${lmStudioModel})`,
    });
  }
  choices.push({
    key: String(next++),
    action: "byok",
    label: "Connect a cloud provider (paste API key)",
  });
  choices.push({
    key: String(next++),
    action: "skip",
    label: "Skip for now",
  });

  for (const choice of choices) {
    write(`  [${choice.key}] ${choice.label}\n`);
  }
  write(
    `\n  Paste a provider API key directly, pick a number, or press ${choices.find((c) => c.action === "skip")?.key ?? "s"} to skip:\n`,
  );

  const read = options.readLine ?? defaultReadLine;
  const persistConfig = options.persistConfig ?? persistOnboardingConfig;
  const saveKey =
    options.saveKey ??
    ((envVar: string, value: string) =>
      persistOnboardingKey(home, envVar, value, env));

  const first = await read("  > ");
  if (first === null) {
    write(
      `\n  Input closed. Run dirgha setup when you are ready to configure a provider.\n\n`,
    );
    return { outcome: "exit", actions: 1, state, local };
  }
  let actions = 1;
  const input = first.trim();
  const lower = input.toLowerCase();
  const chosen = choices.find((c) => c.key === lower);
  let action: ChoiceAction | "key" | undefined = chosen?.action;

  if (!action) {
    if (lower === "s" || lower === "skip") action = "skip";
    else if (lower === "o" || lower === "ollama") action = "ollama";
    else if (lower === "lmstudio" || lower === "lm-studio" || lower === "l") {
      action = "lmstudio";
    } else if (lower === "k" || lower === "key" || lower === "byok") {
      action = "byok";
    } else if (/^\d+$/.test(input)) {
      write(
        `\n  Invalid selection. Choose a listed option or paste an API key.\n\n`,
      );
      return { outcome: "exit", actions, state, local };
    } else {
      // Direct key paste.
      action = "key";
    }
  }

  if (action === "skip") {
    write(
      `\n  Skipped. Add a key later with /keys set or /connect, or run dirgha setup.\n\n`,
    );
    return { outcome: "skip", actions, state, local };
  }

  if (action === "ollama") {
    if (!ollamaModel) {
      write(
        `\n  Local Ollama is not available. Start Ollama or choose another option.\n\n`,
      );
      return { outcome: "exit", actions, state, local };
    }
    const model = `ollama/${ollamaModel}`;
    try {
      persistConfig(home, { model, provider: "ollama" });
    } catch {
      write(`\n  Could not write ~/.dirgha/config.json. Check permissions.\n\n`);
      return { outcome: "exit", actions, state, local };
    }
    write(`\n  Local Ollama selected — model set to ${model}.\n\n`);
    return { outcome: "launch", actions, state, model, provider: "ollama", local };
  }

  if (action === "lmstudio") {
    if (!lmStudioModel) {
      write(
        `\n  Local LM Studio is not available. Start LM Studio or choose another option.\n\n`,
      );
      return { outcome: "exit", actions, state, local };
    }
    const model = `llamacpp/${lmStudioModel}`;
    const baseUrl = local.lmstudio.baseUrl;
    try {
      persistConfig(home, {
        model,
        provider: "lmstudio",
        localBaseUrl: baseUrl,
      });
    } catch {
      write(`\n  Could not write ~/.dirgha/config.json. Check permissions.\n\n`);
      return { outcome: "exit", actions, state, local };
    }
    env.LLAMACPP_URL = baseUrl;
    write(
      `\n  Local LM Studio selected — model set to ${model} (endpoint ${baseUrl}).\n\n`,
    );
    return {
      outcome: "launch",
      actions,
      state,
      model,
      provider: "lmstudio",
      local,
    };
  }

  // BYOK: either we already have the pasted key, or prompt for it.
  let key = input;
  if (action === "byok") {
    const keyInput = await read("  Paste API key: ");
    if (keyInput === null) {
      write(`\n  Input closed. Run dirgha setup when you are ready.\n\n`);
      return { outcome: "exit", actions: actions + 1, state, local };
    }
    actions++;
    key = keyInput.trim();
  }
  if (key.length < 6 || /\s/.test(key)) {
    write(
      `\n  Invalid API key. Keys need at least 6 characters and no whitespace.\n\n`,
    );
    return { outcome: "exit", actions, state, local };
  }
  const envVar = detectProviderFromKey(key);
  const staticDefault = PROVIDER_DEFAULTS[envVar] ?? "auto";
  let model = staticDefault;
  let validationNote = "";
  if (envVar === "OPENROUTER_API_KEY") {
    const validate =
      options.validateModel ??
      ((_envVar: string, apiKey: string, candidate: string) =>
        validateOpenRouterDefault({ candidate, apiKey, env }));
    try {
      const result = await validate(envVar, key, staticDefault);
      if (result.model) model = result.model;
      if (result.adjusted) {
        validationNote = ` (validated against the live OpenRouter catalogue; ${staticDefault} is no longer available)`;
      } else if (result.validated) {
        validationNote = " (validated against the live OpenRouter catalogue)";
      }
    } catch {
      /* keep the static default when validation fails */
    }
  }
  try {
    await saveKey(envVar, key);
    persistConfig(home, { model, provider: "byok" });
  } catch {
    write(
      `\n  Could not save the key or config. Check ~/.dirgha permissions.\n\n`,
    );
    return { outcome: "exit", actions, state, local };
  }
  write(
    `\n  Key saved as ${envVar}. Default model set to ${model}${validationNote}.\n\n`,
  );
  return { outcome: "launch", actions, state, model, provider: "byok", local };
}
