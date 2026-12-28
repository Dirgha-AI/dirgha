/**
 * `dirgha import config` — bring another coding agent's project (or user)
 * configuration into Dirgha's files.
 *
 *   dirgha import config [--from=<claude,codex,cursor,gemini,windsurf|all>]
 *                        [--path=<dir>] [--home=<dir>] [--user]
 *                        [--apply] [--force] [--dry-run] [--json]
 *
 * Dry-run by default: the plan is printed and nothing is written until
 * `--apply`. `--dry-run` always wins over `--apply`. Sources are read-only
 * and no credential file is ever read; JSON output carries metadata only
 * (never MCP env values, headers or bearer tokens).
 */

import { resolve } from "node:path";
import { stderr, stdout } from "node:process";
import { parseFlags } from "../flags.js";
import {
  applyConfigImport,
  CONFIG_SOURCES,
  parseConfigSources,
  planConfigImport,
  renderConfigImportPlan,
} from "../../import/config.js";

export function importConfigUsage(): string {
  return [
    "usage: dirgha import config [options]",
    "",
    "Import another coding agent's configuration into Dirgha's files.",
    "Dry-run by default; nothing is written until --apply.",
    "",
    "  --from <list>    claude, codex, cursor, gemini, windsurf (comma-separated) or all (default)",
    "  --path <dir>     project directory to read from and write into (default: cwd)",
    "  --home <dir>     home directory to read user-level files from (default: ~)",
    "  --user           import user-level skills/agents/commands/MCP into ~/.dirgha",
    "  --apply          write the planned files (default: dry run)",
    "  --force          overwrite existing targets / append to an existing DIRGHA.md",
    "  --dry-run        print the plan only (wins over --apply)",
    "  --json           machine-readable plan or result (metadata only, no secret values)",
    "",
    "Project targets: DIRGHA.md, .mcp.json, .dirgha/skills/, .dirgha/agents/, .dirgha/commands/",
    "User targets:    ~/.dirgha/mcp.json, ~/.dirgha/skills/, ~/.dirgha/agents/, ~/.dirgha/commands/",
    "",
  ].join("\n");
}

export async function runImportConfig(
  argv: string[],
  ctx?: { cwd: string },
): Promise<number> {
  if (argv.includes("--help") || argv.includes("-h")) {
    stdout.write(importConfigUsage());
    return 0;
  }
  const { flags } = parseFlags(argv);
  const sources = parseConfigSources(typeof flags.from === "string" ? flags.from : undefined);
  if (sources === null) {
    stderr.write(
      `unknown --from value '${String(flags.from)}'; expected claude, codex, cursor, gemini, windsurf or all\n\n${importConfigUsage()}`,
    );
    return 2;
  }
  const baseCwd = ctx?.cwd ?? process.cwd();
  const cwd = resolve(baseCwd, typeof flags.path === "string" ? flags.path : ".");
  const home = typeof flags.home === "string" ? resolve(flags.home) : undefined;
  const scope = flags.user === true ? "user" : "project";
  const apply = flags.apply === true && flags["dry-run"] !== true;
  const force = flags.force === true;
  const plan = planConfigImport({
    cwd,
    ...(home !== undefined ? { home } : {}),
    sources: sources === "all" ? [...CONFIG_SOURCES] : sources,
    scope,
    force,
  });

  if (apply) {
    const result = await applyConfigImport(plan);
    if (flags.json === true) {
      stdout.write(
        `${JSON.stringify(
          {
            dryRun: false,
            scope: plan.scope,
            sources: plan.sources,
            written: result.written,
            unchanged: result.unchanged,
            skipped: result.skipped,
            warnings: plan.warnings,
          },
          null,
          2,
        )}\n`,
      );
    } else {
      stdout.write(renderConfigImportPlan(plan, true));
      stdout.write(
        `Applied: ${result.written.length} written, ${result.unchanged.length} unchanged, ${result.skipped.length} skipped.\n`,
      );
    }
    return 0;
  }

  if (flags.json === true) {
    stdout.write(
      `${JSON.stringify(
        {
          dryRun: true,
          scope: plan.scope,
          sources: plan.sources,
          files: plan.files.map((file) => ({
            display: file.display,
            kind: file.kind,
            action: file.action,
            ...(file.reason ? { reason: file.reason } : {}),
            sources: file.sources,
            bytes: file.bytes,
            ...(file.mcpServers ? { mcpServers: file.mcpServers } : {}),
          })),
          skipped: plan.skipped,
          warnings: plan.warnings,
        },
        null,
        2,
      )}\n`,
    );
  } else {
    stdout.write(renderConfigImportPlan(plan, false));
  }
  return 0;
}
