/**
 * LSP integration public surface.
 *
 * The manager is opt-in: `configureLsp(config)` from the CLI config (or
 * `--lsp`) enables it. With no configuration the manager stays disabled and
 * every query degrades to an honest unavailable result without spawning.
 */

import { LanguageServerManager } from "./manager.js";
import type { LspConfig } from "./config.js";
import type { LanguageServerManagerOptions } from "./manager.js";

export {
  LanguageServerManager,
  type DiagnosticsCollection,
  type ContextDiagnostics,
  type LspAvailable,
  type LspUnavailable,
  type LspUnavailableCode,
  type LspClientResolution,
  type LanguageServerManagerOptions,
} from "./manager.js";
export {
  createLspClient,
  createLspConnection,
  symbolKindLabel,
  type LspClient,
  type LspClientOptions,
  type LspConnection,
  type LspConnectionOptions,
  type Position,
  type Range,
  type Location,
  type Diagnostic,
  type SymbolInfo,
  type DocumentSymbol,
  type HoverResult,
  type CodeAction,
  type ServerCapabilities,
} from "./client.js";
export {
  DEFAULT_LSP_SERVERS,
  LSP_DEFAULTS,
  commandExists,
  findServerRoot,
  languageIdForFile,
  resolveLspConfig,
  serverForFile as serverConfigForFile,
  type LspConfig,
  type LspServerConfig,
  type LspServerOverride,
  type ResolvedLspOptions,
} from "./config.js";
export {
  discoverSourceFiles,
  formatDiagnosticsForContext,
  renderDiagnosticsContext,
  severityLabel,
  type FormatDiagnosticsOptions,
  type FormattedDiagnostics,
} from "./context.js";
export {
  childProcessTransport,
  spawnLspTransport,
  type LspLauncher,
  type LspLaunchSpec,
  type LspTransport,
} from "./transport.js";
export {
  KNOWN_SERVERS,
  detectInstalledServers,
  getServerForFile,
  getLspRoot,
  type LanguageServerInfo,
} from "./detector.js";

let _instance: LanguageServerManager | null = null;

/** Process-wide manager. Disabled by default until configured. */
export function getLspManager(): LanguageServerManager {
  if (!_instance) _instance = new LanguageServerManager();
  return _instance;
}

/** Replace the process-wide manager with one configured from `lsp` config. */
export function configureLsp(
  config?: LspConfig,
  options: Omit<LanguageServerManagerOptions, "config"> = {},
): LanguageServerManager {
  if (_instance) {
    void _instance.shutdown().catch(() => {});
  }
  _instance = new LanguageServerManager({ ...options, config });
  return _instance;
}

export function setLspManager(manager: LanguageServerManager | null): void {
  if (_instance && _instance !== manager) {
    void _instance.shutdown().catch(() => {});
  }
  _instance = manager;
}

export function resetLspManager(): void {
  if (_instance) {
    void _instance.shutdown().catch(() => {});
  }
  _instance = null;
}

/**
 * Collect bounded workspace diagnostics for injection into the system
 * prompt. Returns an empty string when LSP is disabled, unavailable, or
 * there is nothing to report.
 */
export async function renderLspContext(
  cwd: string,
  opts: {
    manager?: LanguageServerManager;
    maxFiles?: number;
    maxChars?: number;
  } = {},
): Promise<string> {
  const manager = opts.manager ?? getLspManager();
  if (!manager.isEnabled()) return "";
  try {
    const result = await manager.collectWorkspaceContext(cwd, {
      ...(opts.maxFiles !== undefined ? { maxFiles: opts.maxFiles } : {}),
      ...(opts.maxChars !== undefined ? { maxChars: opts.maxChars } : {}),
    });
    if (!result.available || !result.text.trim()) return "";
    return `<lsp_diagnostics>\n${result.text}\n</lsp_diagnostics>`;
  } catch {
    return "";
  }
}
