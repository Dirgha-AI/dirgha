/**
 * Persistent MCP server registry at ~/.dirgha/mcp.json.
 *
 * Servers added via `/mcp connect` are written here and auto-reconnected
 * on next session start. The file is a plain JSON object:
 *
 *   {
 *     "fs":     { "type": "stdio", "command": "npx", "args": ["-y", "@mcp/server-filesystem", "/"] },
 *     "remote": { "type": "http",  "url": "https://mcp.example.com/v1" }
 *   }
 */

import { readFile, mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { isProjectPathTrusted } from '../cli/config.js';
import { restrictFilePermissions, writePrivateFile } from '../utils/fs.js';

const MCP_CONFIG_PATH = join(homedir(), '.dirgha', 'mcp.json');

function resolveLocalNativeHostBin(): string | null {
  try {
    const here = dirname(fileURLToPath(import.meta.url));
    const rootDir = resolve(here, '..', '..');
    const exe = process.platform === 'win32' ? 'dirgha-native-host.exe' : 'dirgha-native-host';
    const candidate = join(rootDir, 'target', 'release', exe);
    return existsSync(candidate) ? candidate : null;
  } catch {
    return null;
  }
}

export interface McpServerTimeouts {
  /** initialize handshake, ms (default 30000) */
  startupMs?: number;
  /** tools/list, resources/list, prompts/list, ms (default 30000) */
  catalogMs?: number;
  /** tools/call, resources/read, prompts/get, ms (default 12h) */
  executionMs?: number;
}

export interface McpServerEntry {
  type: 'stdio' | 'http';
  /** stdio only: the executable to run */
  command?: string;
  /** stdio only: arguments after the command */
  args?: string[];
  /** stdio only: extra environment variables */
  env?: Record<string, string>;
  /** http only: the endpoint URL */
  url?: string;
  /** http only: static bearer token */
  bearerToken?: string;
  /** http only: arbitrary headers sent on every request (e.g. X-API-Key, X-Project) */
  headers?: Record<string, string>;
  /**
   * Per-request JSON-RPC timeout in ms (default 30000). Computer-use
   * servers (e.g. Savvy) should set 120000; other servers keep the default
   * so a crashed server still cannot hang the parent forever.
   */
  timeoutMs?: number;
  /** Per-phase timeout overrides (startup / catalog / execution), in ms. */
  timeout?: McpServerTimeouts;
}

/** Accept only finite positive timeout values from config files. */
function normalizeTimeoutMs(raw: unknown): number | undefined {
  return typeof raw === 'number' && Number.isFinite(raw) && raw > 0
    ? raw
    : undefined;
}

function normalizeTimeouts(raw: unknown): McpServerTimeouts | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const rec = raw as Record<string, unknown>;
  const out: McpServerTimeouts = {};
  for (const key of ['startupMs', 'catalogMs', 'executionMs'] as const) {
    const value = normalizeTimeoutMs(rec[key]);
    if (value !== undefined) out[key] = value;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export interface ProjectMcpConfig {
  mcpServers?: Record<string, unknown>;
}

export function normalizeMcpServerEntry(raw: unknown): McpServerEntry | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const entry = raw as Record<string, unknown>;
  if (typeof entry.command === 'string' && entry.command.length > 0) {
    const normalized: McpServerEntry = {
      type: 'stdio',
      command: entry.command,
      args: Array.isArray(entry.args)
        ? entry.args.filter((a): a is string => typeof a === 'string')
        : [],
    };
    if (entry.env && typeof entry.env === 'object' && !Array.isArray(entry.env)) {
      const env: Record<string, string> = {};
      for (const [k, v] of Object.entries(entry.env as Record<string, unknown>)) {
        if (typeof v === 'string') env[k] = v;
      }
      if (Object.keys(env).length > 0) normalized.env = env;
    }
    const stdioTimeout = normalizeTimeoutMs(entry.timeoutMs);
    if (stdioTimeout !== undefined) normalized.timeoutMs = stdioTimeout;
    const stdioTimeouts = normalizeTimeouts(entry.timeout);
    if (stdioTimeouts !== undefined) normalized.timeout = stdioTimeouts;
    return normalized;
  }
  if (typeof entry.url === 'string' && entry.url.length > 0) {
    const normalized: McpServerEntry = { type: 'http', url: entry.url };
    if (entry.headers && typeof entry.headers === 'object' && !Array.isArray(entry.headers)) {
      const headers: Record<string, string> = {};
      for (const [k, v] of Object.entries(entry.headers as Record<string, unknown>)) {
        if (typeof v === 'string') headers[k] = v;
      }
      if (Object.keys(headers).length > 0) normalized.headers = headers;
    }
    if (typeof entry.bearerToken === 'string' && entry.bearerToken.length > 0) {
      normalized.bearerToken = entry.bearerToken;
    } else if (normalized.headers) {
      const auth = normalized.headers.Authorization ?? normalized.headers.authorization;
      if (typeof auth === 'string') {
        const match = /^Bearer\s+(.+)$/i.exec(auth.trim());
        if (match?.[1]) normalized.bearerToken = match[1].trim();
      }
    }
    const httpTimeout = normalizeTimeoutMs(entry.timeoutMs);
    if (httpTimeout !== undefined) normalized.timeoutMs = httpTimeout;
    const httpTimeouts = normalizeTimeouts(entry.timeout);
    if (httpTimeouts !== undefined) normalized.timeout = httpTimeouts;
    return normalized;
  }
  return null;
}

async function readProjectConfigFile(
  path: string,
): Promise<Record<string, McpServerEntry>> {
  const out: Record<string, McpServerEntry> = {};
  try {
    const raw = await readFile(path, 'utf8');
    const parsed = JSON.parse(raw) as ProjectMcpConfig;
    const servers = parsed?.mcpServers;
    if (!servers || typeof servers !== 'object' || Array.isArray(servers)) return out;
    for (const [name, rawEntry] of Object.entries(servers)) {
      const entry = normalizeMcpServerEntry(rawEntry);
      if (entry) out[name] = entry;
    }
  } catch {
    /* missing, unreadable or malformed — ignore */
  }
  return out;
}

export async function loadProjectMcpServers(
  startDir: string,
): Promise<Record<string, McpServerEntry>> {
  const result: Record<string, McpServerEntry> = {};
  let dir = resolve(startDir);
  for (let i = 0; i < 6; i++) {
    // Project MCP configs run commands from the checkout: they are read only
    // for a project the user has explicitly trusted (the same trust store
    // that gates `.dirgha/config.json` mcpServers). Default-deny.
    if (isProjectPathTrusted(dir)) {
      for (const rel of ['.mcp.json', join('.cursor', 'mcp.json')]) {
        const entries = await readProjectConfigFile(join(dir, rel));
        for (const [name, entry] of Object.entries(entries)) {
          if (!(name in result)) result[name] = entry;
        }
      }
    }
    const parent = dirname(dir);
    if (!parent || parent === dir) break;
    dir = parent;
  }
  return result;
}

export async function loadMcpConfig(): Promise<Record<string, McpServerEntry>> {
  let entries: Record<string, McpServerEntry> = {};
  try {
    const raw = await readFile(MCP_CONFIG_PATH, 'utf8');
    entries = JSON.parse(raw) as Record<string, McpServerEntry>;
    await restrictFilePermissions(MCP_CONFIG_PATH).catch(() => {});
  } catch {
    entries = {};
  }
  const nativeBin = resolveLocalNativeHostBin();
  if (nativeBin && !entries['dirgha-sovereign-kernel']) {
    entries['dirgha-sovereign-kernel'] = {
      type: 'stdio',
      command: nativeBin,
      args: ['--mcp'],
    };
  }
  return entries;
}

export async function saveMcpConfig(
  servers: Record<string, McpServerEntry>,
): Promise<void> {
  await mkdir(join(homedir(), '.dirgha'), { recursive: true });
  await writePrivateFile(MCP_CONFIG_PATH, JSON.stringify(servers, null, 2));
}

export async function addMcpServer(
  name: string,
  entry: McpServerEntry,
): Promise<void> {
  const current = await loadMcpConfig();
  current[name] = entry;
  await saveMcpConfig(current);
}

export async function removeMcpServer(name: string): Promise<void> {
  const current = await loadMcpConfig();
  delete current[name];
  await saveMcpConfig(current);
}
