/**
 * `dirgha lsp` — opt-in language-server status and query commands.
 *
 * Default is OFF. `enable` persists `lsp.enabled = true` in
 * ~/.dirgha/config.json; servers are still only launched on demand when a
 * query or the agent asks for diagnostics/navigation.
 */

import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { stdout, stderr } from "node:process";
import type { Subcommand } from "./index.js";
import { loadConfig } from "../config.js";
import { fail, isJsonFlag, emitJson, ok } from "../json.js";
import {
  commandExists,
  configureLsp,
  resolveLspConfig,
  type LspConfig,
} from "../../lsp/index.js";

function lspConfigPath(): string {
  return join(homedir(), ".dirgha", "config.json");
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Persist `lsp.enabled` in ~/.dirgha/config.json, preserving other keys. */
export function writeLspEnabled(enabled: boolean): void {
  const cfgPath = lspConfigPath();
  const dir = dirname(cfgPath);
  mkdirSync(dir, { recursive: true });
  let raw: Record<string, unknown> = {};
  let malformed = false;
  try {
    if (existsSync(cfgPath)) {
      const parsed: unknown = JSON.parse(readFileSync(cfgPath, "utf8"));
      if (isPlainObject(parsed)) raw = parsed;
      else malformed = true;
    }
  } catch {
    malformed = true;
  }
  if (malformed) {
    stderr.write(
      `[dirgha] warning: ${cfgPath} was malformed; rewriting it with the lsp preference.\n`,
    );
  }
  const existing = isPlainObject(raw.lsp) ? raw.lsp : {};
  raw.lsp = { ...existing, enabled };
  const tmpPath = join(dir, `.config.json.${process.pid}.${randomUUID()}.tmp`);
  writeFileSync(tmpPath, JSON.stringify(raw, null, 2), "utf8");
  renameSync(tmpPath, cfgPath);
}

function usage(): string {
  return [
    "Usage: dirgha lsp <status|diagnostics|definition|references|code-actions|enable|disable>",
    "  status [--json]                                  Show opt-in state and configured servers",
    "  diagnostics [file...] [--json]                   Collect bounded diagnostics",
    "  definition <file> <line> <character> [--json]    Resolve symbol definition",
    "  references <file> <line> <character> [--json]    Find symbol references",
    "  code-actions <file> <line> <character> [endLine endCharacter] [--json]",
    "  enable | disable                                 Persist opt-in preference",
    "",
    "Language servers are opt-in (default OFF); enable with 'dirgha lsp enable' or --lsp.",
  ].join("\n") + "\n";
}

function formatLocation(loc: { uri: string; range: { start: { line: number; character: number } } }): string {
  return `${loc.uri}:${loc.range.start.line + 1}:${loc.range.start.character + 1}`;
}

function stripFlags(argv: string[]): string[] {
  return argv.filter((a) => !a.startsWith("--"));
}

export const lspSubcommand: Subcommand = {
  name: "lsp",
  description: "Opt-in language-server diagnostics, navigation and code actions",
  async run(argv, ctx): Promise<number> {
    if (
      argv.length === 0 ||
      argv.includes("--help") ||
      argv.includes("-h") ||
      argv[0] === "help"
    ) {
      stdout.write(usage());
      return argv.length === 0 ? 1 : 0;
    }
    const json = isJsonFlag(argv);
    const verb = argv[0];
    const args = stripFlags(argv.slice(1));

    if (verb === "enable" || verb === "disable") {
      writeLspEnabled(verb === "enable");
      if (json) {
        emitJson(ok({ enabled: verb === "enable", configPath: lspConfigPath() }));
      } else {
        stdout.write(
          `Language servers ${verb === "enable" ? "enabled" : "disabled"} in ${lspConfigPath()}.\n`,
        );
      }
      return 0;
    }

    let config: Awaited<ReturnType<typeof loadConfig>>;
    try {
      config = await loadConfig(ctx.cwd);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (json) emitJson(fail("INTERNAL", message));
      else stderr.write(`${message}\n`);
      return 1;
    }
    const lspConfig: LspConfig | undefined = config.lsp;
    const resolved = resolveLspConfig(lspConfig);
    const manager = configureLsp(lspConfig, {
      cwd: ctx.cwd,
      onNotice: (msg) => stderr.write(`${msg}\n`),
    });

    try {
      if (verb === "status") {
        const payload = {
          enabled: resolved.enabled,
          servers: resolved.servers.map((s) => ({
            id: s.id,
            command: s.command,
            extensions: s.extensions,
            installed: commandExists(s.command),
          })),
          connected: manager.status(),
          unavailable: manager.unavailableStates(),
        };
        if (json || !stdout.isTTY) {
          emitJson(ok(payload));
        } else {
          stdout.write(`LSP: ${payload.enabled ? "enabled" : "disabled (default off)"}\n`);
          for (const s of payload.servers) {
            stdout.write(
              `  ${s.id.padEnd(12)} ${s.installed ? "installed" : "missing"}  ${s.command} (${s.extensions.join(", ")})\n`,
            );
          }
          if (payload.connected.length > 0) {
            for (const c of payload.connected) {
              stdout.write(
                `  connected: ${c.id} root=${c.root} restarts=${c.restarts}\n`,
              );
            }
          }
        }
        return 0;
      }

      if (verb === "diagnostics") {
        const files = args.map((p) => resolve(ctx.cwd, p));
        const result =
          files.length > 0
            ? await manager.collectContextDiagnostics(files, {
                relativeTo: ctx.cwd,
              })
            : await manager.collectWorkspaceContext(ctx.cwd);
        if (json) {
          emitJson(
            ok({
              available: result.available,
              reason: result.reason,
              text: result.text,
              total: result.total,
              omitted: result.omitted,
              truncated: result.truncated,
            }),
          );
        } else if (!result.available) {
          stdout.write(
            `Language server unavailable: ${result.reason ?? "no server"}\n`,
          );
        } else if (!result.text.trim()) {
          stdout.write("No diagnostics reported.\n");
        } else {
          stdout.write(result.text + "\n");
        }
        return 0;
      }

      if (verb === "definition" || verb === "references") {
        if (args.length < 3) {
          stderr.write(usage());
          return 1;
        }
        const filePath = resolve(ctx.cwd, args[0]);
        const line = Number.parseInt(args[1], 10);
        const character = Number.parseInt(args[2], 10);
        if (!Number.isFinite(line) || !Number.isFinite(character)) {
          const message = "line and character must be numbers";
          if (json) emitJson(fail("INVALID_ARGUMENT", message));
          else stderr.write(`${message}\n`);
          return 1;
        }
        const res = await manager.getClientForFile(filePath);
        if (!res.ok) {
          if (json) {
            emitJson(
              ok({
                available: false,
                reason: res.reason,
                locations: [],
              }),
            );
          } else {
            stdout.write(`Language server unavailable: ${res.reason}\n`);
          }
          return 0;
        }
        const locations =
          verb === "definition"
            ? await manager.goToDefinition(filePath, line, character)
            : await manager.findReferences(filePath, line, character);
        if (json) {
          emitJson(
            ok({
              available: true,
              locations,
              formatted: locations.map(formatLocation),
            }),
          );
        } else if (locations.length === 0) {
          stdout.write(`No ${verb === "definition" ? "definition" : "references"} found.\n`);
        } else {
          for (const loc of locations) stdout.write(formatLocation(loc) + "\n");
        }
        return 0;
      }

      if (verb === "code-actions") {
        if (args.length < 3) {
          stderr.write(usage());
          return 1;
        }
        const filePath = resolve(ctx.cwd, args[0]);
        const line = Number.parseInt(args[1], 10);
        const character = Number.parseInt(args[2], 10);
        const endLine = args[3] !== undefined ? Number.parseInt(args[3], 10) : undefined;
        const endCharacter = args[4] !== undefined ? Number.parseInt(args[4], 10) : undefined;
        const res = await manager.getClientForFile(filePath);
        if (!res.ok) {
          if (json) {
            emitJson(ok({ available: false, reason: res.reason, actions: [] }));
          } else {
            stdout.write(`Language server unavailable: ${res.reason}\n`);
          }
          return 0;
        }
        const actions = await manager.codeActions(
          filePath,
          line,
          character,
          endLine,
          endCharacter,
        );
        if (json) {
          emitJson(ok({ available: true, actions }));
        } else if (actions.length === 0) {
          stdout.write("No code actions available.\n");
        } else {
          actions.forEach((a, i) => {
            stdout.write(
              `${i + 1}. ${a.title}${a.kind ? ` (${a.kind})` : ""}${a.isPreferred ? " [preferred]" : ""}\n`,
            );
          });
        }
        return 0;
      }

      stderr.write(`dirgha lsp: unknown subcommand "${verb}"\n\n${usage()}`);
      return 1;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (json) emitJson(fail("INTERNAL", message));
      else stderr.write(`${message}\n`);
      return 1;
    } finally {
      await Promise.race([
        manager.shutdown(),
        new Promise((r) => setTimeout(r, 1500)),
      ]).catch(() => {});
    }
  },
};
