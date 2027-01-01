/**
 * `dirgha automations` — durable scheduled and event-triggered workflows.
 *
 * Both workflow kinds execute here: legacy shell commands and headless agent
 * prompts. `serve` is a foreground scheduler suitable for a service manager;
 * `emit` dispatches an event to matching enabled automations. Supplying the
 * same event id again suppresses an already-completed duplicate.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { stdout, stderr } from "node:process";
import { resolve } from "node:path";
import type { Subcommand, SubcommandCtx } from "./index.js";
import { parseFlags } from "../flags.js";
import { emitJson, fail, ok } from "../json.js";
import {
  AutomationError,
  AutomationService,
  type AutomationOverlapPolicy,
  type AutomationMissedPolicy,
} from "../../automations/service.js";
import {
  AUTOMATION_DEFAULT_POLL_INTERVAL_MS,
  AUTOMATION_MIN_POLL_INTERVAL_MS,
  serveAutomations,
} from "../../automations/daemon.js";

const HELP = `Usage: dirgha automations <command> [options]

Durable cron schedules and named-event triggers for commands or headless agents.
Exactly one of --schedule or --event is required with one of --command or --prompt.

Commands:
  list [--json]                                  List automations and last status
  add --name <n> (--schedule "<cron>" | --event <name>)
      (--command <cmd> | --prompt <text|-> | --command-file <file>)
      [--timezone UTC] [--model <model>] [--cwd <dir>]
      [--overlap skip|queue] [--missed skip|run-once]
      [--max-retries <n>] [--idempotency-key <key>] [--json]
                                                 Add an automation
  remove <id|name> [--json]                      Remove an automation
  pause <id|name> [--json]                       Pause an automation
  resume <id|name> [--json]                      Resume; schedules restart after now
  run <id|name> [--dry-run] [--json]             Run now (dry-run prints ids only)
  emit <event> --id <stable-id> [--payload <json|@file|-> | --payload-file [file|-]] [--json]
                                                 Dispatch matching event workflows
  tick [--json]                                  Run every due scheduled workflow once
  serve [--interval-ms 30000] [--json]           Poll until SIGINT/SIGTERM (foreground)

Event payloads are JSON objects, at most 64 KiB. Use --payload - to read JSON
from stdin, --payload @file or --payload-file file. A stable producer event id enables duplicate
suppression on retries; concurrent in-flight duplicates share one claim. --payload-file without
a path also reads stdin.
Scheduled runs use five-field cron in an IANA timezone (default UTC). Prompt
workflows use the normal headless-agent provider, tools, permissions and hooks.
Use --prompt - to read a prompt (at most 1 MiB) from stdin.
`;

function stringFlag(flags: Record<string, string | boolean>, name: string): string | undefined {
  const value = flags[name];
  return typeof value === "string" ? value : undefined;
}

function printResult(value: unknown, asJson: boolean, text: string): void {
  if (asJson) emitJson(ok(value));
  else stdout.write(`${text}\n`);
}

async function readBoundedStdin(limit: number): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let bytes = 0;
    let done = false;
    const finish = (fn: () => void) => {
      if (done) return;
      done = true;
      process.stdin.off("readable", onReadable);
      process.stdin.off("end", onEnd);
      process.stdin.off("error", onError);
      fn();
    };
    const onReadable = () => {
      let chunk: Buffer | string | null;
      while ((chunk = process.stdin.read()) !== null) {
        const buffer = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
        bytes += buffer.length;
        if (bytes > limit) {
          finish(() => reject(new AutomationError(`automation input exceeds ${limit} bytes`)));
          return;
        }
        chunks.push(buffer);
      }
    };
    const onEnd = () => finish(() => resolve(Buffer.concat(chunks, bytes).toString("utf8")));
    const onError = (error: Error) => finish(() => reject(error));
    process.stdin.on("readable", onReadable);
    process.stdin.on("end", onEnd);
    process.stdin.on("error", onError);
    onReadable();
  });
}

async function readBoundedFile(path: string, limit: number): Promise<string> {
  if (path.length === 0) throw new AutomationError("@file input needs a nonempty path");
  const { open, stat } = await import("node:fs/promises");
  if (!(await stat(path)).isFile()) throw new AutomationError("automation input must be a regular file");
  const fd = await open(path, "r");
  try {
    const buffer = Buffer.alloc(limit + 1);
    let bytes = 0;
    while (bytes < buffer.length) {
      const { bytesRead } = await fd.read(buffer, bytes, buffer.length - bytes, bytes);
      if (bytesRead === 0) break;
      bytes += bytesRead;
    }
    if (bytes > limit) throw new AutomationError(`automation input exceeds ${limit} bytes`);
    return buffer.subarray(0, bytes).toString("utf8");
  } finally {
    await fd.close();
  }
}

async function readTextInput(raw: string | undefined, limit: number): Promise<string> {
  if (raw === "-") return readBoundedStdin(limit);
  if (raw?.startsWith("@")) return readBoundedFile(raw.slice(1), limit);
  if (raw !== undefined && Buffer.byteLength(raw) > limit) {
    throw new AutomationError(`automation input exceeds ${limit} bytes`);
  }
  return raw ?? "";
}

async function readPayload(raw: string | undefined): Promise<Record<string, unknown>> {
  const text = raw === undefined ? "{}" : await readTextInput(raw, 65_536);
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new AutomationError(`invalid event payload JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new AutomationError("event payload must be a JSON object");
  }
  return parsed as Record<string, unknown>;
}

export const automationsSubcommand: Subcommand = {
  name: "automations",
  description: "Durable cron/event workflows for commands and headless agents",
  async run(argv: string[], ctx: SubcommandCtx): Promise<number> {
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
            const trigger = a.trigger === "schedule"
              ? `cron ${a.schedule} ${a.timezone}; next ${a.nextRunAt}`
              : `event ${a.event}`;
            const workflow = a.prompt !== undefined ? `agent ${JSON.stringify(a.prompt)}` : `command ${a.command}`;
            const status = a.lastStatus ? `; last ${a.lastStatus}` : "";
            stdout.write(`${a.id}  ${a.enabled ? "enabled" : "paused"}  ${a.name}  ${trigger}  -> ${workflow}${status}\n`);
          }
        }
        return 0;
      }
      if (sub === "add") {
        const name = stringFlag(flags, "name");
        const schedule = stringFlag(flags, "schedule");
        const event = stringFlag(flags, "event");
        const commandFlag = stringFlag(flags, "command");
        const promptFlag = stringFlag(flags, "prompt");
        const commandFile = stringFlag(flags, "command-file");
        const model = stringFlag(flags, "model");
        const prompt = promptFlag === "-" ? await readTextInput(promptFlag, 1024 * 1024) : promptFlag;
        let command = commandFlag;
        if (commandFile !== undefined) {
          if (command !== undefined || prompt !== undefined) {
            return failOut("--command-file cannot be combined with --command or --prompt", 2);
          }
          command = await readTextInput(`@${commandFile}`, 1024 * 1024);
        }
        if (!name || (schedule === undefined && event === undefined) || (command === undefined && prompt === undefined)) {
          return failOut("Usage: dirgha automations add --name <n> (--schedule \"<cron>\" | --event <name>) (--command <cmd> | --prompt <text>)", 2);
        }
        if (model !== undefined && prompt === undefined) {
          return failOut("--model is only valid with --prompt", 2);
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
        const cwd = stringFlag(flags, "cwd");
        const record = service.add({
          name,
          ...(schedule !== undefined ? { schedule } : { event: event! }),
          ...(command !== undefined ? { command } : { prompt: prompt! }),
          ...(model !== undefined ? { model } : {}),
          ...(cwd !== undefined ? { cwd: resolve(ctx.cwd, cwd) } : {}),
          ...(stringFlag(flags, "timezone") !== undefined ? { timezone: stringFlag(flags, "timezone")! } : {}),
          ...(overlapFlag !== undefined ? { overlap: overlapFlag as AutomationOverlapPolicy } : {}),
          ...(missedFlag !== undefined ? { missedRun: missedFlag as AutomationMissedPolicy } : {}),
          ...(maxRetriesFlag !== undefined ? { maxRetries: Number.parseInt(maxRetriesFlag, 10) } : {}),
          ...(stringFlag(flags, "idempotency-key") !== undefined
            ? { idempotencyKey: stringFlag(flags, "idempotency-key")! }
            : {}),
        });
        const next = record.trigger === "schedule" ? ` next ${record.nextRunAt}` : ` event ${record.event}`;
        printResult(record, asJson, `Added ${record.id} (${record.name})${next}`);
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
          const next = resumed.trigger === "schedule" ? ` next ${resumed.nextRunAt}` : "";
          printResult(resumed, asJson, `Resumed ${resumed.id} (${resumed.name})${next}`);
          return 0;
        }
        if (flags["dry-run"] === true) {
          const result = await service.run(target, { dryRun: true });
          printResult(
            result,
            asJson,
            `Dry run: ${result.automationId} would run as ${result.runId} (session ${result.sessionId})`,
          );
          return 0;
        }
        const { createAutomationRunner } = await import("../../automations/runner.js");
        const runner = createAutomationRunner({ cwd: ctx.cwd });
        const running = new AutomationService({ runner });
        const result = await running.run(target, { dryRun: false });
        printResult(
          result,
          asJson,
          `Ran ${result.automationId}: ${result.status} (run ${result.runId}, attempts ${result.attempts})${result.error ? `: ${result.error}` : ""}`,
        );
        return result.status === "error" ? 1 : 0;
      }
      if (sub === "emit") {
        const event = positionals[1];
        const id = stringFlag(flags, "id");
        if (!event || !id) return failOut("Usage: dirgha automations emit <event> --id <stable-id> [--payload <json|->]", 2);
        if (flags.payload !== undefined && flags["payload-file"] !== undefined) {
          return failOut("--payload cannot be combined with --payload-file", 2);
        }
        const payloadFile = flags["payload-file"] === true ? "-" : stringFlag(flags, "payload-file");
        const payloadRaw = stringFlag(flags, "payload") ?? (payloadFile !== undefined
          ? payloadFile === "-" ? "-" : `@${payloadFile}`
          : undefined);
        const payload = await readPayload(payloadRaw);
        // The real adapter loads the heavy provider graph only for prompt
        // workflows; a no-match event never initializes a provider.
        const { createAutomationRunner } = await import("../../automations/runner.js");
        const runner = createAutomationRunner({ cwd: ctx.cwd });
        const running = new AutomationService({ runner });
        const results = await running.emit(event, { id, payload });
        if (asJson) emitJson(ok({ event, id, results }));
        else if (results.length === 0) stdout.write(`No enabled automations for ${event}.\n`);
        else for (const result of results) {
          stdout.write(`${result.automationId}: ${result.status} (${result.runId}, event ${id})${result.error ? `: ${result.error}` : ""}\n`);
        }
        return results.some((result) => result.status === "error") ? 1 : 0;
      }
      if (sub === "tick") {
        const { createAutomationRunner } = await import("../../automations/runner.js");
        const runner = createAutomationRunner({ cwd: ctx.cwd });
        // Replace the metadata-only service before ticking so legacy command
        // records have the same real executor as prompt workflows.
        const running = new AutomationService({ runner });
        const results = await running.tick();
        if (asJson) emitJson(ok({ results }));
        else if (results.length === 0) stdout.write("No automations due.\n");
        else for (const result of results) {
          stdout.write(`${result.automationId}: ${result.status} (${result.runId})${result.error ? `: ${result.error}` : ""}\n`);
        }
        return results.some((result) => result.status === "error") ? 1 : 0;
      }
      if (sub === "serve") {
        const rawInterval = stringFlag(flags, "interval-ms");
        const intervalMs = rawInterval === undefined ? AUTOMATION_DEFAULT_POLL_INTERVAL_MS : Number(rawInterval);
        if (!Number.isInteger(intervalMs) || intervalMs < AUTOMATION_MIN_POLL_INTERVAL_MS) {
          return failOut(`--interval-ms must be an integer >= ${AUTOMATION_MIN_POLL_INTERVAL_MS}`, 2);
        }
        const { createAutomationRunner } = await import("../../automations/runner.js");
        const runner = createAutomationRunner({ cwd: ctx.cwd });
        const running = new AutomationService({ runner });
        printResult(
          { status: "started", intervalMs, pid: process.pid },
          asJson,
          `Automation scheduler running (poll ${intervalMs} ms; Ctrl+C to stop)`,
        );
        const result = await serveAutomations(running, {
          intervalMs,
          onTick(results) {
            for (const run of results) {
              if (asJson) emitJson(ok({ type: "automation.run", run }));
              else stdout.write(`${run.automationId}: ${run.status} (${run.runId})${run.error ? `: ${run.error}` : ""}\n`);
            }
          },
        });
        printResult({ status: "stopped", ...result }, asJson, `Automation scheduler stopped (${result.ticks} ticks, ${result.failures} failures)`);
        return result.failures > 0 ? 1 : 0;
      }
      return failOut(`Unknown automations command: "${sub}"\n${HELP}`, 2);
    } catch (error) {
      return failOut(error instanceof AutomationError || error instanceof Error ? error.message : String(error));
    }
  },
};
