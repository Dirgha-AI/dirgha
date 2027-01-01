/**
 * `dirgha shell` — PTY shell mode.
 *
 * Usage:
 *   dirgha shell                     Start an interactive shell in a PTY
 *   dirgha shell -c "<command>"      Run one command in a PTY and print its output
 *   dirgha shell -c "<command>" --json
 *   dirgha shell --json              Interactive; prints the plan as JSON on start
 *
 * The PTY itself comes from the platform wrapper in `src/cli/pty.ts`
 * (`script` on POSIX). When no wrapper is available the command still runs,
 * through a plain shell, and the result reports `pty: false` with a reason.
 *
 * Exit code is the child's exit code (1 when the child never reported one).
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { stdout, stderr } from "node:process";
import type { Subcommand, SubcommandCtx } from "./index.js";
import { emitJson, fail, isJsonFlag, ok } from "../json.js";
import { defaultShell, planPty, runPty } from "../pty.js";
import { appendShellRecord, readShellHistory } from "../shell-history.js";

export const SHELL_USAGE = `Usage: dirgha shell [-c "<command>"] [--json]
       dirgha shell history [--limit <n>] [--json]

  dirgha shell                     Start an interactive shell in a PTY
  dirgha shell -c "<command>"      Run one command in a PTY and print its output
  dirgha shell history             Show recent -c commands (newest first)

  --json      Print one JSON envelope ("ok":true,"data":{...})
  --limit <n> How many history entries to show (default 20)

  Set DIRGHA_SHELL_HISTORY=off to stop recording -c commands.
`;

interface ParsedShellArgs {
  command?: string;
  json: boolean;
  help: boolean;
  history: boolean;
  limit?: number;
}

function parseArgs(argv: string[]): ParsedShellArgs | { error: string } {
  const parsed: ParsedShellArgs = {
    json: isJsonFlag(argv),
    help: false,
    history: argv[0] === "history",
  };
  for (let i = parsed.history ? 1 : 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help" || arg === "help") {
      parsed.help = true;
      continue;
    }
    if (arg === "--json") continue;
    if (arg === "--limit") {
      const value = Number.parseInt(argv[i + 1] ?? "", 10);
      if (!Number.isFinite(value) || value <= 0) return { error: "--limit needs a positive number" };
      parsed.limit = value;
      i += 1;
      continue;
    }
    if (arg.startsWith("--limit=")) {
      const value = Number.parseInt(arg.slice("--limit=".length), 10);
      if (!Number.isFinite(value) || value <= 0) return { error: "--limit needs a positive number" };
      parsed.limit = value;
      continue;
    }
    if (arg === "-c" || arg === "--command") {
      const value = argv[i + 1];
      if (value === undefined) return { error: `${arg} needs a command string` };
      parsed.command = value;
      i += 1;
      continue;
    }
    if (arg.startsWith("-c=")) {
      parsed.command = arg.slice(3);
      continue;
    }
    if (arg.startsWith("--command=")) {
      parsed.command = arg.slice("--command=".length);
      continue;
    }
    return { error: `unexpected argument "${arg}"` };
  }
  return parsed;
}

export const shellSubcommand: Subcommand = {
  name: "shell",
  aliases: ["pty"],
  description: "Run a shell in a PTY (interactive, or one command with -c)",

  async run(argv: string[], ctx: SubcommandCtx): Promise<number> {
    const parsed = parseArgs(argv);
    if ("error" in parsed) {
      if (isJsonFlag(argv)) emitJson(fail("INVALID_ARGUMENT", parsed.error, SHELL_USAGE));
      else stderr.write(`dirgha shell: ${parsed.error}\n\n${SHELL_USAGE}`);
      return 2;
    }
    if (parsed.help) {
      stdout.write(SHELL_USAGE);
      return 0;
    }

    if (parsed.history) {
      const records = await readShellHistory(parsed.limit ?? 20);
      if (parsed.json) {
        emitJson(ok({ records }));
      } else if (records.length === 0) {
        stdout.write("No shell history yet.\n");
      } else {
        for (const record of records) {
          const when = record.at.replace("T", " ").replace(/\.\d+Z$/, "Z");
          stdout.write(`${when}  [${record.exitCode ?? "?"}]  ${record.command}\n`);
        }
      }
      return 0;
    }

    const command = parsed.command ?? defaultShell();
    const plan = planPty(command);

    if (parsed.command === undefined) {
      if (parsed.json) {
        emitJson(ok({ mode: "interactive", shellPath: command, pty: plan.pty, reason: plan.reason }));
      }
      const result = await runPty(plan, { cwd: ctx.cwd });
      return result.exitCode ?? 1;
    }

    const startedAt = Date.now();
    const result = await runPty(plan, { cwd: ctx.cwd, capture: true });
    await appendShellRecord({
      at: new Date(startedAt).toISOString(),
      cwd: ctx.cwd,
      command,
      exitCode: result.exitCode,
      durationMs: Date.now() - startedAt,
      pty: result.pty,
    }).catch(() => {
      // History is a convenience; a read-only home must not fail the command.
    });
    if (parsed.json) {
      emitJson(
        ok({
          exitCode: result.exitCode,
          pty: result.pty,
          ...(plan.reason ? { reason: plan.reason } : {}),
          output: result.output,
        }),
      );
    } else {
      stdout.write(result.output);
      if (!plan.pty) stderr.write(`dirgha shell — ran without a PTY (${plan.reason ?? "no_wrapper"})\n`);
    }
    return result.exitCode ?? 1;
  },
};
