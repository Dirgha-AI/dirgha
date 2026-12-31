/**
 * `dirgha import config` — bring another coding agent's project (or user)
 * configuration into Dirgha's own files.
 *
 * Read-only on the source: peer files are opened, never written, and no
 * credential or auth file is ever read. Dry-run by default: nothing is
 * written until `--apply`. Output is deterministic (sources and targets are
 * sorted) so two runs over the same inputs produce the same plan.
 *
 * Project scope (default, under --path):
 *   DIRGHA.md                    merged instruction files (CLAUDE.md, AGENTS.md,
 *                                GEMINI.md, .cursorrules, .windsurfrules, rules)
 *   .mcp.json                    merged MCP servers (the file loadProjectMcpServers reads)
 *   .dirgha/skills/<name>/…      skills copied from .claude/skills, .codex/skills
 *   .dirgha/agents/<name>.md     subagents converted from .claude/agents, .codex/agents
 *   .dirgha/commands/<name>.md   slash commands from .claude/commands
 *
 * User scope (--user, under --home):
 *   ~/.dirgha/mcp.json           merged user MCP servers
 *   ~/.dirgha/skills/<name>/…    user skills
 *   ~/.dirgha/agents/<name>.md   user subagents
 *   ~/.dirgha/commands/<name>.md user commands
 *
 * User-level instruction files are not imported: Dirgha reads project-level
 * DIRGHA.md only, so copying them into ~/.dirgha would create a file nothing
 * loads. The plan records that as a warning instead of pretending.
 */

import { existsSync, lstatSync, readdirSync, readFileSync, statSync } from "node:fs";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { asString, parseMarkdownDocument } from "../agents/frontmatter.js";
import { writePrivateFile } from "../utils/fs.js";
import { parseTomlSubset, type TomlTable } from "./toml.js";

export type ConfigSource = "claude" | "codex" | "cursor" | "gemini" | "windsurf";
export const CONFIG_SOURCES: readonly ConfigSource[] = [
  "claude",
  "codex",
  "cursor",
  "gemini",
  "windsurf",
];

export type ConfigScope = "project" | "user";
export type ConfigFileKind = "instructions" | "mcp" | "skill" | "agent" | "command";
export type ConfigFileAction = "create" | "update" | "unchanged" | "skip";

export interface PlannedConfigFile {
  /** Absolute target path. */
  path: string;
  /** Display path relative to the project directory (project) or home (user). */
  display: string;
  kind: ConfigFileKind;
  action: ConfigFileAction;
  reason?: string;
  /** Absolute source paths this target was built from. */
  sources: string[];
  /** Planned content for single-file targets. */
  content?: string;
  /** Planned files for directory targets (skills). */
  files?: Array<{ rel: string; content: Buffer }>;
  bytes: number;
  /** MCP targets: server names and transports only — never values. */
  mcpServers?: Array<{ name: string; transport: string; envKeys: string[]; hasBearerToken: boolean }>;
}

export interface ImportConfigPlan {
  cwd: string;
  home: string;
  scope: ConfigScope;
  sources: ConfigSource[];
  files: PlannedConfigFile[];
  skipped: Array<{ path: string; reason: string }>;
  warnings: string[];
}

export interface ImportConfigOptions {
  cwd: string;
  home?: string;
  sources?: ConfigSource[];
  scope?: ConfigScope;
  force?: boolean;
}

export interface ImportConfigApplyResult {
  written: string[];
  unchanged: string[];
  skipped: Array<{ path: string; reason: string }>;
}

const MAX_SOURCE_BYTES = 1024 * 1024;
const MAX_SKILL_FILES = 100;
const MAX_SKILL_BYTES = 1024 * 1024;
const PROJECT_MEMORY_CAP_BYTES = 8_000;
const IMPORT_START = "<!-- dirgha:import-config:start -->";
const IMPORT_END = "<!-- dirgha:import-config:end -->";
const NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;

/** Normalise a `--from` value; `all` and `*` select every source. */
export function parseConfigSources(raw: string | undefined): ConfigSource[] | "all" | null {
  if (raw === undefined || raw.trim() === "" || raw.trim().toLowerCase() === "all" || raw.trim() === "*") {
    return "all";
  }
  const out: ConfigSource[] = [];
  for (const part of raw.split(",")) {
    const key = part.trim().toLowerCase();
    if (!key) continue;
    let source: ConfigSource | null = null;
    if (key === "claude" || key === "claude-code" || key === "claude_code") source = "claude";
    else if (key === "codex" || key === "openai") source = "codex";
    else if (key === "cursor") source = "cursor";
    else if (key === "gemini" || key === "gemini-cli") source = "gemini";
    else if (key === "windsurf" || key === "codeium") source = "windsurf";
    if (!source) return null;
    if (!out.includes(source)) out.push(source);
  }
  return out.length > 0 ? out : null;
}

function readText(path: string, warnings?: string[], label?: string): string | null {
  try {
    const info = statSync(path);
    if (!info.isFile()) return null;
    if (info.size > MAX_SOURCE_BYTES) {
      warnings?.push(
        `${label ?? path}: file is ${info.size} bytes, over the ${MAX_SOURCE_BYTES}-byte limit; skipped`,
      );
      return null;
    }
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

function readJson(path: string, warnings?: string[], label?: string): unknown {
  const text = readText(path, warnings, label);
  if (text === null) return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

/** Read an existing import target; distinguishes "missing" from "too large to rewrite safely". */
function readExistingTarget(path: string): { text: string | null; tooLarge: boolean } {
  try {
    const info = statSync(path);
    if (!info.isFile()) return { text: null, tooLarge: false };
    if (info.size > MAX_SOURCE_BYTES) return { text: null, tooLarge: true };
    return { text: readFileSync(path, "utf8"), tooLarge: false };
  } catch {
    return { text: null, tooLarge: false };
  }
}

/** True when a directory component between `base` and `target` is a symlink. */
function hasSymlinkDirComponent(base: string, target: string): boolean {
  const rel = relative(base, target);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) return false;
  const parts = rel.split(sep).filter(Boolean);
  let current = base;
  for (let i = 0; i < parts.length - 1; i += 1) {
    current = join(current, parts[i]!);
    try {
      if (lstatSync(current).isSymbolicLink()) return true;
    } catch {
      return false;
    }
  }
  return false;
}

/** JSON with object keys sorted recursively, for order-insensitive equality. */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

function byCodePoint(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function listFiles(dir: string, suffix: string): string[] {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.toLowerCase().endsWith(suffix))
      .map((entry) => join(dir, entry.name))
      .sort(byCodePoint);
  } catch {
    return [];
  }
}

function listDirs(dir: string): string[] {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => join(dir, entry.name))
      .sort(byCodePoint);
  } catch {
    return [];
  }
}

function displayPath(target: string, base: string): string {
  const rel = relative(base, target);
  return rel && !rel.startsWith("..") ? rel : target;
}

function decideFileAction(
  existing: string | null,
  next: string,
  force: boolean,
): { action: ConfigFileAction; reason?: string } {
  if (existing === null) return { action: "create" };
  if (existing === next) return { action: "unchanged" };
  if (force) return { action: "update" };
  return { action: "skip", reason: "already exists with different content (pass --force to overwrite)" };
}

// ---------------------------------------------------------------------------
// Instructions → DIRGHA.md
// ---------------------------------------------------------------------------

interface InstructionBlock {
  source: ConfigSource;
  path: string;
  label: string;
  content: string;
}

function collectInstructionBlocks(
  cwd: string,
  sources: readonly ConfigSource[],
  warnings: string[],
): InstructionBlock[] {
  const blocks: InstructionBlock[] = [];
  const add = (source: ConfigSource, path: string, label: string): void => {
    const content = readText(path, warnings, label);
    if (content === null) return;
    const trimmed = content.trim();
    if (!trimmed) return;
    blocks.push({ source, path, label, content: trimmed });
  };
  for (const source of sources) {
    if (source === "claude") {
      add("claude", join(cwd, "CLAUDE.md"), "CLAUDE.md");
      add("claude", join(cwd, ".claude", "CLAUDE.md"), ".claude/CLAUDE.md");
    } else if (source === "codex") {
      add("codex", join(cwd, "AGENTS.md"), "AGENTS.md");
      add("codex", join(cwd, ".codex", "AGENTS.md"), ".codex/AGENTS.md");
    } else if (source === "cursor") {
      add("cursor", join(cwd, ".cursorrules"), ".cursorrules");
      for (const file of listFiles(join(cwd, ".cursor", "rules"), ".mdc")) {
        add("cursor", file, `.cursor/rules/${basename(file)}`);
      }
    } else if (source === "gemini") {
      add("gemini", join(cwd, "GEMINI.md"), "GEMINI.md");
    } else if (source === "windsurf") {
      add("windsurf", join(cwd, ".windsurfrules"), ".windsurfrules");
      for (const file of listFiles(join(cwd, ".windsurf", "rules"), ".md")) {
        add("windsurf", file, `.windsurf/rules/${basename(file)}`);
      }
    }
  }
  if (blocks.length === 0) {
    warnings.push("no instruction files found (CLAUDE.md, AGENTS.md, GEMINI.md, .cursorrules, .windsurfrules, rules/)");
  }
  return blocks;
}

function renderInstructionSection(blocks: readonly InstructionBlock[]): string {
  const lines: string[] = [
    IMPORT_START,
    "## Imported instructions",
    "",
    `> Imported by \`dirgha import config\` from: ${blocks.map((block) => block.label).join(", ")}.`,
    "> Re-running the import replaces this block; edit freely outside it.",
    "",
  ];
  for (const block of blocks) {
    lines.push(`### From ${block.label}`, "", block.content, "");
  }
  lines.push(IMPORT_END);
  return lines.join("\n");
}

function planInstructions(
  cwd: string,
  blocks: readonly InstructionBlock[],
  force: boolean,
  warnings: string[],
): PlannedConfigFile | null {
  if (blocks.length === 0) return null;
  const target = join(cwd, "DIRGHA.md");
  const section = renderInstructionSection(blocks);
  const existingTarget = readExistingTarget(target);
  const existing = existingTarget.text;
  let next: string;
  let action: ConfigFileAction;
  let reason: string | undefined;
  const startIndex = existing === null ? -1 : existing.indexOf(IMPORT_START);
  const endIndex =
    existing === null || startIndex === -1
      ? -1
      : existing.indexOf(IMPORT_END, startIndex + IMPORT_START.length);
  if (existingTarget.tooLarge) {
    next = "";
    action = "skip";
    reason = `DIRGHA.md is larger than ${MAX_SOURCE_BYTES} bytes; not modified`;
  } else if (existing === null) {
    next = `# DIRGHA.md\n\n${section}\n`;
    action = "create";
  } else if (startIndex !== -1 && endIndex !== -1) {
    const end = endIndex + IMPORT_END.length;
    next = `${existing.slice(0, startIndex)}${section}${existing.slice(end)}`;
    if (!next.endsWith("\n")) next += "\n";
    action = next === existing ? "unchanged" : "update";
  } else if (force) {
    next = `${existing.trimEnd()}\n\n${section}\n`;
    action = "update";
  } else {
    next = existing;
    action = "skip";
    reason = "DIRGHA.md already exists (pass --force to append the imported instructions)";
  }
  const bytes = Buffer.byteLength(next, "utf8");
  if (bytes > PROJECT_MEMORY_CAP_BYTES) {
    warnings.push(
      `DIRGHA.md would be ${bytes} bytes; Dirgha reads the first ${PROJECT_MEMORY_CAP_BYTES} bytes of project memory — trim it or move detail into docs`,
    );
  }
  return {
    path: target,
    display: "DIRGHA.md",
    kind: "instructions",
    action,
    ...(reason ? { reason } : {}),
    sources: blocks.map((block) => block.path),
    content: next,
    bytes,
  };
}

// ---------------------------------------------------------------------------
// MCP servers → .mcp.json (project) / ~/.dirgha/mcp.json (user)
// ---------------------------------------------------------------------------

function normalizeMcpServer(
  raw: unknown,
  warnings: string[],
  label: string,
): Record<string, unknown> | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const entry = raw as Record<string, unknown>;
  if (typeof entry.command === "string" && entry.command.trim()) {
    const out: Record<string, unknown> = { type: "stdio", command: entry.command.trim() };
    if (Array.isArray(entry.args)) {
      out.args = entry.args.filter((arg): arg is string => typeof arg === "string");
    }
    if (entry.env && typeof entry.env === "object" && !Array.isArray(entry.env)) {
      const env: Record<string, string> = {};
      for (const [key, value] of Object.entries(entry.env as Record<string, unknown>)) {
        if (typeof value === "string") env[key] = value;
      }
      if (Object.keys(env).length > 0) out.env = env;
    }
    return out;
  }
  if (typeof entry.url === "string" && entry.url.trim()) {
    if (typeof entry.type === "string" && entry.type.toLowerCase() === "sse") {
      warnings.push(`${label}: SSE transport is not supported by Dirgha's MCP client; imported as http`);
    }
    const out: Record<string, unknown> = { type: "http", url: entry.url.trim() };
    let token: string | undefined;
    if (typeof entry.bearerToken === "string" && entry.bearerToken.trim()) {
      token = entry.bearerToken.trim();
    }
    const headers = entry.headers ?? entry.http_headers;
    if (headers && typeof headers === "object" && !Array.isArray(headers)) {
      for (const [name, value] of Object.entries(headers as Record<string, unknown>)) {
        if (typeof value !== "string") continue;
        if (name.toLowerCase() === "authorization") {
          const match = /^Bearer\s+(.+)$/i.exec(value.trim());
          if (match?.[1] && !token) token = match[1].trim();
        } else {
          warnings.push(`${label}: header '${name}' is not supported by Dirgha's MCP client and was dropped`);
        }
      }
    }
    if (token) out.bearerToken = token;
    return out;
  }
  return null;
}

function mcpServersFromJson(
  raw: unknown,
  warnings: string[],
  label: string,
): Record<string, Record<string, unknown>> {
  const out: Record<string, Record<string, unknown>> = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  const servers = (raw as Record<string, unknown>).mcpServers;
  if (!servers || typeof servers !== "object" || Array.isArray(servers)) return out;
  for (const [name, entry] of Object.entries(servers as Record<string, unknown>)) {
    const normalized = normalizeMcpServer(entry, warnings, `${label} (${name})`);
    if (normalized) out[name] = normalized;
    else warnings.push(`${label}: MCP server '${name}' has neither command nor url; skipped`);
  }
  return out;
}

function mcpServersFromCodexToml(
  tomlText: string,
  warnings: string[],
  label: string,
): Record<string, Record<string, unknown>> {
  const out: Record<string, Record<string, unknown>> = {};
  let root: TomlTable;
  try {
    root = parseTomlSubset(tomlText);
  } catch (error) {
    warnings.push(`${label}: could not parse TOML (${error instanceof Error ? error.message : String(error)}); MCP servers skipped`);
    return out;
  }
  const table = root.mcp_servers;
  if (!table || typeof table !== "object" || Array.isArray(table)) return out;
  for (const [name, raw] of Object.entries(table as TomlTable)) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const rec = raw as Record<string, unknown>;
    if (rec.enabled === false) {
      warnings.push(`${label}: MCP server '${name}' is disabled in Codex config; skipped`);
      continue;
    }
    const peer: Record<string, unknown> = {};
    if (typeof rec.command === "string") peer.command = rec.command;
    if (Array.isArray(rec.args)) peer.args = rec.args.filter((arg): arg is string => typeof arg === "string");
    if (rec.env && typeof rec.env === "object" && !Array.isArray(rec.env)) peer.env = rec.env;
    if (typeof rec.url === "string") peer.url = rec.url;
    if (rec.http_headers && typeof rec.http_headers === "object") peer.headers = rec.http_headers;
    if (typeof rec.bearer_token === "string") peer.bearerToken = rec.bearer_token;
    const normalized = normalizeMcpServer(peer, warnings, `${label} (${name})`);
    if (normalized) out[name] = normalized;
    else warnings.push(`${label}: MCP server '${name}' has neither command nor url; skipped`);
  }
  return out;
}

interface McpCandidate {
  name: string;
  entry: Record<string, unknown>;
  source: ConfigSource;
  path: string;
}

function collectMcpCandidates(
  scope: ConfigScope,
  cwd: string,
  home: string,
  sources: readonly ConfigSource[],
  warnings: string[],
): McpCandidate[] {
  const candidates: McpCandidate[] = [];
  const push = (source: ConfigSource, path: string, servers: Record<string, Record<string, unknown>>): void => {
    for (const [name, entry] of Object.entries(servers)) {
      candidates.push({ name, entry, source, path });
    }
  };
  for (const source of sources) {
    if (scope === "project") {
      if (source === "claude") {
        // .mcp.json is already read natively by loadProjectMcpServers; it is
        // the merge target, never a source to rewrite.
        if (existsSync(join(cwd, ".mcp.json"))) {
          warnings.push(".mcp.json is already read by Dirgha natively; its servers are left in place");
        }
      } else if (source === "cursor") {
        const path = join(cwd, ".cursor", "mcp.json");
        push(source, path, mcpServersFromJson(readJson(path, warnings, ".cursor/mcp.json"), warnings, ".cursor/mcp.json"));
      } else if (source === "gemini") {
        const path = join(cwd, ".gemini", "settings.json");
        push(source, path, mcpServersFromJson(readJson(path, warnings, ".gemini/settings.json"), warnings, ".gemini/settings.json"));
      } else if (source === "codex") {
        const path = join(cwd, ".codex", "config.toml");
        const text = readText(path, warnings, ".codex/config.toml");
        if (text !== null) push(source, path, mcpServersFromCodexToml(text, warnings, ".codex/config.toml"));
      }
    } else {
      if (source === "claude") {
        const path = join(home, ".claude.json");
        push(source, path, mcpServersFromJson(readJson(path, warnings, "~/.claude.json"), warnings, "~/.claude.json"));
      } else if (source === "cursor") {
        const path = join(home, ".cursor", "mcp.json");
        push(source, path, mcpServersFromJson(readJson(path, warnings, "~/.cursor/mcp.json"), warnings, "~/.cursor/mcp.json"));
      } else if (source === "gemini") {
        const path = join(home, ".gemini", "settings.json");
        push(source, path, mcpServersFromJson(readJson(path, warnings, "~/.gemini/settings.json"), warnings, "~/.gemini/settings.json"));
      } else if (source === "codex") {
        const path = join(home, ".codex", "config.toml");
        const text = readText(path, warnings, "~/.codex/config.toml");
        if (text !== null) push(source, path, mcpServersFromCodexToml(text, warnings, "~/.codex/config.toml"));
      } else if (source === "windsurf") {
        const path = join(home, ".codeium", "windsurf", "mcp_config.json");
        push(source, path, mcpServersFromJson(readJson(path, warnings, "~/.codeium/windsurf/mcp_config.json"), warnings, "~/.codeium/windsurf/mcp_config.json"));
      }
    }
  }
  return candidates;
}

function stableJson(value: unknown): string {
  return JSON.stringify(value, null, 2);
}

function planMcp(
  scope: ConfigScope,
  cwd: string,
  home: string,
  candidates: readonly McpCandidate[],
  force: boolean,
  warnings: string[],
): PlannedConfigFile | null {
  if (candidates.length === 0) return null;
  const target = scope === "project" ? join(cwd, ".mcp.json") : join(home, ".dirgha", "mcp.json");
  const base = scope === "project" ? cwd : home;
  const existingTarget = readExistingTarget(target);
  const existingText = existingTarget.text;
  const skipExisting = (reason: string): PlannedConfigFile => ({
    path: target,
    display: displayPath(target, base),
    kind: "mcp",
    action: "skip",
    reason,
    sources: [...new Set(candidates.map((candidate) => candidate.path))].sort(),
    bytes: Buffer.byteLength(existingText ?? "", "utf8"),
  });
  if (existingTarget.tooLarge) {
    return skipExisting(`existing file is larger than ${MAX_SOURCE_BYTES} bytes; not modified`);
  }
  let existingServers: Record<string, unknown> = {};
  let extraKeys: Record<string, unknown> = {};
  if (existingText !== null) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(existingText) as unknown;
    } catch {
      return skipExisting("existing file is not valid JSON; not modified");
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return skipExisting("existing file is not a JSON object; not modified");
    }
    const record = parsed as Record<string, unknown>;
    if (scope === "project") {
      const servers = record.mcpServers;
      if (servers !== undefined && (!servers || typeof servers !== "object" || Array.isArray(servers))) {
        return skipExisting("existing mcpServers is not an object; not modified");
      }
      existingServers = (servers as Record<string, unknown> | undefined) ?? {};
      extraKeys = Object.fromEntries(Object.entries(record).filter(([key]) => key !== "mcpServers"));
    } else {
      existingServers = record;
    }
  }

  const merged: Record<string, unknown> = { ...existingServers };
  const seen = new Map<string, McpCandidate>();
  const skipped: string[] = [];
  for (const candidate of candidates) {
    const prior = seen.get(candidate.name);
    if (prior) {
      warnings.push(
        `MCP server '${candidate.name}' from ${candidate.path} ignored (already provided by ${prior.path})`,
      );
      continue;
    }
    seen.set(candidate.name, candidate);
    const current = existingServers[candidate.name];
    if (current !== undefined) {
      if (canonicalJson(current) === canonicalJson(candidate.entry)) continue;
      if (!force) {
        skipped.push(candidate.name);
        continue;
      }
    }
    merged[candidate.name] = candidate.entry;
  }
  const sortedMerged: Record<string, unknown> = {};
  for (const name of Object.keys(merged).sort()) sortedMerged[name] = merged[name];
  const document = scope === "project" ? { ...extraKeys, mcpServers: sortedMerged } : sortedMerged;
  const next = `${stableJson(document)}\n`;
  const changed = next !== existingText;
  const action: ConfigFileAction =
    existingText === null ? "create" : changed ? "update" : skipped.length > 0 ? "skip" : "unchanged";
  const reason =
    skipped.length > 0
      ? `server(s) ${skipped.join(", ")} already defined with different settings (pass --force to overwrite)`
      : undefined;
  const mcpServers = Object.entries(sortedMerged).map(([name, raw]) => {
      const entry = (raw ?? {}) as Record<string, unknown>;
      const env = entry.env && typeof entry.env === "object" && !Array.isArray(entry.env)
        ? Object.keys(entry.env as Record<string, unknown>).sort()
        : [];
      const headers = entry.headers && typeof entry.headers === "object" && !Array.isArray(entry.headers)
        ? (entry.headers as Record<string, unknown>)
        : {};
      const authHeader = Object.entries(headers).find(([key]) => key.toLowerCase() === "authorization")?.[1];
      const hasBearerToken =
        (typeof entry.bearerToken === "string" && entry.bearerToken.length > 0) ||
        (typeof authHeader === "string" && /^Bearer\s+\S+/i.test(authHeader.trim()));
      return {
        name,
        transport: typeof entry.type === "string" ? entry.type : "stdio",
        envKeys: env,
        hasBearerToken,
      };
    });
  return {
    path: target,
    display: displayPath(target, base),
    kind: "mcp",
    action,
    ...(reason ? { reason } : {}),
    sources: [...new Set(candidates.map((candidate) => candidate.path))].sort(),
    content: next,
    bytes: Buffer.byteLength(next, "utf8"),
    mcpServers,
  };
}

// ---------------------------------------------------------------------------
// Skills, agents, commands
// ---------------------------------------------------------------------------

interface SkillCandidate {
  name: string;
  dir: string;
  source: ConfigSource;
}

function collectSkillCandidates(
  scope: ConfigScope,
  cwd: string,
  home: string,
  sources: readonly ConfigSource[],
  warnings: string[],
): SkillCandidate[] {
  const out: SkillCandidate[] = [];
  const roots: Array<{ source: ConfigSource; dir: string }> = [];
  for (const source of sources) {
    if (source === "claude") {
      roots.push({ source, dir: scope === "project" ? join(cwd, ".claude", "skills") : join(home, ".claude", "skills") });
    } else if (source === "codex") {
      roots.push({ source, dir: scope === "project" ? join(cwd, ".codex", "skills") : join(home, ".codex", "skills") });
    }
  }
  for (const { source, dir } of roots) {
    for (const skillDir of listDirs(dir)) {
      const name = basename(skillDir);
      if (!NAME_PATTERN.test(name)) {
        warnings.push(`skill directory '${skillDir}' has an invalid name; skipped`);
        continue;
      }
      if (!existsSync(join(skillDir, "SKILL.md"))) continue;
      out.push({ name, dir: skillDir, source });
    }
  }
  return out;
}

function readSkillFiles(dir: string, warnings: string[]): Array<{ rel: string; content: Buffer }> {
  const files: Array<{ rel: string; content: Buffer }> = [];
  let total = 0;
  const walk = (current: string, prefix: string): void => {
    let entries: import("node:fs").Dirent[];
    try {
      entries = readdirSync(current, { withFileTypes: true }).sort((a, b) => byCodePoint(a.name, b.name));
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const full = join(current, entry.name);
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (entry.name === "node_modules" || entry.name === ".git") continue;
        walk(full, rel);
        continue;
      }
      if (!entry.isFile()) continue;
      if (files.length >= MAX_SKILL_FILES) {
        warnings.push(`skill '${basename(dir)}' has more than ${MAX_SKILL_FILES} files; extra files skipped`);
        return;
      }
      const info = statSync(full);
      if (total + info.size > MAX_SKILL_BYTES) {
        warnings.push(`skill '${basename(dir)}' exceeds ${MAX_SKILL_BYTES} bytes; extra files skipped`);
        return;
      }
      total += info.size;
      files.push({ rel, content: readFileSync(full) });
    }
  };
  walk(dir, "");
  return files;
}

function planSkills(
  scope: ConfigScope,
  cwd: string,
  home: string,
  candidates: readonly SkillCandidate[],
  force: boolean,
  warnings: string[],
): PlannedConfigFile[] {
  const base = scope === "project" ? cwd : home;
  const targetRoot = scope === "project" ? join(cwd, ".dirgha", "skills") : join(home, ".dirgha", "skills");
  const planned: PlannedConfigFile[] = [];
  for (const candidate of candidates) {
    const files = readSkillFiles(candidate.dir, warnings);
    if (files.length === 0) continue;
    const targetDir = join(targetRoot, candidate.name);
    let action: ConfigFileAction = "create";
    let reason: string | undefined;
    let bytes = 0;
    for (const file of files) {
      bytes += file.content.length;
      const target = join(targetDir, file.rel);
      let existing: Buffer | null = null;
      try {
        existing = readFileSync(target);
      } catch {
        existing = null;
      }
      if (existing === null) continue;
      if (existing.equals(file.content)) continue;
      if (force) {
        action = "update";
      } else {
        action = "skip";
        reason = `${displayPath(target, base)} already exists with different content (pass --force to overwrite)`;
        break;
      }
    }
    if (action === "create") {
      // Every target file already existed and matched.
      const allExist = files.every((file) => existsSync(join(targetDir, file.rel)));
      if (allExist) action = "unchanged";
    }
    planned.push({
      path: targetDir,
      display: `${displayPath(targetDir, base)}/`,
      kind: "skill",
      action,
      ...(reason ? { reason } : {}),
      sources: [candidate.dir],
      files,
      bytes,
    });
  }
  return planned;
}

const CLAUDE_TOOL_MAP: Record<string, string> = {
  read: "fs_read",
  write: "fs_write",
  edit: "fs_edit",
  multiedit: "fs_edit",
  notebookedit: "fs_edit",
  bash: "shell",
  grep: "search_grep",
  glob: "search_glob",
  ls: "fs_ls",
};

function mapClaudeTools(raw: unknown, warnings: string[], label: string): string[] | undefined {
  if (raw === undefined) return ["*"];
  const list = Array.isArray(raw)
    ? raw.filter((item): item is string => typeof item === "string")
    : typeof raw === "string"
      ? raw.split(",").map((item) => item.trim()).filter(Boolean)
      : [];
  if (list.some((tool) => tool.trim() === "*")) return ["*"];
  const mapped: string[] = [];
  for (const tool of list) {
    const target = CLAUDE_TOOL_MAP[tool.toLowerCase()];
    if (target) {
      if (!mapped.includes(target)) mapped.push(target);
    } else {
      warnings.push(`${label}: tool '${tool}' has no Dirgha equivalent and was dropped`);
    }
  }
  return mapped.length > 0 ? mapped : undefined;
}

function renderAgentMarkdown(opts: {
  name: string;
  description: string;
  tools?: string[];
  body: string;
}): string {
  const lines = ["---", `name: ${opts.name}`, `description: ${JSON.stringify(opts.description)}`];
  if (opts.tools && opts.tools.length > 0) lines.push(`tools: [${opts.tools.join(", ")}]`);
  lines.push("---", opts.body.trim(), "");
  return lines.join("\n");
}

function convertClaudeAgent(
  text: string,
  fallbackName: string,
  warnings: string[],
  label: string,
): { content: string; name: string } | { error: string } {
  let doc: ReturnType<typeof parseMarkdownDocument>;
  try {
    doc = parseMarkdownDocument(text);
  } catch (error) {
    return { error: `invalid frontmatter: ${error instanceof Error ? error.message : String(error)}` };
  }
  const name = asString(doc.data.name) ?? fallbackName;
  if (!NAME_PATTERN.test(name)) return { error: `invalid agent name '${name}'` };
  const description = asString(doc.data.description) ?? `Imported agent ${name}`;
  const body = doc.body.trim();
  if (!body) return { error: "agent has no prompt body" };
  const tools = mapClaudeTools(doc.data.tools, warnings, label);
  const model = asString(doc.data.model);
  if (model && model.toLowerCase() !== "inherit") {
    warnings.push(`${label}: model '${model}' is a peer alias; set a Dirgha model id on the imported agent`);
  }
  return { content: renderAgentMarkdown({ name, description, tools, body }), name };
}

function convertCodexAgentToml(
  text: string,
  fallbackName: string,
  warnings: string[],
  label: string,
): { content: string; name: string } | { error: string } {
  let root: TomlTable;
  try {
    root = parseTomlSubset(text);
  } catch (error) {
    return { error: `invalid TOML: ${error instanceof Error ? error.message : String(error)}` };
  }
  const name = typeof root.name === "string" && root.name.trim() ? root.name.trim() : fallbackName;
  if (!NAME_PATTERN.test(name)) return { error: `invalid agent name '${name}'` };
  const description =
    typeof root.description === "string" && root.description.trim()
      ? root.description.trim()
      : `Imported agent ${name}`;
  const body =
    typeof root.developer_instructions === "string"
      ? root.developer_instructions
      : typeof root.instructions === "string"
        ? root.instructions
        : "";
  if (!body.trim()) return { error: "agent has no developer_instructions" };
  if (typeof root.model === "string" && root.model.trim()) {
    warnings.push(`${label}: model '${root.model.trim()}' is a peer model id; set a Dirgha model id on the imported agent`);
  }
  return {
    content: renderAgentMarkdown({ name, description, tools: ["*"], body }),
    name,
  };
}

function rawFrontmatterLine(text: string, key: string): string | undefined {
  const normalized = text.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
  const lines = normalized.split("\n");
  if (lines[0]?.trim() !== "---") return undefined;
  for (let i = 1; i < lines.length; i += 1) {
    if (lines[i]!.trim() === "---") break;
    const match = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(lines[i]!.trim());
    if (match && match[1] === key) return match[2]!.trim();
  }
  return undefined;
}

function convertClaudeCommand(
  text: string,
  fallbackName: string,
): { content: string; name: string } | { error: string } {
  let doc: ReturnType<typeof parseMarkdownDocument>;
  try {
    doc = parseMarkdownDocument(text);
  } catch (error) {
    return { error: `invalid frontmatter: ${error instanceof Error ? error.message : String(error)}` };
  }
  const name = asString(doc.data.name) ?? fallbackName;
  if (!NAME_PATTERN.test(name)) return { error: `invalid command name '${name}'` };
  const body = doc.body.trim();
  if (!body) return { error: "command has no prompt body" };
  const description = asString(doc.data.description) ?? `Imported command ${name}`;
  const hint = rawFrontmatterLine(text, "argument-hint") ?? rawFrontmatterLine(text, "argument_hint");
  const args = hint
    ? (hint.match(/[[<]([^\]>]+)[\]>]/g) ?? [])
        .flatMap((group) => group.slice(1, -1).split(/[\s,]+/))
        .map((item) => item.trim())
        .filter((item) => /^[A-Za-z0-9_.-]+$/.test(item))
    : [];
  const lines = ["---", `name: ${name}`, `description: ${JSON.stringify(description)}`];
  if (args.length > 0) lines.push(`arguments: [${args.join(", ")}]`);
  lines.push("---", body, "");
  return { content: lines.join("\n"), name };
}

interface FileCandidate {
  kind: "agent" | "command";
  name: string;
  path: string;
  content: string;
}

function collectAgentAndCommandCandidates(
  scope: ConfigScope,
  cwd: string,
  home: string,
  sources: readonly ConfigSource[],
  warnings: string[],
): FileCandidate[] {
  const out: FileCandidate[] = [];
  const addMarkdown = (
    kind: "agent" | "command",
    source: ConfigSource,
    dir: string,
    convert: (text: string, fallback: string) => { content: string; name: string } | { error: string },
  ): void => {
    for (const file of listFiles(dir, ".md")) {
      const fallback = basename(file).replace(/\.md$/i, "");
      const text = readText(file, warnings, file);
      if (text === null) continue;
      const converted = convert(text, fallback);
      if ("error" in converted) {
        warnings.push(`${file}: ${converted.error}; skipped`);
        continue;
      }
      out.push({ kind, name: converted.name, path: file, content: converted.content });
    }
  };
  const addCodexAgents = (dir: string): void => {
    for (const file of listFiles(dir, ".toml")) {
      const fallback = basename(file).replace(/\.toml$/i, "");
      const text = readText(file, warnings, file);
      if (text === null) continue;
      const converted = convertCodexAgentToml(text, fallback, warnings, file);
      if ("error" in converted) {
        warnings.push(`${file}: ${converted.error}; skipped`);
        continue;
      }
      out.push({ kind: "agent", name: converted.name, path: file, content: converted.content });
    }
  };
  for (const source of sources) {
    if (source === "claude") {
      const base = scope === "project" ? join(cwd, ".claude") : join(home, ".claude");
      addMarkdown("agent", source, join(base, "agents"), (text, fallback) =>
        convertClaudeAgent(text, fallback, warnings, `${source}:${fallback}`),
      );
      addMarkdown("command", source, join(base, "commands"), (text, fallback) =>
        convertClaudeCommand(text, fallback),
      );
    } else if (source === "codex") {
      if (scope === "project") {
        addCodexAgents(join(cwd, ".codex", "agents"));
      } else {
        addCodexAgents(join(home, ".codex", "agents"));
        addMarkdown("command", source, join(home, ".codex", "prompts"), (text, fallback) =>
          convertClaudeCommand(text, fallback),
        );
      }
    }
  }
  return out;
}

function planFileCandidates(
  scope: ConfigScope,
  cwd: string,
  home: string,
  candidates: readonly FileCandidate[],
  force: boolean,
  warnings: string[],
): PlannedConfigFile[] {
  const base = scope === "project" ? cwd : home;
  const root = scope === "project" ? join(cwd, ".dirgha") : join(home, ".dirgha");
  const planned: PlannedConfigFile[] = [];
  const seen = new Map<string, string>();
  for (const candidate of candidates) {
    const key = `${candidate.kind}:${candidate.name}`;
    const prior = seen.get(key);
    if (prior) {
      warnings.push(
        `${candidate.kind} '${candidate.name}' from ${candidate.path} ignored (already provided by ${prior})`,
      );
      continue;
    }
    seen.set(key, candidate.path);
    const target = join(root, candidate.kind === "agent" ? "agents" : "commands", `${candidate.name}.md`);
    const existingTarget = readExistingTarget(target);
    if (existingTarget.tooLarge) {
      planned.push({
        path: target,
        display: displayPath(target, base),
        kind: candidate.kind,
        action: "skip",
        reason: `existing file is larger than ${MAX_SOURCE_BYTES} bytes; not modified`,
        sources: [candidate.path],
        content: candidate.content,
        bytes: Buffer.byteLength(candidate.content, "utf8"),
      });
      continue;
    }
    const { action, reason } = decideFileAction(existingTarget.text, candidate.content, force);
    planned.push({
      path: target,
      display: displayPath(target, base),
      kind: candidate.kind,
      action,
      ...(reason ? { reason } : {}),
      sources: [candidate.path],
      content: candidate.content,
      bytes: Buffer.byteLength(candidate.content, "utf8"),
    });
  }
  return planned;
}

// ---------------------------------------------------------------------------
// Plan + apply
// ---------------------------------------------------------------------------

/** Build a deterministic import plan without writing anything. */
export function planConfigImport(options: ImportConfigOptions): ImportConfigPlan {
  const cwd = resolve(options.cwd);
  const home = resolve(options.home ?? homedir());
  const scope: ConfigScope = options.scope ?? "project";
  const sources = [...(options.sources ?? CONFIG_SOURCES)];
  const force = options.force === true;
  const warnings: string[] = [];
  const files: PlannedConfigFile[] = [];

  if (scope === "user") {
    warnings.push(
      "user-level instruction files are not imported: Dirgha reads project-level DIRGHA.md only (run without --user to import instructions into this project)",
    );
  } else {
    const blocks = collectInstructionBlocks(cwd, sources, warnings);
    const instructions = planInstructions(cwd, blocks, force, warnings);
    if (instructions) files.push(instructions);
  }

  const mcp = planMcp(scope, cwd, home, collectMcpCandidates(scope, cwd, home, sources, warnings), force, warnings);
  if (mcp) files.push(mcp);

  files.push(...planSkills(scope, cwd, home, collectSkillCandidates(scope, cwd, home, sources, warnings), force, warnings));
  files.push(
    ...planFileCandidates(
      scope,
      cwd,
      home,
      collectAgentAndCommandCandidates(scope, cwd, home, sources, warnings),
      force,
      warnings,
    ),
  );

  const base = scope === "project" ? cwd : home;
  for (const file of files) {
    if (file.action === "skip" || file.action === "unchanged") continue;
    const targets = file.files
      ? file.files.map((entry) => join(file.path, entry.rel))
      : [file.path];
    if (targets.some((target) => hasSymlinkDirComponent(base, target))) {
      file.action = "skip";
      file.reason = "target path contains a symlinked directory; not written";
    }
  }

  files.sort((a, b) => a.display.localeCompare(b.display));
  return {
    cwd,
    home,
    scope,
    sources,
    files,
    skipped: files
      .filter((file) => file.action === "skip")
      .map((file) => ({ path: file.display, reason: file.reason ?? "skipped" })),
    warnings,
  };
}

/**
 * Write one target file. A symlink at the target path is replaced with a
 * regular file (temp file + rename) instead of writing through the link.
 */
async function writeTargetFile(target: string, content: string | Buffer): Promise<void> {
  await mkdir(dirname(target), { recursive: true });
  if (target === join(homedir(), ".dirgha", "mcp.json")) {
    await writePrivateFile(target, typeof content === "string" ? content : content.toString("utf8"));
    return;
  }
  let isSymlink = false;
  try {
    isSymlink = lstatSync(target).isSymbolicLink();
  } catch {
    isSymlink = false;
  }
  if (!isSymlink) {
    await writeFile(target, content);
    return;
  }
  const temp = join(
    dirname(target),
    `.${basename(target)}.dirgha-import-${process.pid}-${Date.now()}.tmp`,
  );
  await writeFile(temp, content);
  await rename(temp, target);
}

/** Write every create/update target in the plan. Never touches sources. */
export async function applyConfigImport(plan: ImportConfigPlan): Promise<ImportConfigApplyResult> {
  const written: string[] = [];
  const unchanged: string[] = [];
  const skipped: Array<{ path: string; reason: string }> = [];
  for (const file of plan.files) {
    if (file.action === "skip") {
      skipped.push({ path: file.display, reason: file.reason ?? "skipped" });
      continue;
    }
    if (file.action === "unchanged") {
      unchanged.push(file.display);
      continue;
    }
    if (file.files) {
      for (const entry of file.files) {
        const target = join(file.path, entry.rel);
        await writeTargetFile(target, entry.content);
      }
      written.push(file.display);
      continue;
    }
    if (file.content === undefined) continue;
    await writeTargetFile(file.path, file.content);
    written.push(file.display);
  }
  return { written, unchanged, skipped };
}

/** Plain-text rendering of a plan for the CLI (dry run and applied). */
export function renderConfigImportPlan(plan: ImportConfigPlan, applied = false): string {
  const lines: string[] = [];
  const scopeLabel = plan.scope === "project" ? "project scope" : "user scope";
  lines.push(
    `Import config ${applied ? "result" : "plan (dry run)"} — ${scopeLabel}, sources: ${plan.sources.join(", ")}`,
  );
  if (plan.files.length === 0) {
    lines.push("  nothing to import");
  }
  for (const file of plan.files) {
    const detail: string[] = [];
    if (file.kind === "instructions") detail.push(`${file.sources.length} file(s)`);
    if (file.kind === "mcp" && file.mcpServers) {
      detail.push(
        `${file.mcpServers.length} server(s): ${file.mcpServers
          .map((server) => `${server.name} (${server.transport}${server.envKeys.length ? `, env: ${server.envKeys.join(",")}` : ""}${server.hasBearerToken ? ", bearer" : ""})`)
          .join(", ")}`,
      );
    }
    if (file.kind === "skill" && file.files) detail.push(`${file.files.length} file(s)`);
    detail.push(`${file.bytes} B`);
    if (file.reason) detail.push(`— ${file.reason}`);
    lines.push(`  ${file.action.padEnd(9)} ${file.display}  (${detail.join("; ")})`);
  }
  for (const warning of plan.warnings) lines.push(`  warning: ${warning}`);
  if (!applied) {
    const writable = plan.files.filter((file) => file.action === "create" || file.action === "update").length;
    lines.push(
      writable > 0
        ? `Nothing was written. Re-run with --apply to write ${writable} target(s).`
        : "Nothing was written; no target needs changes.",
    );
  }
  return `${lines.join("\n")}\n`;
}
