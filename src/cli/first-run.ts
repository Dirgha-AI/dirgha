/**
 * First-run detection and interactive key setup.
 *
 * If no API key is found, shows an interactive wizard that lets the user
 * paste a key immediately (no restart needed), start with a local Ollama
 * model, or run the zero-key `dirgha demo` proof. After saving, it returns
 * `"launch"` so the caller can continue straight into the interactive
 * session / TUI with a reliable default model for the detected provider.
 *
 * Also detects: OpenRouter, NVIDIA, DeepSeek, and other provider env vars.
 * Local Ollama detection is best-effort and never blocks for more than
 * 400 ms.
 */

import { join } from "node:path";
import { homedir } from "node:os";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { stdout, stdin } from "node:process";
import { createInterface } from "node:readline";
import { saveKey, hydrateEnvFromKeyStore } from "../auth/keystore.js";
import { defaultTheme, style } from "../tui/theme.js";

const ENV_KEYS = [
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

const KEYSTORE_PATH = join(homedir(), ".dirgha", "keys.json");
const CONFIG_PATH = join(homedir(), ".dirgha", "config.json");

const OLLAMA_DEFAULT_URL = "http://127.0.0.1:11434/api/tags";
const OLLAMA_PROBE_TIMEOUT_MS = 400;

// Provider-specific reliable default models. Every id below is an active
// entry in `src/intelligence/prices.ts` — no speculative `gpt-5-*` ids.
export const PROVIDER_DEFAULTS: Record<string, string> = {
  NVIDIA_API_KEY: "moonshotai/kimi-k2.6",
  OPENROUTER_API_KEY: "qwen/qwen3-coder:free",
  DEEPSEEK_API_KEY: "deepseek-v4-pro",
  ANTHROPIC_API_KEY: "claude-sonnet-4-6",
  OPENAI_API_KEY: "gpt-4o-mini",
  GEMINI_API_KEY: "gemini-2.5-flash",
  FIREWORKS_API_KEY: "accounts/fireworks/models/kimi-k2p5",
  GROQ_API_KEY: "groq/llama-3.3-70b-versatile",
  MISTRAL_API_KEY: "mistral/mistral-large-latest",
  COHERE_API_KEY: "cohere/command-a-03-2025",
  CEREBRAS_API_KEY: "cerebras/qwen-3-coder-480b",
  PERPLEXITY_API_KEY: "perplexity/sonar",
  XAI_API_KEY: "grok-4",
  ZAI_API_KEY: "zai/glm-4.6",
};

function writeConfigModel(model: string): void {
  try {
    let config: Record<string, unknown> = {};
    if (existsSync(CONFIG_PATH)) {
      config = JSON.parse(readFileSync(CONFIG_PATH, "utf8")) as Record<
        string,
        unknown
      >;
    }
    config.model = model;
    mkdirSync(join(homedir(), ".dirgha"), { recursive: true });
    writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2));
  } catch {
    // A failed config write must never turn a valid key into a crash.
  }
}

function setDefaultModel(envVar: string): void {
  const model = PROVIDER_DEFAULTS[envVar];
  if (model) writeConfigModel(model);
}

function configUsesLocalModel(): boolean {
  try {
    if (!existsSync(CONFIG_PATH)) return false;
    const config = JSON.parse(readFileSync(CONFIG_PATH, "utf8")) as {
      model?: unknown;
    };
    return (
      typeof config.model === "string" &&
      /^(ollama|llamacpp|cluster|local)\//.test(config.model)
    );
  } catch {
    return false;
  }
}

/**
 * Actionable recovery shown when a first prompt reaches a provider before any
 * key exists. The interactive wizard covers a bare `dirgha`; this hint covers
 * the one-shot path (`dirgha "prompt" --print`, piped prompts) that cannot ask
 * questions. It intentionally contains no provider-specific or secret data.
 */
export function firstRunHint(): string {
  return [
    "",
    "New to Dirgha?",
    "  dirgha setup    Guided setup: choose a provider or local Ollama",
    "  dirgha demo     Zero-key proof: 7/7 checks, no account",
  ].join("\n");
}

export function checkFirstRun(): boolean {
  if (existsSync(KEYSTORE_PATH)) {
    try {
      const raw = readFileSync(KEYSTORE_PATH, "utf8");
      if (raw.trim()) {
        const parsed = JSON.parse(raw) as Record<string, string>;
        const hasEntry = Object.values(parsed).some(
          (v) => typeof v === "string" && v.trim().length > 0,
        );
        if (hasEntry) return false;
      }
    } catch {
      // corrupt keys.json — treat as first run
    }
  }

  for (const key of ENV_KEYS) {
    const val = process.env[key];
    if (val && val.trim().length > 0) return false;
  }

  // A configured local endpoint (or a previously chosen local model) is a
  // valid zero-key start path — don't block the user with the BYOK wizard.
  for (const key of ["DIRGHA_OLLAMA_URL", "OLLAMA_URL"] as const) {
    const val = process.env[key];
    if (val && val.trim().length > 0) return false;
  }
  if (configUsesLocalModel()) return false;

  return true;
}

/**
 * Ordered key-prefix rules. Order matters: `sk-or-v1`, `sk-ant`,
 * `sk-proj` and `sk-deepseek` must be checked before the generic `sk-`.
 * A plain object would rely on iteration order; an array makes the
 * precedence explicit and testable.
 */
export type KeyPrefixRule = readonly [
  prefix: string,
  envVar: string,
  label: string,
  url: string,
];

export const ORDERED_KEY_PREFIXES: ReadonlyArray<KeyPrefixRule> = [
  ["gsk_", "GROQ_API_KEY", "Groq", "https://console.groq.com/keys"],
  ["AIza", "GEMINI_API_KEY", "Gemini", "https://aistudio.google.com/apikey"],
  ["sk-or-v1", "OPENROUTER_API_KEY", "OpenRouter", "https://openrouter.ai/keys"],
  ["sk-ant", "ANTHROPIC_API_KEY", "Anthropic", "https://console.anthropic.com"],
  ["nvapi-", "NVIDIA_API_KEY", "NVIDIA", "https://build.nvidia.com/settings/api-keys"],
  ["sk-proj-", "OPENAI_API_KEY", "OpenAI", "https://platform.openai.com/api-keys"],
  ["sk-deepseek-", "DEEPSEEK_API_KEY", "DeepSeek", "https://platform.deepseek.com"],
  ["fw_", "FIREWORKS_API_KEY", "Fireworks", "https://fireworks.ai/account/api-keys"],
  ["mLzHL", "MISTRAL_API_KEY", "Mistral", "https://console.mistral.ai/api-keys"],
  ["coa-", "COHERE_API_KEY", "Cohere", "https://dashboard.cohere.com/api-keys"],
  // Generic OpenAI last — every more specific `sk-` prefix is above it.
  ["sk-", "OPENAI_API_KEY", "OpenAI", "https://platform.openai.com/api-keys"],
];

export function detectProviderFromKey(key: string): string {
  const trimmed = key.trim();
  for (const [prefix, envVar] of ORDERED_KEY_PREFIXES) {
    if (trimmed.startsWith(prefix)) return envVar;
  }
  return "OPENROUTER_API_KEY"; // default fallback
}

export interface OllamaProbeResult {
  running: boolean;
  models: string[];
}

export interface OllamaProbeOptions {
  /** Override the endpoint. Defaults to DIRGHA_OLLAMA_URL, then OLLAMA_URL. */
  url?: string;
  /** Hard timeout in milliseconds. Default 400 ms. */
  timeoutMs?: number;
  /** Injectable fetch for tests. Defaults to globalThis.fetch. */
  fetchImpl?: typeof fetch;
}

function resolveOllamaUrl(url?: string): string {
  const raw =
    url ??
    (process.env.DIRGHA_OLLAMA_URL?.trim() ||
      process.env.OLLAMA_URL?.trim() ||
      OLLAMA_DEFAULT_URL);
  const trimmed = (raw || OLLAMA_DEFAULT_URL).replace(/\/+$/, "");
  return /\/api\/tags$/.test(trimmed) ? trimmed : `${trimmed}/api/tags`;
}

/**
 * Best-effort local Ollama probe. Resolves to `{ running: false, models: [] }`
 * on any failure and is guaranteed to settle within `timeoutMs` (400 ms by
 * default) even if the injected fetch ignores its abort signal.
 */
export async function probeLocalOllama(
  timeoutMsOrOptions: number | OllamaProbeOptions = OLLAMA_PROBE_TIMEOUT_MS,
  overrides: OllamaProbeOptions = {},
): Promise<OllamaProbeResult> {
  const options =
    typeof timeoutMsOrOptions === "number"
      ? { ...overrides, timeoutMs: timeoutMsOrOptions }
      : timeoutMsOrOptions;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  if (typeof fetchImpl !== "function") {
    return { running: false, models: [] };
  }

  const timeoutMs = options.timeoutMs ?? OLLAMA_PROBE_TIMEOUT_MS;
  const url = resolveOllamaUrl(options.url);
  const controller = new AbortController();

  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<OllamaProbeResult>((resolve) => {
    timer = setTimeout(() => {
      resolve({ running: false, models: [] });
      // Abort after resolving so a real fetch doesn't linger.
      try {
        controller.abort();
      } catch {
        // ignore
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

  const probe = (async (): Promise<OllamaProbeResult> => {
    try {
      const response = await fetchImpl(url, {
        signal: controller.signal,
        headers: { accept: "application/json" },
      });
      if (!response.ok) return { running: false, models: [] };
      const body = (await response.json()) as {
        models?: Array<{ name?: unknown; model?: unknown }>;
      };
      const models = Array.isArray(body.models)
        ? body.models
            .map((entry) =>
              typeof entry?.name === "string"
                ? entry.name
                : typeof entry?.model === "string"
                  ? entry.model
                  : "",
            )
            .filter((name) => name.length > 0)
        : [];
      return { running: true, models };
    } catch {
      return { running: false, models: [] };
    }
  })();

  try {
    return await Promise.race([probe, timedOut]);
  } finally {
    if (timer) clearTimeout(timer);
    try {
      controller.abort();
    } catch {
      // ignore
    }
  }
}

export type FirstRunOutcome = "launch" | "demo" | "desktop" | "exit";

export interface FirstRunWizardOptions {
  /** Override TTY detection (tests / embedders). */
  isTTY?: boolean;
  /** Override single-line input. Return null when the input stream reaches EOF. */
  readLine?: (prompt: string) => Promise<string | null>;
  /** Override local Ollama detection. */
  probeOllama?: () => Promise<OllamaProbeResult>;
  /** Override the zero-key demo. Returns a process exit code. */
  runDemo?: () => Promise<number>;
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

interface WizardChoice {
  key: string;
  action: "ollama" | "demo" | "desktop" | "key" | "skip";
  label: string;
}

/**
 * First-run wizard. Returns `"launch"` to continue into the TUI/REPL,
 * `"desktop"` to dispatch to desktop, `"demo"` after the zero-key proof,
 * or `"exit"` when setup was skipped/failed.
 *
 * Non-TTY runs never prompt: they print non-interactive instructions and
 * return `"exit"`, preserving CI and piped-stdin behaviour.
 */
export async function showWelcomeWizard(
  options: FirstRunWizardOptions = {},
): Promise<FirstRunOutcome> {
  const T = defaultTheme;
  const bold = (s: string): string => style(T.accent, s);
  const accent = (s: string): string => style(T.accent, s);
  const success = (s: string): string => style(T.success, s);
  const warning = (s: string): string => style(T.warning, s);
  const muted = (s: string): string => style(T.muted, s);

  const isTTY = options.isTTY ?? Boolean(stdin.isTTY);
  if (!isTTY) {
    stdout.write(`\n  ${bold("◆  DIRGHA CODE")}\n`);
    stdout.write(`  Local-first · BYOK or offline Ollama · No mandatory proxy\n\n`);
    const ollama = await (options.probeOllama ?? (() => probeLocalOllama()))().catch(() => ({ running: false, models: [] }));
    if (ollama.running && ollama.models[0]) stdout.write(`  Local Ollama available: ${ollama.models[0]}\n`);
    stdout.write(`  No API key configured.\n`);
    stdout.write(
      `  Set one non-interactively: ${accent("dirgha keys set <PROVIDER> <key>")}\n`,
    );
    stdout.write(`  Or run the zero-key proof:  ${accent("dirgha demo")}\n\n`);
    return "exit";
  }

  stdout.write(`\n`);
  stdout.write(`  ${bold("◆  DIRGHA CODE")}\n`);
  stdout.write(
    `  ${muted("Local-first · BYOK or offline Ollama · No mandatory proxy")}\n`,
  );
  stdout.write(`\n`);
  stdout.write(
    `  ${bold("Welcome!")} Pick a way to start, or paste an API key directly.\n`,
  );
  stdout.write(`\n`);

  let ollama: OllamaProbeResult = { running: false, models: [] };
  try {
    ollama = await (options.probeOllama ?? (() => probeLocalOllama()))();
  } catch {
    // Probe failure is never fatal — fall through to key paste.
  }
  const ollamaModel = ollama.running ? ollama.models[0] : undefined;

  const choices: WizardChoice[] = [];
  let next = 1;
  if (ollamaModel) {
    choices.push({
      key: String(next++),
      action: "ollama",
      label: `Use local Ollama (${ollamaModel})`,
    });
  }
  choices.push({
    key: String(next++),
    action: "demo",
    label: "Run the zero-key demo (no key needed)",
  });
  choices.push({
    key: String(next++),
    action: "key",
    label: "Paste an API key",
  });
  choices.push({
    key: String(next++),
    action: "desktop",
    label: "Open the desktop UI",
  });
  choices.push({
    key: String(next++),
    action: "skip",
    label: "Skip and add a key later (/keys set)",
  });

  for (const choice of choices) {
    stdout.write(`  ${accent(`[${choice.key}]`)} ${choice.label}\n`);
  }
  stdout.write(`\n`);
  stdout.write(`  ${accent("Get a key from any provider:")}\n`);
  stdout.write(
    `  ${success("OpenRouter")} (200+ models): ${accent("https://openrouter.ai/keys")}\n`,
  );
  stdout.write(
    `  ${success("NVIDIA")} (free tier):       ${accent("https://build.nvidia.com")}\n`,
  );
  stdout.write(
    `  ${success("DeepSeek")} (cheap + fast):    ${accent("https://platform.deepseek.com")}\n`,
  );
  stdout.write(`\n`);
  stdout.write(
    `  Paste a key (${muted("sk-or-v1-…")}, ${muted("sk-ant-…")}, ${muted("nvapi-…")}, ${muted("AIza…")}, ${muted("sk-…")}),\n` +
      `  choose a number, press ${accent("Enter")} / ${accent("d")} for demo, ${accent("u")} for desktop, or ${accent("s")} to skip:\n`,
  );

  const read = options.readLine ?? defaultReadLine;
  const firstInput = await read(`  > `);
  if (firstInput === null) {
    stdout.write(
      `\n  ${warning("Input closed.")} Run ${accent("dirgha setup")} when you are ready to configure a provider.\n\n`,
    );
    return "exit";
  }
  let input = firstInput.trim();
  const lower = input.toLowerCase();

  const chosen = choices.find((choice) => choice.key === lower);
  let action =
    chosen?.action ??
    (lower === "o" || lower === "ollama"
      ? "ollama"
      : lower === "" || lower === "d" || lower === "demo"
        ? "demo"
        : lower === "u" || lower === "desktop" || lower === "ui"
          ? "desktop"
          : lower === "s" || lower === "skip"
            ? "skip"
            : undefined);
  if (action === "key") {
    const keyInput = await read(`  Paste API key: `);
    if (keyInput === null) {
      stdout.write(
        `\n  ${warning("Input closed.")} Run ${accent("dirgha setup")} when you are ready to configure a provider.\n\n`,
      );
      return "exit";
    }
    input = keyInput.trim();
    action = undefined;
  }

  if (action === undefined && /^\d+$/.test(input)) {
    stdout.write(
      `\n  ${warning("Invalid selection.")} Choose a listed option or paste an API key, then rerun ${accent("dirgha setup")}.\n\n`,
    );
    return "exit";
  }

  if (action === "ollama") {
    if (!ollamaModel) {
      stdout.write(
        `\n  ${warning("Ollama is not running on this machine.")} Install it from ${accent("https://ollama.com")}, then rerun.\n\n`,
      );
      return "exit";
    }
    writeConfigModel(`ollama/${ollamaModel}`);
    stdout.write(`\n  ${success("Local Ollama selected")} — ${accent(ollamaModel)}.\n`);
    stdout.write(`  No API key needed. Starting dirgha…\n\n`);
    return "launch";
  }

  if (action === "skip") {
    stdout.write(
      `\n  ${warning("Skipped.")} Add a key later with ${success("/keys set")}, or run ${accent("dirgha demo")}.\n\n`,
    );
    return "exit";
  }

  if (action === "desktop") {
    stdout.write(`\n  ${success("Opening the desktop UI…")}\n\n`);
    return "desktop";
  }

  if (action === "demo") {
    stdout.write(`\n  ${accent("Running the zero-key proof…")}\n\n`);
    try {
      const runDemo =
        options.runDemo ??
        (async () => {
          const { demoSubcommand } = await import("./subcommands/demo.js");
          return demoSubcommand.run([], { cwd: process.cwd() });
        });
      const code = await runDemo();
      stdout.write(
        `\n  ${muted("The demo needs no key. Add one whenever you are ready with /keys set.")}\n\n`,
      );
      return code === 0 ? "demo" : "exit";
    } catch {
      stdout.write(
        `\n  ${warning("Demo failed.")} Run ${accent("dirgha demo")} to retry, or rerun ${accent("dirgha setup")}.\n\n`,
      );
      return "exit";
    }
  }

  if (input.length < 6 || /\s/.test(input)) {
    stdout.write(
      `\n  ${warning("Invalid API key.")} Keys must have at least 6 characters and no whitespace. Rerun ${accent("dirgha setup")} to try again.\n\n`,
    );
    return "exit";
  }

  const envVar = detectProviderFromKey(input);
  try {
    await saveKey(envVar, input);
  } catch {
    stdout.write(
      `\n  ${warning("Could not save the key.")} Check ~/.dirgha/keys.json permissions, then retry with ${accent("dirgha setup")} or ${accent("dirgha keys set <PROVIDER> <key>")}.\n\n`,
    );
    return "exit";
  }
  setDefaultModel(envVar);
  try {
    await hydrateEnvFromKeyStore();
  } catch {
    stdout.write(
      `\n  ${warning("Key saved, but could not be loaded for this session.")} Run ${accent("dirgha")} again; if the problem persists, check ~/.dirgha/keys.json permissions.\n\n`,
    );
    return "exit";
  }

  const modelName = PROVIDER_DEFAULTS[envVar] || "configured";
  stdout.write(`\n  ${success("Key saved")} as ${bold(envVar)}.\n`);
  stdout.write(`  Default model set to ${accent(modelName)}.\n`);
  stdout.write(
    `  Type ${success("/model <name>")} to change it anytime. Starting dirgha…\n\n`,
  );
  return "launch";
}
