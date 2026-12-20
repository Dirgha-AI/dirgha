/**
 * Language → language-server registry. Commands are argv-only: the manager
 * spawns `command` with `args` directly and never through a shell. Unknown
 * languages are refused; there is no auto-install or PATH probing here.
 */

export interface LspServerConfig {
  languageId: string;
  command: string;
  args: readonly string[];
  env?: Readonly<Record<string, string>>;
}

function assertArgvPart(value: unknown, label: string): asserts value is string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`LSP server ${label} must be a non-empty string.`);
  }
  if (/[\0\r\n]/.test(value)) {
    throw new Error(`LSP server ${label} contains a forbidden control character.`);
  }
}

export class LspServerRegistry {
  private readonly servers = new Map<string, LspServerConfig>();

  constructor(configs: readonly LspServerConfig[] = []) {
    for (const config of configs) this.register(config);
  }

  register(config: LspServerConfig): void {
    const runtime = config as LspServerConfig & { shell?: unknown };
    if (runtime.shell !== undefined) {
      throw new Error(
        "LSP server configs are argv-only; shell execution is not supported.",
      );
    }
    if (typeof config.languageId !== "string" || config.languageId.trim() === "") {
      throw new Error("LSP server languageId must be a non-empty string.");
    }
    assertArgvPart(config.command, "command");
    if (!Array.isArray(config.args)) {
      throw new Error("LSP server args must be an argv array.");
    }
    for (const arg of config.args) assertArgvPart(arg, "argument");
    this.servers.set(config.languageId, {
      languageId: config.languageId,
      command: config.command,
      args: [...config.args],
      env: config.env ? { ...config.env } : undefined,
    });
  }

  resolve(languageId: string): LspServerConfig | null {
    const config = this.servers.get(languageId);
    return config ? { ...config, args: [...config.args] } : null;
  }

  languages(): string[] {
    return [...this.servers.keys()].sort();
  }
}

/**
 * Built-in known server commands. Presence of a binary is not assumed: a
 * missing executable fails at spawn and surfaces as "LSP unavailable". The
 * user can override or add entries through the registry.
 */
export const DEFAULT_LSP_SERVERS: readonly LspServerConfig[] = [
  {
    languageId: "typescript",
    command: "typescript-language-server",
    args: ["--stdio"],
  },
  {
    languageId: "typescriptreact",
    command: "typescript-language-server",
    args: ["--stdio"],
  },
  {
    languageId: "javascript",
    command: "typescript-language-server",
    args: ["--stdio"],
  },
  {
    languageId: "javascriptreact",
    command: "typescript-language-server",
    args: ["--stdio"],
  },
  {
    languageId: "python",
    command: "pyright-langserver",
    args: ["--stdio"],
  },
  { languageId: "rust", command: "rust-analyzer", args: [] },
  { languageId: "go", command: "gopls", args: ["serve"] },
];

export function createDefaultLspRegistry(
  overrides: readonly LspServerConfig[] = [],
): LspServerRegistry {
  const registry = new LspServerRegistry(DEFAULT_LSP_SERVERS);
  for (const config of overrides) registry.register(config);
  return registry;
}

const EXTENSION_LANGUAGE_IDS: Record<string, string> = {
  ts: "typescript",
  mts: "typescript",
  cts: "typescript",
  tsx: "typescriptreact",
  js: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  jsx: "javascriptreact",
  py: "python",
  pyi: "python",
  rs: "rust",
  go: "go",
  json: "json",
  md: "markdown",
  css: "css",
  html: "html",
  yaml: "yaml",
  yml: "yaml",
  toml: "toml",
};

/** Map a workbench file path to an LSP `languageId`. */
export function languageIdForPath(path: string): string {
  const name = path.replace(/\\/g, "/").split("/").pop() ?? path;
  const dot = name.lastIndexOf(".");
  if (dot <= 0) return "plaintext";
  return EXTENSION_LANGUAGE_IDS[name.slice(dot + 1).toLowerCase()] ?? "plaintext";
}
