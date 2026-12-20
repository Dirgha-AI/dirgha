/**
 * Opt-in language-server configuration.
 *
 * Defaults are built in for TypeScript/JavaScript and Python. Users opt in
 * with `"lsp": { "enabled": true }` in config (or `--lsp`), and can override
 * or add servers per language under `lsp.servers`. Nothing is spawned while
 * `enabled` is false.
 */

import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";

export interface LspServerConfig {
  id: string;
  extensions: string[];
  command: string;
  args?: string[];
  env?: Record<string, string>;
  /** Optional explicit languageId override; otherwise derived from extension. */
  languageId?: string;
  /** Per-extension languageId overrides (e.g. .tsx -> typescriptreact). */
  languageIds?: Record<string, string>;
  /** Files/directories that mark the workspace root for this server. */
  rootMarkers?: string[];
  enabled?: boolean;
}

export interface LspServerOverride {
  extensions?: string[];
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  languageId?: string;
  languageIds?: Record<string, string>;
  rootMarkers?: string[];
  enabled?: boolean;
}

export interface LspConfig {
  /** Default false. Language servers are never spawned without opt-in. */
  enabled?: boolean;
  servers?: Record<string, LspServerOverride>;
  /** Per-request JSON-RPC timeout (ms). Default 2000. */
  requestTimeoutMs?: number;
  /** Launch + initialize timeout (ms). Default 750 (<1s degradation). */
  startupTimeoutMs?: number;
  /** How long to wait for publishDiagnostics after didOpen/didChange. Default 1000. */
  diagnosticsTimeoutMs?: number;
  /** Graceful shutdown request timeout (ms). Default 500. */
  shutdownTimeoutMs?: number;
  /** Restarts allowed after the initial launch. Default 2. */
  maxRestarts?: number;
  /** Maximum diagnostics emitted into context. Default 50. */
  maxDiagnostics?: number;
  /** Maximum characters of formatted diagnostics context. Default 4000. */
  maxContextChars?: number;
  /** Maximum source files scanned when collecting workspace diagnostics. Default 8. */
  maxFiles?: number;
}

export interface ResolvedLspOptions {
  enabled: boolean;
  servers: LspServerConfig[];
  requestTimeoutMs: number;
  startupTimeoutMs: number;
  diagnosticsTimeoutMs: number;
  shutdownTimeoutMs: number;
  maxRestarts: number;
  maxDiagnostics: number;
  maxContextChars: number;
  maxFiles: number;
}

export const LSP_DEFAULTS = {
  requestTimeoutMs: 2000,
  startupTimeoutMs: 750,
  diagnosticsTimeoutMs: 1000,
  shutdownTimeoutMs: 500,
  maxRestarts: 2,
  maxDiagnostics: 50,
  maxContextChars: 4000,
  maxFiles: 8,
} as const;

export const DEFAULT_LSP_SERVERS: readonly LspServerConfig[] = [
  {
    id: "typescript",
    extensions: [
      ".ts",
      ".tsx",
      ".js",
      ".jsx",
      ".mjs",
      ".cjs",
      ".mts",
      ".cts",
    ],
    command: "typescript-language-server",
    args: ["--stdio"],
    languageIds: {
      ".ts": "typescript",
      ".mts": "typescript",
      ".cts": "typescript",
      ".tsx": "typescriptreact",
      ".js": "javascript",
      ".mjs": "javascript",
      ".cjs": "javascript",
      ".jsx": "javascriptreact",
    },
    rootMarkers: [
      "package-lock.json",
      "pnpm-lock.yaml",
      "yarn.lock",
      "bun.lockb",
      "package.json",
      "tsconfig.json",
    ],
    enabled: true,
  },
  {
    id: "python",
    extensions: [".py", ".pyi"],
    command: "pyright-langserver",
    args: ["--stdio"],
    languageId: "python",
    rootMarkers: [
      "pyproject.toml",
      "setup.py",
      "setup.cfg",
      "requirements.txt",
      "Pipfile",
      "pyrightconfig.json",
    ],
    enabled: true,
  },
];

function clampMs(value: number | undefined, fallback: number, min = 50, max = 120_000): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.round(value)));
}

function clampInt(value: number | undefined, fallback: number, min = 0, max = 1000): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.round(value)));
}

/** Merge defaults with user overrides; returns fully resolved options. */
export function resolveLspConfig(config?: LspConfig): ResolvedLspOptions {
  const overrides = config?.servers ?? {};
  const byId = new Map<string, LspServerConfig>();
  for (const server of DEFAULT_LSP_SERVERS) {
    byId.set(server.id, {
      ...server,
      args: [...(server.args ?? [])],
      ...(server.languageIds ? { languageIds: { ...server.languageIds } } : {}),
      ...(server.rootMarkers ? { rootMarkers: [...server.rootMarkers] } : {}),
      ...(server.env ? { env: { ...server.env } } : {}),
    });
  }
  for (const [id, override] of Object.entries(overrides)) {
    if (!override || typeof override !== "object") continue;
    const base = byId.get(id);
    if (base) {
      byId.set(id, {
        ...base,
        ...override,
        id,
        extensions: override.extensions ?? base.extensions,
        command: override.command ?? base.command,
        args: override.args ?? base.args,
        env: { ...(base.env ?? {}), ...(override.env ?? {}) },
        languageIds: {
          ...(base.languageIds ?? {}),
          ...(override.languageIds ?? {}),
        },
        rootMarkers: override.rootMarkers ?? base.rootMarkers,
      });
    } else if (
      typeof override.command === "string" &&
      Array.isArray(override.extensions)
    ) {
      byId.set(id, {
        id,
        extensions: override.extensions,
        command: override.command,
        args: override.args ?? [],
        ...(override.env ? { env: { ...override.env } } : {}),
        ...(override.languageId ? { languageId: override.languageId } : {}),
        ...(override.languageIds
          ? { languageIds: { ...override.languageIds } }
          : {}),
        ...(override.rootMarkers
          ? { rootMarkers: [...override.rootMarkers] }
          : {}),
        enabled: override.enabled,
      });
    }
  }
  return {
    enabled: config?.enabled === true,
    servers: [...byId.values()].filter((s) => s.enabled !== false),
    requestTimeoutMs: clampMs(
      config?.requestTimeoutMs,
      LSP_DEFAULTS.requestTimeoutMs,
      20,
    ),
    startupTimeoutMs: clampMs(
      config?.startupTimeoutMs,
      LSP_DEFAULTS.startupTimeoutMs,
      20,
    ),
    diagnosticsTimeoutMs: clampMs(
      config?.diagnosticsTimeoutMs,
      LSP_DEFAULTS.diagnosticsTimeoutMs,
      20,
    ),
    shutdownTimeoutMs: clampMs(
      config?.shutdownTimeoutMs,
      LSP_DEFAULTS.shutdownTimeoutMs,
      20,
    ),
    maxRestarts: clampInt(config?.maxRestarts, LSP_DEFAULTS.maxRestarts, 0, 20),
    maxDiagnostics: clampInt(
      config?.maxDiagnostics,
      LSP_DEFAULTS.maxDiagnostics,
      1,
      500,
    ),
    maxContextChars: clampInt(
      config?.maxContextChars,
      LSP_DEFAULTS.maxContextChars,
      80,
      50_000,
    ),
    maxFiles: clampInt(config?.maxFiles, LSP_DEFAULTS.maxFiles, 1, 100),
  };
}

/** Find the enabled server config serving a file, if any. */
export function serverForFile(
  filePath: string,
  servers: readonly LspServerConfig[],
): LspServerConfig | undefined {
  const ext = path.extname(filePath);
  return servers.find(
    (s) => s.enabled !== false && s.extensions.includes(ext),
  );
}

/** Resolve the languageId sent in didOpen for a file. */
export function languageIdForFile(
  filePath: string,
  server: LspServerConfig,
): string {
  const ext = path.extname(filePath);
  return (
    server.languageIds?.[ext] ?? server.languageId ?? "plaintext"
  );
}

/** Walk up from a file looking for one of the server's root markers. */
export function findServerRoot(
  filePath: string,
  server: LspServerConfig,
): string {
  const markers = server.rootMarkers ?? [];
  let current = path.dirname(path.resolve(filePath));
  const fsRoot = path.parse(current).root;
  if (markers.length > 0) {
    while (current.length >= fsRoot.length) {
      for (const marker of markers) {
        try {
          if (fs.existsSync(path.join(current, marker))) return current;
        } catch {
          /* keep walking */
        }
      }
      const parent = path.dirname(current);
      if (parent === current) break;
      current = parent;
    }
  }
  return path.dirname(path.resolve(filePath));
}

const whichCache = new Map<string, boolean>();

/** Best-effort executable availability check (no spawn, cached). */
export function commandExists(command: string): boolean {
  if (command.includes("/") || command.includes("\\")) {
    try {
      return fs.existsSync(command);
    } catch {
      return false;
    }
  }
  const cached = whichCache.get(command);
  if (cached !== undefined) return cached;
  try {
    execFileSync(process.platform === "win32" ? "where" : "which", [command], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    whichCache.set(command, true);
    return true;
  } catch {
    whichCache.set(command, false);
    return false;
  }
}
