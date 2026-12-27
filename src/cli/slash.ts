/**
 * Slash command registry used by the interactive REPL. Handlers receive
 * a parsed command plus an ambient session context; they return a
 * string that the REPL prints, or nothing when the handler produced
 * output directly.
 */

import type { Token } from "../integrations/device-auth.js";
import type { Mode } from "../context/mode.js";
import type { ThemeName } from "../tui/theme.js";
import type { Session, SessionStore } from "../context/session.js";
import type { Message, Provider, ApprovalBus } from "../kernel/types.js";
import type { LoopScheduler } from "./loop.js";
import { resolveModelAlias } from "../intelligence/prices.js";
import { buildModelCatalogue } from "../intelligence/model-catalogue.js";
import {
  formatAmbiguousModelError,
  resolveModelSelection,
} from "../intelligence/model-search.js";
import type { RoleModelMap } from "../intelligence/role-models.js";

export interface SlashContext {
  model: string;
  sessionId: string;
  setModel(model: string): void;
  showHelp(): string;
  compact(): Promise<string>;
  clear(): void;
  listSessions(): Promise<string>;
  loadSession(id: string): Promise<string>;
  listSkills(): Promise<string>;
  showCost(): string;
  exit(code?: number): void;

  /** Currently cached auth token (null when signed out). */
  getToken(): Token | null;
  /** Swap the cached token — slash commands call this after login/logout. */
  setToken(token: Token | null): void;
  /** API base URL (gateway) used by billing + entitlements. */
  apiBase(): string;
  /** URL the `/upgrade` command should send users to. */
  upgradeUrl(): string;
  /** Emit a transient status line above the next prompt. */
  status(message: string): void;

  /** Trigger the key-entry popup overlay so the user can paste a key
   *  without restarting the REPL. Only works in the Ink TUI path. */
  requestKey(keyName: string): void;

  /** Active execution mode (plan / act / verify). */
  getMode(): Mode;
  /** Swap the mode live — the next turn's system prompt picks it up. */
  setMode(mode: Mode): void;

  /** Current theme name. */
  getTheme(): ThemeName;
  /** Swap the theme — readline REPL applies live; Ink requires restart. */
  setTheme(name: ThemeName): void;

  /** Current sandbox mode for tools that spawn external commands. */
  getSandbox(): "off" | "auto" | "strict";
  /** Swap sandbox mode — applies to the next tool call. Persists to
   *  ~/.dirgha/config.json so future sessions inherit the setting. */
  setSandbox(mode: "off" | "auto" | "strict"): void;

  /** Active session (null in headless contexts). */
  getSession(): Session | null;
  /** Session store for creating branches / loading siblings. */
  getSessionStore(): SessionStore | null;
  /** Provider bound to the current model — used by /session branch. */
  getProvider(): Provider | null;
  /** Optional provider lookup by model id — used by /review role routing. */
  getProviderForModel?(model: string): Provider | null;
  /** Optional configured per-role models — used by /review. */
  getRoleModels?(): RoleModelMap;
  /** Model used for background summaries (e.g. branch summarisation). */
  getSummaryModel(): string;
  /** Workspace directory used for turn checkpoints / rewind. */
  cwd?: string;
  /** Replace the live REPL history after /rewind or session switch. */
  reloadHistory?(messages: Message[]): void;
  /** Switch the active session in the REPL (used by /fork, /clone, /resume). */
  switchSession?(id: string): Promise<string>;
  /**
   * Session-owned loop scheduler for /loop. Headless contexts omit it;
   * the command then reports that loops are unavailable instead of
   * silently doing nothing.
   */
  getLoopScheduler?(): LoopScheduler | null;
  /** Unified diff patch of file edits recorded in the previous turn
   *  (null/undefined when no edits were recorded). Used by /diff last-turn. */
  getLastTurnDiff?(): string | null | undefined;
  /** Working directory of the interactive session. Used by /diff. */
  getCwd?(): string;
  /**
   * Approval bus for slash commands that dispatch mutating actions
   * (e.g. /computer start). Optional: commands must fail closed when
   * absent instead of auto-approving.
   */
  getApprovalBus?(): ApprovalBus;
  /** Queue a prompt to run as the next agent turn (custom commands). */
  submitPrompt?(prompt: string): void;
  /**
   * Open the interactive model picker (type-to-filter). Resolves with the
   * chosen model id, or null when cancelled. Absent in plain/screen-reader
   * mode and headless contexts, where `/model` keeps its text output.
   */
  pickModel?(): Promise<string | null>;
}

export type SlashHandler = (
  args: string[],
  ctx: SlashContext,
) => Promise<string | undefined> | string | undefined;

export class SlashRegistry {
  private readonly handlers = new Map<string, SlashHandler>();

  register(name: string, handler: SlashHandler): void {
    this.handlers.set(name, handler);
  }

  has(name: string): boolean {
    return this.handlers.has(name);
  }

  names(): string[] {
    return [...this.handlers.keys()].sort();
  }

  async dispatch(
    line: string,
    ctx: SlashContext,
  ): Promise<{ handled: boolean; output?: string }> {
    if (!line.startsWith("/")) return { handled: false };
    // Strip leading slash + ALL control chars (\x00-\x1F + DEL \x7F).
    // Windows terminals on some setups inject stray bytes into ink's
    // input stream — without sanitising, /mode comes through as
    // /mode and fails the registry lookup. We trim whitespace
    // afterwards so a buffer of just the slash + ws still no-ops.
    const stripped = line
      .slice(1)
      .replace(/[\x00-\x1F\x7F]+/g, "")
      .trim();
    if (stripped.length === 0) return { handled: false };
    const [rawName, ...args] = stripped.split(/\s+/);
    const name = rawName.toLowerCase();
    let handler = this.handlers.get(name);
    if (!handler) {
      const allNames = [...this.handlers.keys()];
      const prefixMatches = allNames.filter((n) => n.startsWith(name));
      if (prefixMatches.length === 1) {
        handler = this.handlers.get(prefixMatches[0]!);
      } else if (prefixMatches.length > 1) {
        return {
          handled: true,
          output: `Ambiguous command "/${name}" — matches: ${prefixMatches
            .sort()
            .map((n) => `/${n}`)
            .join(", ")}. Type more characters.`,
        };
      } else {
        process.stderr.write(
          `[slash dispatch] no handler for "${name}" (raw="${rawName}", stripped="${stripped}"). Registered: ` +
            `${[...this.handlers.keys()].sort().join(", ")}\n`,
        );
        return {
          handled: true,
          output: `Unknown slash command: /${name}. Try /help.`,
        };
      }
    }
    try {
      const output = await handler!(args, ctx);
      return { handled: true, output };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      // Stack traces corrupt the Ink TUI frame and leak internal paths to
      // first-time users; only print them when debugging is requested.
      if (process.env.DIRGHA_DEBUG === "1") {
        process.stderr.write(
          `[slash dispatch] /${name} handler threw: ${
            err instanceof Error ? (err.stack ?? err.message) : String(err)
          }\n`,
        );
      }
      return {
        handled: true,
        output: `[slash error] ${message}`,
      };
    }
  }
}

export function createDefaultSlashRegistry(): SlashRegistry {
  const registry = new SlashRegistry();
  // Core readline-REPL primitives — /help is intentionally NOT registered here
  // so registerBuiltinSlashCommands() can install the full dynamic helpCommand
  // from slash/help.ts which lists every registered command.
  registry.register("exit", (_, ctx) => {
    ctx.exit(0);
    return undefined;
  });
  registry.register("quit", (_, ctx) => {
    ctx.exit(0);
    return undefined;
  });
  registry.register("stop", (_, ctx) => {
    ctx.exit(0);
    return undefined;
  });
  registry.register("clear", (_, ctx) => {
    ctx.clear();
    return undefined;
  });
  registry.register("model", async (args, ctx) => {
    if (args.length === 0) {
      if (ctx.pickModel) {
        const picked = await ctx.pickModel();
        if (!picked) return undefined;
        ctx.setModel(picked);
        return `Model set to ${picked}`;
      }
      return `Current model: ${ctx.model}\nUse /models to browse and pick from the catalogue.`;
    }
    const id = args.join(" ").trim();
    const res = resolveModelSelection(id, buildModelCatalogue());
    if (res.kind === "exact" || res.kind === "unique") {
      ctx.setModel(res.id);
      return `Model set to ${res.id}`;
    }
    if (res.kind === "ambiguous") {
      return formatAmbiguousModelError(id, res.candidates, res.total);
    }
    // Accept a provider/model-shaped id even when it is not in the local
    // price catalogue; context is preserved and cost is reported as unknown.
    // Bare unknown names stay rejected so typos don't silently change models.
    const aliased = resolveModelAlias(id);
    if (
      (aliased.includes("/") || aliased.includes(":")) &&
      /^[A-Za-z0-9][A-Za-z0-9._:@/-]*$/.test(aliased)
    ) {
      ctx.setModel(aliased);
      return `Model set to ${aliased}\nNote: not in the price catalogue — step costs will be reported as unknown.`;
    }
    return `Invalid model: ${id}. Use /models to see the catalogue.`;
  });
  registry.register("compact", (_, ctx) => ctx.compact());
  registry.register("skills", (_, ctx) => ctx.listSkills());
  // /cost is registered by registerBuiltinSlashCommands() so it can read
  // the session log instead of only the live totals.

  return registry;
}

/**
 * Register the 20 built-in slash commands onto an existing registry.
 * Skips names already claimed by core primitives so /help / /exit /
 * /clear etc keep their simple inline handlers.
 *
 * Call site: `interactive.ts` after `createDefaultSlashRegistry()`.
 * Kept separate from `createDefaultSlashRegistry` so the core primitives
 * stay importable without dragging in the full command set.
 */
export async function registerBuiltinSlashCommands(
  registry: SlashRegistry,
): Promise<void> {
  const { builtinSlashCommands } = await import("./slash/index.js");
  for (const cmd of builtinSlashCommands) {
    if (!registry.has(cmd.name)) {
      registry.register(cmd.name, cmd.execute);
    }
    for (const alias of cmd.aliases ?? []) {
      if (!registry.has(alias)) {
        registry.register(alias, cmd.execute);
      }
    }
  }
  // User-defined commands from .dirgha/commands/ register last so they can
  // never shadow a built-in; conflicts surface through /commands.
  const { registerCustomSlashCommands } = await import("./slash/custom.js");
  await registerCustomSlashCommands(registry);
}
