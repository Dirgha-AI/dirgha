/**
 * `dirgha guard` — canonical Dirgha Guard policy surface.
 *
 * Subcommands:
 *   check --tool=<name> --action=<action> --target=<value> [--input='<json>']
 *         [--explain=notes|fails|full] [--log=<file>] [--json]
 *   explain <same flags>   Print decision + deterministic explain trace
 *   verify-log <file> [--expected-head=<hash>] [--expected-count=<n>] [--json]
 *
 * Exit codes: 0 allow / valid log; 1 ask or deny / invalid log; 2 usage or
 * unreadable input. `check` and `explain` evaluate the canonical permission
 * rule engine; WASM/manifest gates remain in the runtime permission engine
 * when a profile enables them.
 */

import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { stdout, stderr } from "node:process";
import type { Subcommand, SubcommandCtx } from "./index.js";
import { parseFlags } from "../flags.js";
import {
  createGuard,
  createGuardDecisionLog,
  EXPLAIN_LEVELS,
  verifyDecisionLogFile,
  type ExplainLevel,
  type GuardCall,
  type GuardDecision,
} from "../../safety/guard/index.js";

function printGuardHelp(): void {
  stdout.write(`Usage: dirgha guard <command> [options]

Dirgha Guard — one deny-wins policy engine with deterministic explain traces
and a versioned, hash-chained decision log.

Commands:
  check --tool=<name> --action=<read|write|edit|delete|exec|network|spend>
        --target=<value> [--input='<json>'] [--explain=notes|fails|full]
        [--log=<file>] [--json]
        Evaluate one call. Exit 0 allow, 1 ask/deny, 2 usage/input error.
        With --log=<file>, append a chained decision-log record and a
        permission_decision audit entry (fails closed if the write fails).
  explain <same flags>
        Evaluate and print the decision plus its deterministic explain trace.
  verify-log <file> [--expected-head=<hash>] [--expected-count=<n>] [--json]
        Verify a decision-log hash chain. Exit 0 valid, 1 tamper/invalid,
        2 missing/unreadable input.

Explain levels:
  notes   every evaluated rule, compact fields
  fails   failing/synthetic steps only (default)
  full    every evaluated rule with masked inputs and observed values

Notes:
  check/explain evaluate the canonical permission-rule engine (built-ins +
  ~/.dirgha/permissions.json + .dirgha/permissions.json). WASM/manifest gates
  are enforced by the runtime permission engine when a profile enables them.
`);
}

function stringFlag(
  flags: Record<string, string | boolean>,
  name: string,
): string | undefined {
  const v = flags[name];
  return typeof v === "string" ? v : undefined;
}

function renderDecision(decision: GuardDecision, asJson: boolean, includeTrace: boolean): void {
  if (asJson) {
    stdout.write(JSON.stringify(decision, null, 2) + "\n");
    return;
  }
  stdout.write(`Guard decision: ${decision.effect.toUpperCase()}\n`);
  stdout.write(`  effect:           ${decision.effect}\n`);
  stdout.write(`  allowed:          ${decision.allowed}\n`);
  stdout.write(`  requiresApproval: ${decision.requiresApproval}\n`);
  stdout.write(`  ruleIds:          ${decision.ruleIds.join(", ") || "(none)"}\n`);
  stdout.write(`  reason:           ${decision.reason}\n`);
  stdout.write(`  policyVersion:    ${decision.policyVersion}\n`);
  stdout.write(`  traceId:          ${decision.trace.traceId}\n`);
  if (includeTrace) {
    stdout.write(`${JSON.stringify(decision.trace, null, 2)}\n`);
  }
}

export const guardSubcommand: Subcommand = {
  name: "guard",
  description: "Dirgha Guard policy check, explain trace and decision-log verify",
  async run(argv: string[], ctx: SubcommandCtx): Promise<number> {
    const { flags, positionals } = parseFlags(argv);
    const sub = positionals[0];
    const asJson = flags.json === true;

    if (!sub || sub === "help" || flags.help || flags.h) {
      printGuardHelp();
      return 0;
    }

    if (sub === "verify-log") {
      const target =
        positionals[1] ??
        (typeof flags.log === "string" ? flags.log : undefined);
      if (!target) {
        stderr.write(
          "Usage: dirgha guard verify-log <file> [--expected-head=<hash>] [--expected-count=<n>] [--json]\n",
        );
        return 2;
      }
      const logPath = resolve(ctx.cwd, target);
      if (!existsSync(logPath)) {
        stderr.write(`Guard decision log not found: ${logPath}\n`);
        return 2;
      }
      const expectedHead = stringFlag(flags, "expected-head");
      let expectedCount: number | undefined;
      if (typeof flags["expected-count"] === "string") {
        const n = Number(flags["expected-count"]);
        if (!Number.isInteger(n) || n < 0) {
          stderr.write("--expected-count must be a non-negative integer\n");
          return 2;
        }
        expectedCount = n;
      }
      try {
        const result = verifyDecisionLogFile(logPath, {
          ...(expectedHead !== undefined ? { expectedHead } : {}),
          ...(expectedCount !== undefined ? { expectedCount } : {}),
        });
        if (asJson) {
          stdout.write(JSON.stringify(result, null, 2) + "\n");
        } else if (result.valid) {
          stdout.write(
            `Guard decision log: VALID (${result.count} record${result.count === 1 ? "" : "s"}, head ${result.head})\n`,
          );
        } else {
          stdout.write(
            `Guard decision log: INVALID (${result.reason ?? "invalid"}${result.brokenAtSeq !== undefined ? ` at seq ${result.brokenAtSeq}` : ""})\n`,
          );
        }
        return result.valid ? 0 : 1;
      } catch (err) {
        stderr.write(
          `Cannot read guard decision log: ${err instanceof Error ? err.message : String(err)}\n`,
        );
        return 2;
      }
    }

    if (sub !== "check" && sub !== "explain") {
      stderr.write(`Unknown guard subcommand: "${sub}"\n`);
      printGuardHelp();
      return 2;
    }

    const tool = stringFlag(flags, "tool");
    const action = stringFlag(flags, "action");
    const target = stringFlag(flags, "target");
    if (!tool || !action || !target) {
      stderr.write(
        "Usage: dirgha guard check --tool=<name> --action=<action> --target=<value> [--input='<json>'] [--explain=notes|fails|full] [--log=<file>] [--json]\n",
      );
      return 2;
    }

    let inputs: Record<string, unknown> | undefined;
    if (typeof flags.input === "string") {
      let parsed: unknown;
      try {
        parsed = JSON.parse(flags.input);
      } catch {
        stderr.write("Invalid JSON passed to --input\n");
        return 2;
      }
      inputs =
        typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
          ? (parsed as Record<string, unknown>)
          : { value: parsed };
    }

    const explainFlag = stringFlag(flags, "explain");
    if (
      explainFlag !== undefined &&
      !(EXPLAIN_LEVELS as readonly string[]).includes(explainFlag)
    ) {
      stderr.write(
        `Invalid --explain value ${JSON.stringify(explainFlag)}. Valid: notes | fails | full\n`,
      );
      return 2;
    }
    const explain: ExplainLevel =
      (explainFlag as ExplainLevel | undefined) ?? "fails";

    const call: GuardCall = {
      ...(typeof flags.id === "string" ? { id: flags.id } : {}),
      tool,
      action,
      target,
      ...(inputs !== undefined ? { inputs } : {}),
    };

    const guard = createGuard({ cwd: ctx.cwd });
    let decision = guard.check(call, { explain });

    if (typeof flags.log === "string") {
      const logPath = resolve(ctx.cwd, flags.log);
      try {
        const log = createGuardDecisionLog({ path: logPath });
        await log.append({
          decision,
          call,
          module: "dirgha-cli",
          mode: "check",
          approvalMode: "ask",
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (decision.effect !== "deny") {
          decision = guard.failClosed(
            call,
            "guard.audit_unavailable",
            `audit_unavailable: ${message}`,
            { explain },
          );
        }
        stderr.write(`Guard decision-log write failed: ${message}\n`);
        renderDecision(decision, asJson, sub === "explain");
        return 1;
      }
    }

    renderDecision(decision, asJson, sub === "explain");
    return decision.effect === "allow" ? 0 : 1;
  },
};
