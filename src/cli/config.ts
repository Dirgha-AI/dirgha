/**
 * Configuration loader. Merges defaults, user config, project config,
 * environment, and CLI flags. Results are cached on first read.
 */

import { readFile, readlink } from "node:fs/promises";
import { existsSync, readFileSync, readlinkSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { homedir } from "node:os";
import { createInterface } from "node:readline/promises";
import { stderr, stdin, stdout } from "node:process";
import { fail, isJsonFlag, ok, type JsonErrorCode } from "./json.js";
import { migrateDeprecatedModel } from "../intelligence/prices.js";
import { isCleanMode } from "./clean-mode.js";
import { resolveDefaultModel } from "./provider-defaults.js";
import type { LspConfig } from "../lsp/config.js";
import type { FormatterConfigValue } from "../formatters/index.js";
import {
  sanitizeRoleModels,
  type RoleModelMap,
} from "../intelligence/role-models.js";
import {
  DEFAULT_MODULES_CONFIG,
  isValidLokahiMode,
  isValidProfile,
  type DirghaProfile,
  type ModulesConfig,
} from "../safety/modules-config.js";
import type { HooksConfig } from "../hooks/lifecycle.js";
import type { PermissionRule } from "../safety/permission-rules.js";
import { resolveKeymap, type KeymapConfig } from "../tui/ink/input/keymap.js";
import {
  DEFAULT_PASTE_THRESHOLDS,
  resolvePasteThresholds,
} from "../tui/paste-collapse.js";
import type { LoopGuardConfig } from "../subagents/loop-guard.js";

export interface DirghaConfig {
  /** Config schema version. Bumped on breaking changes. Current: 1. */
  schemaVersion?: number;
  model: string;
  cheapModel: string;
  summaryModel: string;
  /**
   * Optional per-role model overrides. Supported roles: planner, writer,
   * reviewer. Any role without an entry falls back to `model`. The agent loop
   * runs the writer role, compaction summaries use planner, and `/review`
   * uses reviewer. See docs/architecture/AVATARS-RELAYS.md for honest limits.
   */
  roleModels?: RoleModelMap;
  maxTurns: number;
  temperature?: number;
  thinking?: "off" | "low" | "medium" | "high";
  showThinking: boolean;
  autoApproveTools: string[];
  skills: { enabled: boolean; explicit?: string[]; roots?: string[] };
  smartRoute: { enabled: boolean };
  compaction: {
    triggerTokens: number;
    preserveLastTurns: number;
    /** Automatic threshold compaction. `false` disables it; `/compact` and overflow recovery still work. */
    auto?: boolean;
    /** Recent conversation kept verbatim after a compaction. */
    keep?: { tokens?: number };
    /** Headroom tokens held back below the model window when deriving the threshold. */
    buffer?: number;
  };
  telemetry: { enabled: boolean };
  /**
   * When true, InputBox honours vim-style NORMAL / INSERT modes. Esc
   * enters NORMAL; `i` returns to INSERT. Defaults to false so the
   * stock experience is unchanged.
   */
  vimMode?: boolean;
  /**
   * Decorative TUI animations (spinner cycling, pulsing indicators).
   * Defaults to true. Set false (or DIRGHA_REDUCE_MOTION=1) to render a
   * static spinner and disable motion while streaming.
   */
  animations?: boolean;
  /**
   * TUI colour palette. Defaults to 'readable'. Users switch via /theme at
   * runtime; the preference is persisted to ~/.dirgha/config.json.
   * Accepts every named palette from `src/tui/theme.ts` (native palettes
   * plus ported palettes), including the accessibility themes
   * high-contrast-light/dark, colorblind-safe and monochrome.
   */
  theme?:
    | "default"
    | "readable"
    | "dark"
    | "light"
    | "none"
    | "high-contrast-light"
    | "high-contrast-dark"
    | "colorblind-safe"
    | "monochrome"
    | "midnight"
    | "ocean"
    | "solarized"
    | "warm"
    | "violet-storm"
    | "cosmic"
    | "nord"
    | "ember"
    | "sakura"
    | "obsidian-gold"
    | "crimson"
    | "dracula"
    | "github-dark"
    | "tokyonight"
    | "atom-one-dark"
    | "ayu-dark";
  /**
   * When true, the Ink TUI enters the terminal alternate buffer
   * (`\\x1b[?1049h`) on startup and exits (`\\x1b[?1049l`) on quit —
   * giving a clean exit (terminal looks like dirgha never ran) and keeping
   * frame repaints isolated from the user's shell scrollback.
   * Default is true: the TUI paints its own frame region and needs a
   * buffer it can diff in place. Set to false to stay in the main screen
   * buffer (native terminal scrollback).
   */
  alternateBuffer?: boolean;
  /**
   * Screen-reader / plain mode. When true the CLI emits linear, ASCII-safe
   * output with no ANSI escapes, no spinner animation and no alternate
   * screen. Also enabled by `--plain`, DIRGHA_PLAIN=1 or TERM=dumb.
   */
  screenReaderMode?: boolean;
  /**
   * Suppress animated UI (spinners, blinking/elapsed tickers). Also enabled
   * by DIRGHA_REDUCED_MOTION=1.
   */
  reducedMotion?: boolean;
  /**
   * Sandbox mode for tools that spawn external commands (shell, git).
   * Default `off` = current behaviour, no containment. `auto` and
   * `strict` confine spawnable tools to the cwd via the platform
   * sandbox (bubblewrap/Landlock on Linux, Seatbelt on macOS; Windows
   * has no containment helper yet, so an enabled mode refuses there)
   * and FAIL CLOSED: with no real sandbox available the command is
   * refused rather than run uncontained. Network is denied by default
   * in both; `strict` always denies it (see `sandboxNetworkAllowed`
   * for the auto-mode opt-in). Toggle live via `/sandbox <mode>`, or
   * per-invocation with `--sandbox=<mode>`.
   *
   * fs-read / fs-write / fs-edit / search-glob still run inline JS
   * and are not affected by this setting today (path-allowlist work
   * is queued for a follow-up release).
   */
  sandbox?: "off" | "auto" | "strict";
  /**
   * Network opt-in for sandboxed tool execution. Only honoured in
   * `sandbox: "auto"` mode; `strict` ignores it and always denies.
   * Defaults to false (network denied). Set true in config, via
   * `--sandbox-allow-network`, or DIRGHA_SANDBOX_NETWORK=allow.
   */
  sandboxNetworkAllowed?: boolean;
  /**
   * Persisted execution mode. Defaults to 'act' (normal execution).
   * Changed live via /mode; also honoured by fresh sessions.
   */
  mode?: "plan" | "act" | "yolo" | "verify" | "ask";
  /**
   * Permission posture layered on top of the execution mode (not used
   * when the mode is plan or yolo, which have their own posture).
   *   default      read-only actions run, everything else asks.
   *   auto-accept  reads + in-workspace writes run; shell/network ask.
   *   classifier   rule-class based (destructive commands are refused).
   * Set via config or DIRGHA_PERMISSION_MODE.
   */
  permissionMode?: "default" | "auto-accept" | "classifier";
  /**
   * Play a terminal bell when an approval prompt appears or is answered.
   * Off by default; also silent on hosts without audio output.
   */
  soundAlerts?: boolean;
  /**
   * Quorum-backed tool approval for the interactive TUI, e.g. "2-of-3".
   * When set, every approval prompt creates a canonical `tool_action`
   * approval record bound to the exact tool/args and the tool runs only
   * after the persisted record is approved with a verified quorum. A local
   * keypress can then only deny. Requires `approvalApprovers`; unset keeps
   * the historic single-approver keypress prompt.
   */
  approvalQuorum?: string;
  /**
   * Path to the approver registrations JSON
   * (`[{ approverId, publicKeyPem }]`) used to verify TUI quorum votes.
   * Relative paths resolve against the session cwd.
   */
  approvalApprovers?: string;
  /** TTL in seconds for records created by the TUI prompt (1-3600, default 900). */
  approvalTtlSeconds?: number;
  /**
   * When true (default), the top-K most relevant KB articles from
   * ~/.dirgha/knowledge/ are injected into the system prompt on each
   * turn based on the user's input. Set to false to opt out.
   */
  kbAutoInject?: boolean;
  /**
   * Opt-in cross-session auto-memory. Default false: when off, no
   * auto-memory directory or file is created and no notes are loaded.
   * When true, completed turns append a compact note under
   * ~/.dirgha/auto-memory/ and fresh sessions in the same project load
   * those notes into the system prompt. Override with
   * DIRGHA_AUTO_MEMORY=1|0.
   */
  autoMemory?: boolean;
  /**
   * Optional MCP servers to spawn on startup. Each entry runs as a
   * subprocess; its tools are bridged into the local tool registry
   * with a `${name}_` prefix. Standard `mcpServers` block shape so
   * existing configs port over directly.
   *
   *   "mcpServers": {
   *     "fs": { "command": "npx", "args": ["-y", "@modelcontextprotocol/server-filesystem", "/tmp"] }
   *   }
   */
  mcpServers?: Record<
    string,
    | {
        command: string;
        args?: string[];
        env?: Record<string, string>;
        cwd?: string;
      }
    | {
        url: string;
        bearerToken?: string;
        headers?: Record<string, string>;
        timeoutMs?: number;
      }
  >;
  /**
   * Lifecycle hooks fired at session/turn/tool boundaries. Each entry is a
   * command (split on whitespace, no shell) invoked with a JSON payload on
   * stdin and a bounded timeout (`timeout` / `timeoutMs`, default 10s).
   * Failure handling is deterministic via `failurePolicy` / per-hook
   * `onFailure`: `fail_closed` blocks the gated action, `warn` logs and
   * continues, `ignore` audits only. Strict profiles (`safe-dev`, `team`,
   * `enterprise`, `robotics`) always fail closed.
   *
   *   "hooks": {
   *     "pre_tool": [{ "command": "./scripts/audit.sh", "timeout": 2000 }],
   *     "turn_end": [{ "command": "echo 'turn done' >> /tmp/turns.log" }]
   *   }
   *
   * Canonical events: session_start · session_end · turn_end · pre_tool ·
   * post_tool. Legacy aliases `before_turn`, `after_turn`,
   * `before_tool_call`, `after_tool_call` are still accepted.
   */
  hooks?: HooksConfig;
  /**
   * Desktop/terminal notifications for long-running work.
   *
   *   "notifications": { "desktop": true, "events": ["approval_needed"] }
   *
   * `enabled` defaults to whether stdout is a TTY; `desktop` is opt-in
   * (spawns a platform helper), `terminal` defaults on when enabled.
   * Titles/bodies are always sanitised and credential-redacted before
   * leaving the process.
   */
  notifications?: {
    enabled?: boolean;
    desktop?: boolean;
    terminal?: boolean;
    events?: Array<"task_complete" | "approval_needed" | "error">;
  };
  /**
   * Ordered list of fallback models for autonomous sessions. When the
   * primary model returns a "model not found" or "deprecated" error,
   * the agent loop advances through this list — building a new provider
   * for each entry — instead of silently rewriting the model ID.
   *
   * Each entry must include a `model` field. The model ID is routed to
   * the appropriate provider via the same dispatch logic as `model`.
   *
   *   "fallbackModels": [
   *     { "model": "deepseek-ai/deepseek-v4-flash" },
   *     { "model": "anthropic/claude-sonnet-4" }
   *   ]
   */
  fallbackModels?: Array<{ model: string }>;
  /**
   * Optional remote endpoint for text embeddings. When set, kb_search
   * and any other embedding consumer POST `{texts: string[]}` here and
   * expect `{vectors: number[][]}` back. Leave unset to use the local
   * Xenova/transformers.js adapter (requires the optional
   * `@xenova/transformers` package). Override at runtime via the
   * `DIRGHA_EMBEDDINGS_ENDPOINT` env var.
   */
  embeddingsEndpoint?: string;
  /**
   * Optional bearer token for the embeddings endpoint. Sent as
   * `Authorization: Bearer <token>`. Override via the
   * `DIRGHA_EMBEDDINGS_TOKEN` env var.
   */
  embeddingsBearerToken?: string;
  /**
   * Stack profile controlling default toggles for Lokahi, Arniko, Ahimsa,
   * and GPU Cloud Market. Defaults to `developer` (zero governance friction).
   */
  profile?: DirghaProfile;
  /**
   * Per-module toggles (Lokahi gate, Arniko scanner, Ahimsa bridge, GPU Cloud Market).
   * Can be overridden by CLI flags unless locked by /etc/dirgha/policy.json.
   */
  modules?: ModulesConfig;
  /**
   * Opt-in Savvy computer-use MCP preference, persisted by
   * `dirgha savvy enable|disable`. Absent or enabled !== true means OFF;
   * the lazy MCP loader reads the user config directly via
   * `src/mcp/savvy-mcp.ts` rather than the merged project config.
   */
  savvy?: { enabled?: boolean };
  /**
   * Optional OpenAI-compatible base URL for a local server (for example an
   * LM Studio instance on :1234). Applied to the llama.cpp provider when
   * `LLAMACPP_URL` is not already set.
   */
  localBaseUrl?: string;
  /**
   * Long-term memory policy. Writes are opt-in (default false) and
   * secret/PII redaction is on by default. Override via
   * DIRGHA_MEMORY_WRITES=1 / DIRGHA_MEMORY_REDACT=0.
   */
  memory?: { writes?: boolean; redact?: boolean };
  /**
   * Opt-in language-server integration (default OFF). When enabled, the
   * manager launches configured servers on demand and surfaces bounded
   * diagnostics into context plus navigation/code-action tools.
   *
   *   "lsp": { "enabled": true, "servers": { "typescript": { "command": "..." } } }
   */
  lsp?: LspConfig;
  /**
   * Formatters run over files the agent edits. Mirrors the opencode shape:
   * `true` enables every built-in, `false` disables (default), a string list
   * picks built-ins (`["prettier", "rustfmt"]`), or an object carries
   * `enabled` plus per-formatter `overrides` (`command`, `extensions`,
   * `enabled`).
   */
  formatter?: FormatterConfigValue;
  /**
   * Permission posture. `rules` are canonical action/resource/effect rules
   * (deny-wins; built-in denies cannot be weakened). `writableRoots` narrows
   * filesystem writes; an empty list means the session cwd. `autoAccept`
   * is a session-only convenience and is never persisted by slash commands.
   */
  permissions?: {
    rules?: PermissionRule[];
    writableRoots?: string[];
    autoAccept?: boolean;
  };
  /**
   * Configurable TUI keymap: leader key plus binding overrides for the
   * shortcuts that are not owned by the terminal (see
   * `src/tui/ink/input/keymap.ts` and docs/CLI-INPUT.md). Ctrl+C, Enter and
   * Esc inside vim mode are fixed.
   */
  keymap?: KeymapConfig;
  /**
   * Input-layer tuning. `pasteCollapse` sets how big a single-tick buffer
   * jump must be before the pasted block is hidden behind a placeholder
   * (defaults: 50 chars or 2 lines).
   */
  input?: {
    pasteCollapse?: { charThreshold?: number; lineThreshold?: number };
  };
  /**
   * Loop-guard thresholds for the agent loop. Unset fields use the built-in
   * defaults (see `DEFAULT_LOOP_GUARD_CONFIG` in src/subagents/loop-guard.ts).
   * Override per run with `--max-identical-refusals`, `--max-identical-errors`,
   * `--max-repeated-tool-calls`, `--max-identical-content-repeats`,
   * `--max-turns-without-progress`, `--max-no-progress-turns`, or via the
   * `DIRGHA_LOOP_GUARD_*` environment variables.
   */
  loopGuard?: Partial<LoopGuardConfig>;
  /**
   * Provider request timeout in milliseconds (total request and stream
   * stall). Overrides each provider's built-in default. Override per run with
   * `--provider-timeout-ms` or `DIRGHA_PROVIDER_TIMEOUT_MS`.
   */
  providerTimeoutMs?: number;
}

const CURRENT_SCHEMA = 1;

export const DEFAULT_CONFIG: DirghaConfig = {
  schemaVersion: CURRENT_SCHEMA,
  model: "deepseek-ai/deepseek-v4-flash",
  cheapModel: "deepseek-ai/deepseek-v4-flash",
  summaryModel: "deepseek-ai/deepseek-v4-flash",
  maxTurns: 16,
  showThinking: false,
  autoApproveTools: ["fs_read", "fs_ls", "search_grep", "search_glob"],
  skills: { enabled: true },
  smartRoute: { enabled: false },
  compaction: {
    triggerTokens: 120_000,
    preserveLastTurns: 6,
    auto: true,
    keep: {},
    buffer: 0,
  },
  telemetry: { enabled: false },
  kbAutoInject: true,
  autoMemory: false,
  animations: true,
  alternateBuffer: true,
  screenReaderMode: false,
  reducedMotion: false,
  sandbox: "off",
  sandboxNetworkAllowed: false,
  permissionMode: "default",
  soundAlerts: false,
  profile: "developer",
  memory: { writes: false, redact: true },
  lsp: { enabled: false },
  formatter: false,
  permissions: { rules: [], writableRoots: [], autoAccept: false },
  input: { pasteCollapse: { ...DEFAULT_PASTE_THRESHOLDS } },
};

// ── Trust store for project-level config ──────────────────────────────

function trustStorePath(): string {
  // Resolved per call: a test fixture or subprocess may redirect HOME after
  // this module is first imported.
  return join(homedir(), ".dirgha", "trusted-projects.json");
}

function readTrustStore(): Set<string> {
  try {
    if (!existsSync(trustStorePath())) return new Set();
    const raw = JSON.parse(readFileSync(trustStorePath(), "utf8"));
    if (Array.isArray(raw)) return new Set(raw.map(String));
    return new Set();
  } catch {
    return new Set();
  }
}

/** The trust-store key for a directory: the symlink target when it is one. */
function projectTrustKey(dir: string): string {
  try {
    return readlinkSync(dir);
  } catch {
    return dir;
  }
}

/** Whether a directory is a trusted project root or lies inside one. */
export function isProjectPathTrusted(dir: string): boolean {
  const trusted = readTrustStore();
  if (trusted.size === 0) return false;
  let current = projectTrustKey(dir);
  for (let i = 0; i < 64; i++) {
    if (trusted.has(current)) return true;
    const parent = dirname(current);
    if (!parent || parent === current) return false;
    current = parent;
  }
  return false;
}

function writeTrustStore(roots: Set<string>): void {
  try {
    const dir = join(homedir(), ".dirgha");
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    writeFileSync(
      trustStorePath(),
      JSON.stringify([...roots], null, 2),
      "utf8",
    );
  } catch {
    /* swallow — worst case the user re-grants trust next time */
  }
}

async function resolveProjectRoot(cwd: string): Promise<string> {
  try {
    // If cwd is a symlink, resolve it for stable trust
    const resolved = await readlink(cwd).catch(() => cwd);
    return resolved;
  } catch {
    return cwd;
  }
}

function hasDangerousKeys(
  partial: Partial<DirghaConfig>,
): { dangerous: boolean; mcp: boolean; hooks: boolean; ext: boolean } {
  const result = { dangerous: false, mcp: false, hooks: false, ext: false };
  if (!partial) return result;
  if (partial.mcpServers !== undefined) {
    result.dangerous = true;
    result.mcp = true;
  }
  if (partial.hooks !== undefined) {
    result.dangerous = true;
    result.hooks = true;
  }
  if ((partial as Record<string, unknown>).extensions !== undefined) {
    result.dangerous = true;
    result.ext = true;
  }
  return result;
}

function stripDangerousKeys(
  partial: Partial<DirghaConfig>,
): Partial<DirghaConfig> {
  const out: Record<string, unknown> = { ...partial };
  delete out.mcpServers;
  delete out.hooks;
  delete out.extensions;
  return out as unknown as Partial<DirghaConfig>;
}

async function promptTrust(
  root: string,
  dangers: { mcp: boolean; hooks: boolean; ext: boolean },
): Promise<boolean> {
  const lines: string[] = [
    `\n[dirgha] Project config at "${root}/.dirgha/config.json" contains:`,
  ];
  if (dangers.mcp) lines.push("  · mcpServers — subprocess(es) that run on every session");
  if (dangers.hooks) lines.push("  · hooks — shell commands executed during the agent loop");
  if (dangers.ext) lines.push("  · extensions — dynamically loaded code");
  lines.push(
    "",
    "  These features will be disabled unless the project is trusted.",
    "  Trust this project and allow these features? [y/N] ",
  );
  process.stderr.write(lines.join("\n"));

  try {
    const rl = createInterface({ input: stdin, output: stdout });
    const answer = (await rl.question("")).trim().toLowerCase();
    rl.close();
    return answer === "y" || answer === "yes";
  } catch {
    return false;
  }
}

export async function loadConfig(
  cwd: string = process.cwd(),
): Promise<DirghaConfig> {
  const userPath = pickConfigPath(
    join(homedir(), ".dirgha", "config.json"),
    join(homedir(), ".dirgha", "config.jsonc"),
  );
  const projectPath = pickConfigPath(
    join(cwd, ".dirgha", "config.json"),
    join(cwd, ".dirgha", "config.jsonc"),
  );
  const clean = isCleanMode();
  const managedPath = managedConfigPath();

  const userPartial = clean ? {} : await readJson(userPath);
  let projectPartial = clean ? {} : await readJson(projectPath);
  // Operator-managed layer: read-only, not trust-gated, wins over user and
  // project settings. Env overrides stay on top as explicit runtime switches.
  const managedPartial =
    clean || !managedPath ? {} : await readJson(managedPath);
  const envPartial = readEnvOverrides();

  // Gate project-level dangerous keys behind trust
  const dangers = hasDangerousKeys(projectPartial);
  if (!clean && dangers.dangerous) {
    const projectRoot = await resolveProjectRoot(cwd);
    const trusted = readTrustStore();
    if (trusted.has(projectRoot)) {
      // Trusted — load normally
    } else if (stdin.isTTY) {
      // Interactive — prompt
      const granted = await promptTrust(projectRoot, dangers);
      if (granted) {
        trusted.add(projectRoot);
        writeTrustStore(trusted);
      } else {
        projectPartial = stripDangerousKeys(projectPartial);
        process.stderr.write(
          "[dirgha] project mcpServers/hooks disabled. Run again and answer 'y' to trust.\n",
        );
      }
    } else {
      // Non-interactive — strip silently
      projectPartial = stripDangerousKeys(projectPartial);
      process.stderr.write(
        "[dirgha] untrusted project config: mcpServers/hooks disabled (run interactively to grant trust)\n",
      );
    }
  }

  const merged = merge(
    DEFAULT_CONFIG,
    userPartial,
    projectPartial,
    managedPartial,
    envPartial,
  );
  // Provider-aware default: when no layer chose a model, resolve it from the
  // authenticated provider (for example a stored OPENROUTER_API_KEY defaults
  // to a live OpenRouter model instead of failing on DEEPSEEK_API_KEY).
  // Clean mode keeps the built-in defaults and never reads user state.
  if (!clean) {
    const explicitModel =
      typeof userPartial.model === "string" ||
      typeof projectPartial.model === "string" ||
      typeof managedPartial.model === "string" ||
      typeof envPartial.model === "string";
    if (!explicitModel) {
      const resolved = resolveDefaultModel(process.env);
      merged.model = resolved;
      const explicitCheap =
        typeof userPartial.cheapModel === "string" ||
        typeof projectPartial.cheapModel === "string" ||
        typeof envPartial.cheapModel === "string";
      if (!explicitCheap) merged.cheapModel = resolved;
      const explicitSummary =
        typeof userPartial.summaryModel === "string" ||
        typeof projectPartial.summaryModel === "string" ||
        typeof envPartial.summaryModel === "string";
      if (!explicitSummary) merged.summaryModel = resolved;
    }
  }
  if (clean) {
    // Safe mode: never inherit hooks, MCP servers, or skills from user state.
    delete merged.hooks;
    delete merged.mcpServers;
    merged.skills = { enabled: false };
    merged.savvy = { enabled: false };
  }
  validate(merged);
  migrateConfigSchema(merged);
  // Check for deprecated-model IDs (models a specific provider has
  // dropped) and WARN the user, but do NOT silently rewrite the model.
  // Silent rewrites break cost expectations, user's preferred provider,
  // and model-specific behavior. The warning prints once and the user
  // can update their config with `dirgha config set model <id>` or
  // pass `-m <id>` to override at runtime.
  for (const key of ["model", "cheapModel", "summaryModel"] as const) {
    const val = merged[key];
    if (val && val !== migrateDeprecatedModel(val)) {
      const hint = migrateDeprecatedModel(val);
      process.stderr.write(
        `[dirgha] ⚠ ${key} "${val}" is deprecated by its provider.` +
          (hint !== val ? ` Consider: dirgha config set ${key} ${hint}` : "") +
          `\n`,
      );
    }
  }
  return merged;
}

/**
 * Path of the operator-managed config file. `DIRGHA_MANAGED_CONFIG` wins
 * (used by tests and locked-down deployments); otherwise the platform path.
 * Returns undefined when the platform offers no managed location.
 */
export function managedConfigPath(): string | undefined {
  const override = process.env.DIRGHA_MANAGED_CONFIG?.trim();
  if (override) return override;
  if (process.platform === "win32") {
    const programData = process.env.PROGRAMDATA;
    if (!programData) return undefined;
    return pickConfigPath(
      join(programData, "dirgha", "config.json"),
      join(programData, "dirgha", "config.jsonc"),
    );
  }
  return pickConfigPath("/etc/dirgha/config.json", "/etc/dirgha/config.jsonc");
}

function pickConfigPath(jsonPath: string, jsoncPath: string): string {
  if (existsSync(jsonPath)) return jsonPath;
  if (existsSync(jsoncPath)) return jsoncPath;
  return jsonPath;
}

const MAX_EXTRA_CONFIG_DEPTH = 5;

function expandConfigEntry(entry: string, baseDir: string): string {
  if (entry === "~") return homedir();
  if (entry.startsWith("~/")) return join(homedir(), entry.slice(2));
  return resolve(baseDir, entry);
}

/** Shallow-merge config partials: later layers win, nested objects merge. */
function mergePartials(
  ...partials: Array<Partial<DirghaConfig>>
): Partial<DirghaConfig> {
  const out: Record<string, unknown> = {};
  for (const partial of partials) {
    if (!partial) continue;
    for (const [key, value] of Object.entries(partial as Record<string, unknown>)) {
      if (value === undefined) continue;
      const current = out[key];
      if (
        value &&
        typeof value === "object" &&
        !Array.isArray(value) &&
        current &&
        typeof current === "object" &&
        !Array.isArray(current)
      ) {
        out[key] = { ...(current as object), ...(value as object) };
      } else {
        out[key] = value;
      }
    }
  }
  return out as Partial<DirghaConfig>;
}

async function readJson(
  path: string,
  seen: Set<string> = new Set(),
  depth = 0,
): Promise<Partial<DirghaConfig>> {
  const resolvedPath = resolve(path);
  if (depth > MAX_EXTRA_CONFIG_DEPTH || seen.has(resolvedPath)) return {};
  seen.add(resolvedPath);
  const text = await readFile(path, "utf8").catch(() => undefined);
  if (!text) return {};
  try {
    const parsed = parseJsonc(text);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {};
    }
    const record = parsed as Record<string, unknown>;
    delete record.$schema;
    // `config` lists extra config files merged underneath this one.
    const extraEntries = Array.isArray(record.config)
      ? record.config.filter((entry): entry is string => typeof entry === "string")
      : [];
    delete record.config;
    let extras: Partial<DirghaConfig> = {};
    for (const entry of extraEntries) {
      const target = expandConfigEntry(entry, dirname(path));
      extras = mergePartials(extras, await readJson(target, seen, depth + 1));
    }
    const own = substituteConfigVars(record, {
      configDir: dirname(path),
      onMissing: (kind, name) => {
        process.stderr.write(
          `[dirgha] Warning: ${path} references missing ${
            kind === "env" ? "environment variable" : "file"
          } "${name}" — using an empty string.\n`,
        );
      },
    }) as Partial<DirghaConfig>;
    return mergePartials(extras, own);
  } catch {
    process.stderr.write(
      `[dirgha] Warning: ${path} contains malformed JSON — using defaults.\n`,
    );
    return {};
  }
}

function readEnvOverrides(): Partial<DirghaConfig> {
  const out: Partial<DirghaConfig> = {};
  if (process.env.DIRGHA_MODEL) out.model = process.env.DIRGHA_MODEL;
  if (process.env.DIRGHA_CHEAP_MODEL)
    out.cheapModel = process.env.DIRGHA_CHEAP_MODEL;
  if (process.env.DIRGHA_MAX_TURNS)
    out.maxTurns = Number.parseInt(process.env.DIRGHA_MAX_TURNS, 10);
  if (process.env.DIRGHA_SHOW_THINKING === "1") out.showThinking = true;
  const animationsEnv = process.env.DIRGHA_ANIMATIONS?.trim().toLowerCase();
  if (
    animationsEnv === "0" ||
    animationsEnv === "false" ||
    animationsEnv === "off" ||
    animationsEnv === "no"
  ) {
    out.animations = false;
  } else if (
    animationsEnv === "1" ||
    animationsEnv === "true" ||
    animationsEnv === "on" ||
    animationsEnv === "yes"
  ) {
    out.animations = true;
  }
  const reduceMotionEnv = process.env.DIRGHA_REDUCE_MOTION?.trim().toLowerCase();
  if (
    reduceMotionEnv === "1" ||
    reduceMotionEnv === "true" ||
    reduceMotionEnv === "on" ||
    reduceMotionEnv === "yes"
  ) {
    out.animations = false;
  }
  const modeEnv = process.env.DIRGHA_MODE;
  if (
    modeEnv &&
    (["plan", "act", "yolo", "verify", "ask"] as const).includes(
      modeEnv as "plan" | "act" | "yolo" | "verify" | "ask",
    )
  ) {
    out.mode = modeEnv as "plan" | "act" | "yolo" | "verify" | "ask";
  }
  const sandboxEnv = process.env.DIRGHA_SANDBOX_MODE;
  if (
    sandboxEnv === "off" ||
    sandboxEnv === "auto" ||
    sandboxEnv === "strict"
  ) {
    out.sandbox = sandboxEnv;
  }
  const permissionEnv = process.env.DIRGHA_PERMISSION_MODE;
  if (
    permissionEnv === "default" ||
    permissionEnv === "auto-accept" ||
    permissionEnv === "classifier"
  ) {
    out.permissionMode = permissionEnv;
  }
  if (process.env.DIRGHA_SOUND === "on") out.soundAlerts = true;
  if (process.env.DIRGHA_SOUND === "off") out.soundAlerts = false;
  if (process.env.DIRGHA_APPROVAL_QUORUM?.trim()) {
    out.approvalQuorum = process.env.DIRGHA_APPROVAL_QUORUM.trim();
  }
  if (process.env.DIRGHA_APPROVAL_APPROVERS?.trim()) {
    out.approvalApprovers = process.env.DIRGHA_APPROVAL_APPROVERS.trim();
  }
  const approvalTtlEnv = Number.parseInt(process.env.DIRGHA_APPROVAL_TTL_SECONDS ?? "", 10);
  if (Number.isInteger(approvalTtlEnv) && approvalTtlEnv >= 1 && approvalTtlEnv <= 3600) {
    out.approvalTtlSeconds = approvalTtlEnv;
  }
  // DIRGHA_SANDBOX_NETWORK: allow|deny (plus true/false/1/0). Anything
  // unrecognised leaves the field unset so resolution defaults to deny.
  const sandboxNetEnv = process.env.DIRGHA_SANDBOX_NETWORK?.trim().toLowerCase();
  if (
    sandboxNetEnv === "allow" ||
    sandboxNetEnv === "true" ||
    sandboxNetEnv === "1" ||
    sandboxNetEnv === "yes"
  ) {
    out.sandboxNetworkAllowed = true;
  } else if (
    sandboxNetEnv === "deny" ||
    sandboxNetEnv === "false" ||
    sandboxNetEnv === "0" ||
    sandboxNetEnv === "no"
  ) {
    out.sandboxNetworkAllowed = false;
  }
  const autoMemoryEnv = process.env.DIRGHA_AUTO_MEMORY?.trim().toLowerCase();
  if (
    autoMemoryEnv === "1" ||
    autoMemoryEnv === "true" ||
    autoMemoryEnv === "yes" ||
    autoMemoryEnv === "on"
  ) {
    out.autoMemory = true;
  } else if (
    autoMemoryEnv === "0" ||
    autoMemoryEnv === "false" ||
    autoMemoryEnv === "no" ||
    autoMemoryEnv === "off"
  ) {
    out.autoMemory = false;
  }
  if (process.env.DIRGHA_EMBEDDINGS_ENDPOINT) {
    out.embeddingsEndpoint = process.env.DIRGHA_EMBEDDINGS_ENDPOINT;
  }
  if (process.env.DIRGHA_EMBEDDINGS_TOKEN) {
    out.embeddingsBearerToken = process.env.DIRGHA_EMBEDDINGS_TOKEN;
  }
  if (isValidProfile(process.env.DIRGHA_PROFILE)) {
    out.profile = process.env.DIRGHA_PROFILE;
  }
  const modOverrides: Partial<ModulesConfig> = {};
  if (isValidLokahiMode(process.env.DIRGHA_LOKAHI_MODE)) {
    modOverrides.lokahi = {
      ...DEFAULT_MODULES_CONFIG.lokahi,
      mode: process.env.DIRGHA_LOKAHI_MODE,
    };
  }
  if (process.env.DIRGHA_ARNIKO === "1" || process.env.DIRGHA_ARNIKO === "true") {
    modOverrides.arniko = { ...DEFAULT_MODULES_CONFIG.arniko, enabled: true };
  } else if (process.env.DIRGHA_ARNIKO === "0" || process.env.DIRGHA_ARNIKO === "false") {
    modOverrides.arniko = { ...DEFAULT_MODULES_CONFIG.arniko, enabled: false };
  }
  if (process.env.DIRGHA_GPU_MARKET === "0" || process.env.DIRGHA_GPU_MARKET === "false") {
    modOverrides.gpuMarket = { ...DEFAULT_MODULES_CONFIG.gpuMarket, enabled: false };
  } else if (process.env.DIRGHA_GPU_MARKET === "1" || process.env.DIRGHA_GPU_MARKET === "true") {
    modOverrides.gpuMarket = { ...DEFAULT_MODULES_CONFIG.gpuMarket, enabled: true };
  }
  if (Object.keys(modOverrides).length > 0) {
    out.modules = modOverrides as ModulesConfig;
  }
if (process.env.DIRGHA_THEME) {
    out.theme = process.env.DIRGHA_THEME as DirghaConfig["theme"];
  }
  const plainEnv = (process.env.DIRGHA_PLAIN ?? process.env.DIRGHA_SCREEN_READER)?.trim().toLowerCase();
  if (plainEnv === "1" || plainEnv === "true" || plainEnv === "yes" || plainEnv === "on") {
    out.screenReaderMode = true;
  }
  const motionEnv = process.env.DIRGHA_REDUCED_MOTION?.trim().toLowerCase();
  if (motionEnv === "1" || motionEnv === "true" || motionEnv === "yes" || motionEnv === "on") {
    out.reducedMotion = true;
  }
  if (process.env.TERM === "dumb") {
    out.screenReaderMode = true;
  }
  const lspEnv = process.env.DIRGHA_LSP?.trim().toLowerCase();
  if (lspEnv === "1" || lspEnv === "true" || lspEnv === "yes") {
    out.lsp = { enabled: true };
  } else if (lspEnv === "0" || lspEnv === "false" || lspEnv === "no") {
    out.lsp = { enabled: false };
  }
  const loopGuardEnv: Partial<LoopGuardConfig> = {};
  const loopGuardEnvMap: Array<[keyof LoopGuardConfig, string]> = [
    ["maxRepeatedToolCalls", "DIRGHA_LOOP_GUARD_MAX_REPEATED_TOOL_CALLS"],
    ["maxTurnsWithoutProgress", "DIRGHA_LOOP_GUARD_MAX_TURNS_WITHOUT_PROGRESS"],
    ["maxIdenticalRefusals", "DIRGHA_LOOP_GUARD_MAX_IDENTICAL_REFUSALS"],
    ["maxIdenticalContentRepeats", "DIRGHA_LOOP_GUARD_MAX_IDENTICAL_CONTENT_REPEATS"],
    ["contentPrefixLen", "DIRGHA_LOOP_GUARD_CONTENT_PREFIX_LEN"],
    ["maxIdenticalErrors", "DIRGHA_LOOP_GUARD_MAX_IDENTICAL_ERRORS"],
    ["maxNoProgressTurns", "DIRGHA_LOOP_GUARD_MAX_NO_PROGRESS_TURNS"],
  ];
  for (const [key, envName] of loopGuardEnvMap) {
    const raw = process.env[envName]?.trim();
    if (!raw || !/^\d+$/.test(raw)) continue;
    const parsed = Number.parseInt(raw, 10);
    if (Number.isFinite(parsed) && parsed > 0) loopGuardEnv[key] = parsed;
  }
  if (Object.keys(loopGuardEnv).length > 0) out.loopGuard = loopGuardEnv;
  const providerTimeoutRaw = process.env.DIRGHA_PROVIDER_TIMEOUT_MS?.trim() ?? "";
  if (/^\d+$/.test(providerTimeoutRaw)) {
    const providerTimeoutEnv = Number.parseInt(providerTimeoutRaw, 10);
    if (Number.isFinite(providerTimeoutEnv) && providerTimeoutEnv > 0) {
      out.providerTimeoutMs = providerTimeoutEnv;
    }
  }
  return out;
}

function merge(...partials: Array<Partial<DirghaConfig>>): DirghaConfig {
  const out: DirghaConfig = structuredClone(DEFAULT_CONFIG);
  const arrayFields = new Set<keyof DirghaConfig>(["autoApproveTools"]);
  for (const p of partials) {
    if (!p) continue;
    for (const key of Object.keys(p) as Array<keyof DirghaConfig>) {
      const value = p[key];
      if (value === undefined) continue;
      if (key === "modules" && typeof value === "object" && value !== null) {
        // Keep only explicit overrides: unspecified module fields stay
        // absent so the active profile preset fills them (resolveModulesConfig).
        const cur = (out.modules ?? {}) as Partial<ModulesConfig>;
        const incoming = value as Partial<ModulesConfig>;
        out.modules = {
          lokahi: { ...(cur.lokahi ?? {}), ...(incoming.lokahi ?? {}) },
          arniko: { ...(cur.arniko ?? {}), ...(incoming.arniko ?? {}) },
          ahimsa: { ...(cur.ahimsa ?? {}), ...(incoming.ahimsa ?? {}) },
          gpuMarket: { ...(cur.gpuMarket ?? {}), ...(incoming.gpuMarket ?? {}) },
        } as ModulesConfig;
      } else if (
        arrayFields.has(key) &&
        Array.isArray(value) &&
        Array.isArray(out[key])
      ) {
        (out[key] as unknown) = [
          ...(out[key] as unknown as string[]),
          ...(value as string[]),
        ];
      } else if (
        typeof value === "object" &&
        value !== null &&
        !Array.isArray(value)
      ) {
        (out[key] as unknown) = {
          ...(out[key] as object),
          ...(value as object),
        };
      } else {
        (out[key] as unknown) = value;
      }
    }
  }
  return out;
}

function validate(cfg: DirghaConfig): void {
  if (!Number.isFinite(cfg.maxTurns) || cfg.maxTurns < 1) {
    cfg.maxTurns = 1;
  }
  if (
    !Number.isFinite(cfg.compaction.triggerTokens) ||
    cfg.compaction.triggerTokens < 1000
  ) {
    cfg.compaction.triggerTokens = 1000;
  }
  if (
    !Number.isFinite(cfg.compaction.preserveLastTurns) ||
    cfg.compaction.preserveLastTurns < 1
  ) {
    cfg.compaction.preserveLastTurns = 1;
  }
  if (typeof cfg.compaction.auto !== "boolean") {
    cfg.compaction.auto = true;
  }
  if (
    !Number.isFinite(cfg.compaction.buffer) ||
    (cfg.compaction.buffer as number) < 0
  ) {
    cfg.compaction.buffer = 0;
  }
  const keepTokens = cfg.compaction.keep?.tokens;
  if (
    typeof keepTokens !== "number" ||
    !Number.isFinite(keepTokens) ||
    keepTokens < 0
  ) {
    cfg.compaction.keep = {};
  }
  if (!cfg.model || cfg.model.trim() === "") {
    process.stderr.write(
      "[dirgha] warn: model is empty; LLM calls will fail\n",
    );
  }
  // A hand-edited config with an unknown sandbox mode must not silently
  // widen or narrow anything beyond a visible warning + the default.
  // (The --sandbox CLI flag, by contrast, is a hard error — see main.ts.)
  if (
    cfg.sandbox !== undefined &&
    cfg.sandbox !== "off" &&
    cfg.sandbox !== "auto" &&
    cfg.sandbox !== "strict"
  ) {
    process.stderr.write(
      `[dirgha] warn: unknown sandbox mode "${String(cfg.sandbox)}" in config; using "off". Valid: off | auto | strict\n`,
    );
    cfg.sandbox = "off";
  }
  if (typeof cfg.sandboxNetworkAllowed !== "boolean") {
    cfg.sandboxNetworkAllowed = false;
  }
if (typeof cfg.screenReaderMode !== "boolean") {
    cfg.screenReaderMode = false;
  }
  if (typeof cfg.reducedMotion !== "boolean") {
    cfg.reducedMotion = false;
  }
  if (typeof cfg.autoMemory !== "boolean") {
    cfg.autoMemory = false;
  }
  if (cfg.roleModels !== undefined) {
    cfg.roleModels = sanitizeRoleModels(cfg.roleModels, (message) => {
      process.stderr.write(`[dirgha] warn: ${message}\n`);
    });
  }
  if (cfg.loopGuard !== undefined) {
    if (typeof cfg.loopGuard !== "object" || cfg.loopGuard === null || Array.isArray(cfg.loopGuard)) {
      delete cfg.loopGuard;
    } else {
      const cleaned: Partial<LoopGuardConfig> = {};
      for (const [key, value] of Object.entries(cfg.loopGuard)) {
        if (typeof value === "number" && Number.isFinite(value) && value > 0) {
          (cleaned as Record<string, number>)[key] = Math.floor(value);
        }
      }
      cfg.loopGuard = cleaned;
    }
  }
  if (cfg.providerTimeoutMs !== undefined) {
    if (
      typeof cfg.providerTimeoutMs !== "number" ||
      !Number.isFinite(cfg.providerTimeoutMs) ||
      cfg.providerTimeoutMs <= 0
    ) {
      process.stderr.write(
        "[dirgha] warn: providerTimeoutMs must be a positive number of milliseconds; using the provider default\n",
      );
      delete cfg.providerTimeoutMs;
    } else {
      cfg.providerTimeoutMs = Math.floor(cfg.providerTimeoutMs);
    }
  }
  if (!cfg.permissions || typeof cfg.permissions !== "object") {
    cfg.permissions = { rules: [], writableRoots: [], autoAccept: false };
  } else {
    if (!Array.isArray(cfg.permissions.rules)) cfg.permissions.rules = [];
    if (!Array.isArray(cfg.permissions.writableRoots)) {
      cfg.permissions.writableRoots = [];
    }
    if (typeof cfg.permissions.autoAccept !== "boolean") {
      cfg.permissions.autoAccept = false;
    }
  }
  // Clamp the paste-collapse thresholds so a hand-edited 0 cannot collapse
  // every keystroke and a huge value cannot silently disable collapse.
  cfg.input = {
    pasteCollapse: resolvePasteThresholds(cfg.input?.pasteCollapse),
  };
  // A bad key binding must never take the TUI down: warn once per problem and
  // fall back to the built-in binding for that command.
  const keymap = resolveKeymap(cfg.keymap);
  for (const problem of [...keymap.errors, ...keymap.warnings]) {
    process.stderr.write(`[dirgha] warn: keymap: ${problem}
`);
  }
}

function migrateConfigSchema(cfg: DirghaConfig): void {
  if (cfg.schemaVersion === CURRENT_SCHEMA) return;
  // Future migrations go here. Example:
  // if (cfg.schemaVersion === undefined || cfg.schemaVersion < 2) {
  //   // v1 → v2: rename field, add default
  // }
  cfg.schemaVersion = CURRENT_SCHEMA;
}

// ── JSONC and variable substitution ───────────────────────────────────

/**
 * Parse JSON with comments (`//`, block) and trailing commas, the dialect
 * config files copied from other agent CLIs use. Throws on malformed input.
 */
export function parseJsonc(text: string): unknown {
  const src = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  let stripped = "";
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    if (c === '"') {
      const start = i;
      i += 1;
      while (i < src.length) {
        if (src[i] === "\\") {
          i += 2;
          continue;
        }
        if (src[i] === '"') {
          i += 1;
          break;
        }
        i += 1;
      }
      stripped += src.slice(start, i);
      continue;
    }
    if (c === "/" && src[i + 1] === "/") {
      while (i < src.length && src[i] !== "\n") i += 1;
      continue;
    }
    if (c === "/" && src[i + 1] === "*") {
      i += 2;
      while (i < src.length && !(src[i] === "*" && src[i + 1] === "/")) i += 1;
      i += 2;
      continue;
    }
    stripped += c;
    i += 1;
  }
  let cleaned = "";
  i = 0;
  while (i < stripped.length) {
    const c = stripped[i];
    if (c === '"') {
      const start = i;
      i += 1;
      while (i < stripped.length) {
        if (stripped[i] === "\\") {
          i += 2;
          continue;
        }
        if (stripped[i] === '"') {
          i += 1;
          break;
        }
        i += 1;
      }
      cleaned += stripped.slice(start, i);
      continue;
    }
    if (c === ",") {
      let j = i + 1;
      while (j < stripped.length && /\s/.test(stripped[j] as string)) j += 1;
      if (stripped[j] === "}" || stripped[j] === "]") {
        i += 1;
        continue;
      }
    }
    cleaned += c;
    i += 1;
  }
  return JSON.parse(cleaned);
}

const CONFIG_VAR_PATTERN = /\{(env|file):([^}]+)\}/g;

export interface SubstituteConfigOptions {
  /** Directory `{file:...}` paths resolve against (the config file's dir). */
  configDir?: string;
  env?: NodeJS.ProcessEnv;
  /** Called with the missing var/file NAME only, never a value. */
  onMissing?: (kind: "env" | "file", name: string) => void;
}

/** Expand `{env:NAME}` and `{file:path}` placeholders inside config strings. */
export function substituteConfigVars<T>(
  value: T,
  opts: SubstituteConfigOptions = {},
): T {
  if (typeof value === "string") {
    return value.replace(
      CONFIG_VAR_PATTERN,
      (_match: string, kind: string, rawName: string) => {
        const name = rawName.trim();
        if (kind === "env") {
          const found = (opts.env ?? process.env)[name];
          if (found === undefined) {
            opts.onMissing?.("env", name);
            return "";
          }
          return found;
        }
        const target = resolve(opts.configDir ?? process.cwd(), name);
        try {
          return readFileSync(target, "utf8");
        } catch {
          opts.onMissing?.("file", name);
          return "";
        }
      },
    ) as unknown as T;
  }
  if (Array.isArray(value)) {
    return value.map((entry) =>
      substituteConfigVars(entry, opts),
    ) as unknown as T;
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      out[key] = substituteConfigVars(entry, opts);
    }
    return out as T;
  }
  return value;
}

// ── `dirgha config` command ───────────────────────────────────────────

export const CONFIG_HELP = `usage: dirgha config <command> [options]

Commands:
  show [--json]          Print the resolved configuration
  get <key> [--json]     Print one value (dotted path, e.g. compaction.triggerTokens)
  set <key> <value>      Write a value to ~/.dirgha/config.json

Options:
  -h, --help             Show this help

Config files accept JSON with comments and trailing commas. Strings may
contain {env:NAME} or {file:path} (relative to the config file) placeholders.
`;

export function userConfigPath(): string {
  return join(homedir(), ".dirgha", "config.json");
}

export function getConfigValue(config: unknown, dotted: string): unknown {
  let current: unknown = config;
  for (const part of dotted.split(".").filter(Boolean)) {
    if (
      current === null ||
      typeof current !== "object" ||
      !(part in (current as Record<string, unknown>))
    ) {
      return undefined;
    }
    current = (current as Record<string, unknown>)[part];
  }
  return current;
}

function parseConfigValue(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

/** Write one dotted key into the user config file, keeping other keys. */
export function setUserConfigValue(
  dotted: string,
  rawValue: string,
): { path: string; value: unknown } {
  const path = userConfigPath();
  const parts = dotted.split(".").filter(Boolean);
  if (parts.length === 0) throw new Error("config key is empty");
  let doc: Record<string, unknown> = {};
  try {
    const parsed = parseJsonc(readFileSync(path, "utf8"));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      doc = parsed as Record<string, unknown>;
    }
  } catch {
    /* missing or unreadable — start a fresh document */
  }
  const value = parseConfigValue(rawValue);
  let cursor = doc;
  for (const part of parts.slice(0, -1)) {
    const next = cursor[part];
    if (!next || typeof next !== "object" || Array.isArray(next)) {
      cursor[part] = {};
    }
    cursor = cursor[part] as Record<string, unknown>;
  }
  cursor[parts[parts.length - 1] as string] = value;
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(doc, null, 2)}\n`, "utf8");
  return { path, value };
}

const SECRET_KEY_PATTERN = /(token|secret|password|passwd|api[-_]?key|credential)/i;

/** Mask credential-looking string fields before printing resolved config. */
export function redactConfigForDisplay(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redactConfigForDisplay);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      out[key] =
        SECRET_KEY_PATTERN.test(key) && typeof entry === "string"
          ? "[REDACTED]"
          : redactConfigForDisplay(entry);
    }
    return out;
  }
  return value;
}

export async function runConfigCommand(
  argv: string[],
  ctx: { cwd: string } = { cwd: process.cwd() },
): Promise<number> {
  const json = isJsonFlag(argv);
  const positional = argv.filter((arg) => !arg.startsWith("-"));
  const sub = positional[0];
  if (
    !sub ||
    sub === "help" ||
    argv.includes("--help") ||
    argv.includes("-h")
  ) {
    stdout.write(CONFIG_HELP);
    return 0;
  }
  const reportError = (code: JsonErrorCode, message: string): number => {
    if (json) stderr.write(`${JSON.stringify(fail(code, message))}\n`);
    else stderr.write(`dirgha config: ${message}\n`);
    return 1;
  };
  if (sub === "show") {
    const cfg = redactConfigForDisplay(await loadConfig(ctx.cwd));
    if (json) stdout.write(`${JSON.stringify(ok(cfg))}\n`);
    else stdout.write(`${JSON.stringify(cfg, null, 2)}\n`);
    return 0;
  }
  if (sub === "get") {
    const key = positional[1];
    if (!key) return reportError("INVALID_ARGUMENT", "get requires a key");
    const cfg = redactConfigForDisplay(await loadConfig(ctx.cwd));
    const value = getConfigValue(cfg, key);
    if (value === undefined) {
      return reportError("NOT_FOUND", `no config value at "${key}"`);
    }
    if (json) stdout.write(`${JSON.stringify(ok(value))}\n`);
    else if (value !== null && typeof value === "object") {
      stdout.write(`${JSON.stringify(value, null, 2)}\n`);
    } else stdout.write(`${String(value)}\n`);
    return 0;
  }
  if (sub === "set") {
    const key = positional[1];
    const value = positional.slice(2).join(" ");
    if (!key || value === "") {
      return reportError("INVALID_ARGUMENT", "set requires a key and a value");
    }
    try {
      const result = setUserConfigValue(key, value);
      if (json) {
        stdout.write(`${JSON.stringify(ok({ key, path: result.path }))}\n`);
      } else {
        stdout.write(`set ${key} in ${result.path}\n`);
      }
      return 0;
    } catch (err) {
      return reportError(
        "INVALID_ARGUMENT",
        err instanceof Error ? err.message : "could not write config",
      );
    }
  }
  stderr.write(`dirgha config: unknown command "${sub}"\n\n${CONFIG_HELP}`);
  return 1;
}

// ── User-level skill roots ────────────────────────────────────────────

export const USER_SKILL_COMPAT_ROOTS = [".claude/skills", ".agents/skills"] as const;

/**
 * User-level skill directories that exist on disk, in precedence order:
 * the dirgha root, the cross-agent compat roots, then `skills.roots`.
 * The skills loader consumes this list; project roots stay its own business.
 */
export function resolveUserSkillRoots(
  cfg?: Pick<DirghaConfig, "skills">,
  home: string = homedir(),
): string[] {
  const roots: string[] = [];
  const add = (dir: string): void => {
    if (existsSync(dir) && !roots.includes(dir)) roots.push(dir);
  };
  add(join(home, ".dirgha", "skills"));
  for (const relative of USER_SKILL_COMPAT_ROOTS) {
    add(join(home, relative));
  }
  for (const raw of cfg?.skills?.roots ?? []) {
    if (typeof raw !== "string" || raw.trim() === "") continue;
    const expanded = raw.startsWith("~")
      ? join(home, raw.slice(1))
      : resolve(raw);
    add(expanded);
  }
  return roots;
}
