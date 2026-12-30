/**
 * `dirgha automations` — durable scheduled automations (W1-03 first slice).
 *
 *   dirgha automations list [--json]
 *   dirgha automations add --name <n> --schedule "<cron>" --command <cmd>
 *         [--timezone UTC] [--overlap skip|queue] [--missed skip|run-once]
 *         [--max-retries <n>] [--idempotency-key <key>] [--json]
 *   dirgha automations remove <id|name> [--json]
 *   dirgha automations pause <id|name> [--json]
 *   dirgha automations resume <id|name> [--json]
 *   dirgha automations run <id|name> [--dry-run] [--json]
 *   dirgha automations tick [--json]
 *
 * Schedules are five-field cron expressions in a persisted UTC/IANA timezone.
 * `run --dry-run --json` returns the expected run and session id without
 * writing anything or invoking a runner.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { stdout, stderr } from "node:process";
import type { Subcommand, SubcommandCtx } from "./index.js";
import { parseFlags } from "../flags.js";
import { emitJson, fail, ok } from "../json.js";
import {
  AutomationError,
  AutomationService,
  type AutomationOverlapPolicy,
  type AutomationMissedPolicy,
} from "../../automations/service.js";

const HELP = `Usage: dirgha automations <command> [options]

Durable scheduled automations (five-field cron + UTC/IANA timezone).

Commands:
  list [--json]                                  List automations
  add --name <n> --schedule "<cron>" --command <cmd>
      [--timezone UTC] [--overlap skip|queue] [--missed skip|run-once]
      [--max-retries <n>] [--idempotency-key <key>] [--json]
                                                 Add an automation
  remove <id|name> [--json]                      Remove an automation
  pause <id|name> [--json]                       Pause an automation
  resume <id|name> [--json]                      Resume and recompute next run
  run <id|name> [--dry-run] [--json]             Run now (dry-run prints ids only)
  tick [--json]                                  Run every due automation once
`;

function stringFlag(flags: Record<string, string | boolean>, name: string): string | undefined {
  const value = flags[name];
  return typeof value === "string" ? value : undefined;
}

function printResult(value: unknown, asJson: boolean, text: string): void {
  if (asJson) emitJson(ok(value));
  else stdout.write(`${text}\n`);
}

export const automationsSubcommand: Subcommand = {
  name: "automations",
  description: "Durable scheduled automations (cron + timezone): list, add, remove, pause, resume, run",
  async run(argv: string[], _ctx: SubcommandCtx): Promise<number> {
    const { flags, positionals } = parseFlags(argv);
    const asJson = flags.json === true;
    const sub = positionals[0];
    if (!sub || sub === "help" || flags.help === true || flags.h === true) {
      stdout.write(HELP);
      return 0;
    }
    const failOut = (message: string, code: 1 | 2 = 1): number => {
      if (asJson) emitJson(fail("INVALID_ARGUMENT", message));
      else stderr.write(`${message}\n`);
      return code;
    };
    let service: AutomationService;
    try {
      service = new AutomationService();
    } catch (error) {
      return failOut(error instanceof Error ? error.message : String(error));
    }
    try {
      if (sub === "list") {
        const automations = service.list();
        if (asJson) emitJson(ok({ automations }));
        else if (automations.length === 0) stdout.write("No automations.\n");
        else {
          for (const a of automations) {
            stdout.write(
              `${a.id}  ${a.enabled ? "enabled" : "paused"}  ${a.name}  ${a.schedule} ${a.timezone}  next ${a.nextRunAt}  -> ${a.command}\n`,
            );
          }
        }
        return 0;
      }
      if (sub === "add") {
        const name = stringFlag(flags, "name");
        const schedule = stringFlag(flags, "schedule");
        const command = stringFlag(flags, "command");
        if (!name || !schedule || !command) {
          return failOut("Usage: dirgha automations add --name <n> --schedule \"<cron>\" --command <cmd>", 2);
        }
        const overlapFlag = stringFlag(flags, "overlap");
        const missedFlag = stringFlag(flags, "missed");
        if (overlapFlag !== undefined && overlapFlag !== "skip" && overlapFlag !== "queue") {
          return failOut(`Invalid --overlap: ${overlapFlag} (expected skip|queue)`);
        }
        if (missedFlag !== undefined && missedFlag !== "skip" && missedFlag !== "run-once") {
          return failOut(`Invalid --missed: ${missedFlag} (expected skip|run-once)`);
        }
        const maxRetriesFlag = stringFlag(flags, "max-retries");
        const record = service.add({
          name,
          schedule,
          command,
          ...(stringFlag(flags, "timezone") !== undefined ? { timezone: stringFlag(flags, "timezone")! } : {}),
          ...(overlapFlag !== undefined ? { overlap: overlapFlag as AutomationOverlapPolicy } : {}),
          ...(missedFlag !== undefined ? { missedRun: missedFlag as AutomationMissedPolicy } : {}),
          ...(maxRetriesFlag !== undefined ? { maxRetries: Number.parseInt(maxRetriesFlag, 10) } : {}),
          ...(stringFlag(flags, "idempotency-key") !== undefined
            ? { idempotencyKey: stringFlag(flags, "idempotency-key")! }
            : {}),
        });
        printResult(record, asJson, `Added ${record.id} (${record.name}) next ${record.nextRunAt}`);
        return 0;
      }
      if (sub === "remove" || sub === "pause" || sub === "resume" || sub === "run") {
        const target = positionals[1];
        if (!target) return failOut(`Usage: dirgha automations ${sub} <id|name>`, 2);
        if (sub === "remove") {
          const removed = service.remove(target);
          printResult(removed, asJson, `Removed ${removed.id} (${removed.name})`);
          return 0;
        }
        if (sub === "pause") {
          const paused = service.pause(target);
          printResult(paused, asJson, `Paused ${paused.id} (${paused.name})`);
          return 0;
        }
        if (sub === "resume") {
          const resumed = service.resume(target);
          printResult(resumed, asJson, `Resumed ${resumed.id} (${resumed.name}) next ${resumed.nextRunAt}`);
          return 0;
        }
        const result = await service.run(target, { dryRun: flags["dry-run"] === true });
        printResult(
          result,
          asJson,
          result.dryRun
            ? `Dry run: ${result.automationId} would run as ${result.runId} (session ${result.sessionId})`
            : `Ran ${result.automationId}: ${result.status} (run ${result.runId}, attempts ${result.attempts})`,
        );
        return result.status === "error" ? 1 : 0;
      }
      if (sub === "tick") {
        const results = await service.tick();
        if (asJson) emitJson(ok({ results }));
        else if (results.length === 0) stdout.write("No automations due.\n");
        else {
          for (const r of results) stdout.write(`${r.automationId}: ${r.status} (${r.runId})\n`);
        }
        return results.some((r) => r.status === "error") ? 1 : 0;
      }
      stderr.write(`Unknown automations command: "${sub}"\n${HELP}`);
      return 2;
    } catch (error) {
      return failOut(error instanceof AutomationError || error instanceof Error ? error.message : String(error));
    }
  },
};
