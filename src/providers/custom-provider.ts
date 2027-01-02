import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { randomBytes } from "node:crypto";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { AgentEvent } from "../kernel/types.js";
import type { Provider, StreamRequest } from "./iface.js";
import { ProviderError } from "./iface.js";
import { streamChatCompletions } from "./openai-compat.js";

/** Provider ids served by the built-in registry (shared config overrides them). */
export const BUILTIN_PROVIDER_IDS: readonly string[] = [
  "anthropic", "openai", "gemini", "openrouter", "nvidia", "ollama", "llamacpp", "vllm",
  "fireworks", "deepseek", "mistral", "cohere", "cerebras", "together", "perplexity",
  "xai", "groq", "zai", "machine1", "cluster", "dirgha", "custom",
];

/**
 * Conventional API-key environment variable and default host of each built-in
 * provider. The variable is only used when the entry talks to that host: a key
 * issued for api.openai.com must never be sent to a corporate proxy (and the
 * proxy's key must never be sent to api.openai.com).
 */
const BUILTIN_ENV_KEYS: Record<string, { env: string; host: string }> = {
  nvidia: { env: "NVIDIA_API_KEY", host: "integrate.api.nvidia.com" },
  openai: { env: "OPENAI_API_KEY", host: "api.openai.com" },
  openrouter: { env: "OPENROUTER_API_KEY", host: "openrouter.ai" },
  anthropic: { env: "ANTHROPIC_API_KEY", host: "api.anthropic.com" },
  gemini: { env: "GEMINI_API_KEY", host: "generativelanguage.googleapis.com" },
  deepseek: { env: "DEEPSEEK_API_KEY", host: "api.deepseek.com" },
  fireworks: { env: "FIREWORKS_API_KEY", host: "api.fireworks.ai" },
  mistral: { env: "MISTRAL_API_KEY", host: "api.mistral.ai" },
  cohere: { env: "COHERE_API_KEY", host: "api.cohere.com" },
  cerebras: { env: "CEREBRAS_API_KEY", host: "api.cerebras.ai" },
  together: { env: "TOGETHER_API_KEY", host: "api.together.xyz" },
  perplexity: { env: "PERPLEXITY_API_KEY", host: "api.perplexity.ai" },
  xai: { env: "XAI_API_KEY", host: "api.x.ai" },
  groq: { env: "GROQ_API_KEY", host: "api.groq.com" },
  zai: { env: "ZAI_API_KEY", host: "api.z.ai" },
};

/** Adapters/protocols that speak the OpenAI chat-completions wire format. */
const OPENAI_COMPATIBLE = new Set([
  "", "auto", "custom", "openai", "openai_compat", "openai-compatible",
  "openai_compatible", "chat_completions",
]);

/** Configuration entry loaded from the shared ~/.dirgha/providers.json file */
export interface CustomProviderEntry {
  id: string;
  label: string;
  baseUrl: string;
  apiKey?: string;
  apiKeyEnv?: string;
  defaultModel?: string;
  models?: string[];
  supportsTools?: boolean;
  supportsThinking?: boolean;
  timeoutMs?: number;
  stallTimeoutMs?: number;
  template?: string;
  adapter?: string;
  protocol?: string;
  auth?: string;
  compat?: Record<string, unknown>;
  extraHeaders?: Record<string, string>;
  modelCatalog?: string;
  manualModels?: Array<string | Record<string, unknown>>;
  enabled?: boolean;
}

/** Raised when the shared provider file exists but cannot be parsed. */
export class ProviderConfigError extends Error {
  constructor(
    message: string,
    readonly path: string,
  ) {
    super(message);
    this.name = "ProviderConfigError";
  }
}

export function providersConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.DIRGHA_PROVIDER_CONFIG?.trim();
  return override || join(homedir(), ".dirgha", "providers.json");
}

function normalizeEntry(raw: unknown): CustomProviderEntry | null {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
  const source = raw as Record<string, unknown>;
  if (typeof source.id !== "string" || !source.id.trim()) return null;
  const entry = { ...source } as unknown as CustomProviderEntry;
  entry.id = source.id.trim();
  entry.label = typeof source.label === "string" && source.label ? source.label : entry.id;
  entry.baseUrl = (typeof source.baseUrl === "string" && source.baseUrl) || (typeof source.apiBase === "string" && source.apiBase) || "";
  return entry;
}

function parseProviderFile(path: string): CustomProviderEntry[] {
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw new ProviderConfigError(`cannot read provider config ${path}: ${(error as Error).message}`, path);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch (error) {
    throw new ProviderConfigError(
      `provider config ${path} is not valid JSON (${(error as Error).message}); refusing to replace it`,
      path,
    );
  }
  const list = Array.isArray(parsed)
    ? parsed
    : parsed !== null &&
        typeof parsed === "object" &&
        Array.isArray((parsed as { connections?: unknown }).connections)
      ? (parsed as { connections: unknown[] }).connections
      : null;
  if (list === null) {
    throw new ProviderConfigError(`provider config ${path} is not a list of connections; refusing to replace it`, path);
  }
  const byId = new Map<string, CustomProviderEntry>();
  for (const item of list) {
    const entry = normalizeEntry(item);
    if (entry) byId.set(entry.id, entry);
  }
  return [...byId.values()];
}

/**
 * Read the shared provider file (legacy array or `{version, connections}`).
 * Tolerant reader: a missing or unreadable file yields no entries.
 */
export function readProviderEntries(path: string = providersConfigPath()): CustomProviderEntry[] {
  try {
    return parseProviderFile(path);
  } catch {
    return [];
  }
}

/** Strict reader for writers: throws `ProviderConfigError` instead of `[]`. */
export function readProviderEntriesStrict(path: string = providersConfigPath()): CustomProviderEntry[] {
  return parseProviderFile(path);
}

/** True when an entry is enabled (missing `enabled` means enabled). */
export function isEntryEnabled(entry: CustomProviderEntry): boolean {
  return entry.enabled !== false;
}

/**
 * True when the entry speaks the OpenAI chat-completions protocol. Native
 * adapters (for example `adapter: "anthropic"`) must never be driven through
 * the OpenAI-compatible transport.
 */
export function isOpenAiCompatibleEntry(entry: CustomProviderEntry): boolean {
  const adapter = (entry.adapter ?? entry.template ?? "").trim().toLowerCase();
  const protocol = (entry.protocol ?? "").trim().toLowerCase();
  return OPENAI_COMPATIBLE.has(adapter) && OPENAI_COMPATIBLE.has(protocol);
}

/** Atomically write the shared provider file (0600; it can hold API keys). */
export function writeProviderEntries(
  entries: CustomProviderEntry[],
  path: string = providersConfigPath(),
): void {
  // A file we cannot parse must never be replaced: a trailing comma would
  // otherwise delete every saved connection.
  if (existsSync(path)) parseProviderFile(path);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
  try {
    writeFileSync(tmp, `${JSON.stringify(entries, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    try { chmodSync(tmp, 0o600); } catch { /* non-POSIX */ }
    renameSync(tmp, path);
  } catch (error) {
    try { unlinkSync(tmp); } catch { /* ignore cleanup failure */ }
    throw error;
  }
}

export function upsertProviderEntry(
  entry: CustomProviderEntry,
  path: string = providersConfigPath(),
): CustomProviderEntry[] {
  const current = readProviderEntriesStrict(path);
  const existing = current.find((item) => item.id === entry.id);
  const patch = Object.fromEntries(Object.entries(entry).filter(([, value]) => value !== undefined)) as Partial<CustomProviderEntry>;
  const merged: CustomProviderEntry = { ...existing, ...patch } as CustomProviderEntry;
  // Never persist a key that the environment already supplies.
  const envKey = environmentCredential(merged, process.env);
  if (merged.apiKey && envKey && merged.apiKey.trim() === envKey) delete merged.apiKey;
  const next = [...current.filter((item) => item.id !== entry.id), merged];
  writeProviderEntries(next, path);
  return next;
}

function envCredential(env: NodeJS.ProcessEnv, name: string | undefined): string | undefined {
  const key = name?.trim();
  if (!key) return undefined;
  const value = env[key];
  return value && value.trim().length > 0 ? value.trim() : undefined;
}

function entryTalksToHost(entry: CustomProviderEntry, host: string): boolean {
  const base = entry.baseUrl?.trim();
  if (!base) return true;
  try {
    const hostname = new URL(base).hostname.toLowerCase();
    return hostname === host || hostname.endsWith(`.${host}`);
  } catch {
    return false;
  }
}

/** Environment variables that may carry this entry's credential, in order. */
function credentialEnvNames(entry: CustomProviderEntry): string[] {
  const names: string[] = [];
  const explicit = entry.apiKeyEnv?.trim();
  if (explicit) names.push(explicit);
  const safeId = entry.id.toUpperCase().replace(/[^A-Z0-9]/g, "_");
  names.push(`CUSTOM_${safeId}_API_KEY`);
  const builtin = BUILTIN_ENV_KEYS[entry.id];
  if (builtin && entryTalksToHost(entry, builtin.host)) names.push(builtin.env);
  return names;
}

/** A live environment variable always beats a key saved in the file. */
function environmentCredential(
  entry: CustomProviderEntry,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  for (const name of credentialEnvNames(entry)) {
    const value = envCredential(env, name);
    if (value) return value;
  }
  return undefined;
}

/** Enabled shared entry for a provider id, if any. */
export function sharedProviderEntry(providerId: string, path: string = providersConfigPath()): CustomProviderEntry | undefined {
  return readProviderEntries(path).find((item) => item.id === providerId && isEntryEnabled(item));
}

/**
 * Resolve a provider credential from the shared file without logging it.
 * A live environment variable beats a saved key, so rotating a key takes
 * effect on the next request.
 */
export function sharedProviderCredential(
  providerId: string,
  path: string = providersConfigPath(),
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const entry = sharedProviderEntry(providerId, path);
  if (!entry) return undefined;
  return environmentCredential(entry, env) ?? (entry.apiKey?.trim() || undefined);
}

/** Runtime provider that talks to any OpenAI‑compatible server */
export class CustomProvider implements Provider {
  readonly id: string;
  readonly entry: CustomProviderEntry;

  constructor(entry: CustomProviderEntry) {
    this.entry = entry;
    this.id = entry.id;
  }

  /**
   * Apply a registry-level default timeout when the entry itself does not
   * set one, so `--provider-timeout-ms` reaches user-defined providers too.
   */
  withDefaultTimeout(timeoutMs: number | undefined): CustomProvider {
    if (timeoutMs === undefined || this.entry.timeoutMs !== undefined) return this;
    return new CustomProvider({ ...this.entry, timeoutMs });
  }

  supportsTools(): boolean {
    return this.entry.supportsTools ?? true;
  }

  supportsThinking(): boolean {
    return this.entry.supportsThinking ?? false;
  }

  async *stream(req: StreamRequest): AsyncIterable<AgentEvent> {
    // Escape regex metacharacters in the provider id to avoid injection
    const escapedId = this.id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const stripped = req.model.replace(new RegExp(`^${escapedId}/`), "");
    const model =
      stripped === this.id || stripped.length === 0
        ? (this.entry.defaultModel ?? "")
        : stripped;
    if (!model) {
      throw new ProviderError(
        `no model for custom provider "${this.id}": use ${this.id}/<model> or set CUSTOM_MODEL`,
        this.id,
      );
    }

    // A live env var beats a saved key so key rotation takes effect.
    const apiKey =
      environmentCredential(this.entry, process.env) ?? this.entry.apiKey?.trim() ?? "";

    const endpoint = `${this.entry.baseUrl.replace(/\/+$/, "")}/chat/completions`;
    const timeoutMs = this.entry.timeoutMs ?? 90_000;
    const stallTimeoutMs = this.entry.stallTimeoutMs ?? 90_000;

    yield* streamChatCompletions({
      providerName: this.id,
      endpoint,
      apiKey,
      model,
      messages: req.messages,
      tools: this.supportsTools() ? req.tools : undefined,
      temperature: req.temperature,
      maxTokens: req.maxTokens,
      signal: req.signal,
      timeoutMs,
      stallTimeoutMs,
      includeThinking: this.supportsThinking(),
    });
  }
}

/**
 * Read the user‑level providers file and instantiate a map of
 * CustomProvider objects for the enabled OpenAI-compatible connections.
 * Built-in provider ids and native adapters are left to the registry.
 */
export function loadCustomProviders(path: string = providersConfigPath()): Map<string, CustomProvider> {
  const map = new Map<string, CustomProvider>();
  for (const entry of readProviderEntries(path)) {
    if (!entry.id || !entry.baseUrl || BUILTIN_PROVIDER_IDS.includes(entry.id)) continue;
    if (!isEntryEnabled(entry) || !isOpenAiCompatibleEntry(entry)) continue;
    map.set(entry.id, new CustomProvider(entry));
  }
  return map;
}

/** Singleton provider map, populated once at module load */
export const CUSTOM_PROVIDERS: Map<string, CustomProvider> =
  loadCustomProviders();
