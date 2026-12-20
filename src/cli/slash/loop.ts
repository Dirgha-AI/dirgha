/**
 * /loop — schedule a prompt on an interval or cron expression.
 *
 *   /loop 5m summarize the diff        interval
 *   /loop 0 9 * * 1-5 check the build  five-field cron
 *   /loop list                         active loops with next run
 *   /loop stop <id|all>                cancel one loop or all
 *
 * Add `--max <n>` to bound a loop (default 100, hard cap 1000).
 * The scheduler lives in `../loop.ts`; headless slash contexts that do
 * not provide one get a clear error instead of a silent no-op.
 */

import type { SlashCommand } from "./types.js";
import {
  describeLoopSchedule,
  parseCron,
  parseLoopInterval,
  type LoopEntry,
} from "../loop.js";

const USAGE = [
  "Usage:",
  "  /loop <30s|5m|1h> <prompt> [--max N]       Repeat on an interval",
  "  /loop <min hour dom mon dow> <prompt>      Repeat on a cron schedule",
  "  /loop list                                Show active loops",
  "  /loop stop <id|all>                       Stop one loop or all",
].join("\n");

/** Pull `--max N` / `--max=N` out of the argument list. */
function takeMax(args: string[]): { rest: string[]; max?: number } {
  const rest: string[] = [];
  let max: number | undefined;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--max") {
      const value = args[++i];
      if (value === undefined) throw new Error("--max needs a value");
      max = Number.parseInt(value, 10);
      continue;
    }
    if (arg.startsWith("--max=")) {
      max = Number.parseInt(arg.slice("--max=".length), 10);
      continue;
    }
    rest.push(arg);
  }
  if (max !== undefined && (!Number.isInteger(max) || max < 1)) {
    throw new Error("--max must be a positive integer");
  }
  return max === undefined ? { rest } : { rest, max };
}

/**
 * Split the schedule from the prompt. A schedule is either one interval
 * token or the first five tokens when they form a valid cron expression
 * (quoted or not).
 */
function splitSchedule(args: string[]): { schedule: string; prompt: string } {
  if (args.length === 0) throw new Error("Missing schedule");
  if (parseLoopInterval(args[0]!) !== null) {
    return { schedule: args[0]!, prompt: args.slice(1).join(" ") };
  }
  if (args.length >= 5) {
    const fields = args.slice(0, 5);
    // A shell-quoted cron expression arrives as `"0 9 * * 1-5"` split on
    // whitespace: the quote lives on the first and fifth tokens only.
    const quote = fields[0]![0];
    if (
      (quote === '"' || quote === "'") &&
      fields[0]!.length > 1 &&
      fields[4]!.length > 1 &&
      fields[4]!.endsWith(quote)
    ) {
      fields[0] = fields[0]!.slice(1);
      fields[4] = fields[4]!.slice(0, -1);
    }
    const candidate = fields.join(" ");
    try {
      parseCron(candidate);
      return { schedule: candidate, prompt: args.slice(5).join(" ") };
    } catch {
      /* fall through to the usage error */
    }
  }
  throw new Error(`Invalid schedule "${args[0]}"`);
}

/** Render the active loop table for /loop list. */
export function formatLoopList(entries: LoopEntry[]): string {
  if (entries.length === 0) return "(no active loops)";
  const lines = [`Active loops (${entries.length}):`];
  for (const entry of entries) {
    const next = new Date(entry.nextRunAt).toISOString();
    const prompt =
      entry.prompt.length > 60 ? `${entry.prompt.slice(0, 59)}…` : entry.prompt;
    lines.push(
      `  ${entry.id}  ${describeLoopSchedule(entry.schedule)}  ` +
        `runs ${entry.iterations}/${entry.maxIterations}  next ${next}`,
    );
    lines.push(`    prompt: ${prompt}`);
    if (entry.lastError) lines.push(`    last error: ${entry.lastError}`);
  }
  return lines.join("\n");
}

export const loopCommand: SlashCommand = {
  name: "loop",
  description: "Repeat a prompt on an interval or cron schedule",
  async execute(args, ctx) {
    const scheduler = ctx.getLoopScheduler?.() ?? null;
    if (!scheduler) {
      return "Loop scheduler is not available in this context.";
    }

    let parsed: { rest: string[]; max?: number };
    try {
      parsed = takeMax(args);
    } catch (err) {
      return `${err instanceof Error ? err.message : String(err)}\n${USAGE}`;
    }
    const { rest, max } = parsed;

    if (rest.length === 0 || rest[0] === "list") {
      return formatLoopList(scheduler.list());
    }

    if (rest[0] === "stop") {
      const target = rest[1];
      if (!target) return `Missing loop id.\n${USAGE}`;
      if (target === "all") {
        const count = scheduler.stopAll();
        return count === 0 ? "(no active loops)" : `Stopped ${count} loop(s).`;
      }
      return scheduler.stop(target)
        ? `Stopped ${target}.`
        : `No active loop with id "${target}".`;
    }

    try {
      const { schedule, prompt } = splitSchedule(rest);
      if (prompt.trim().length === 0) {
        return `Missing prompt.\n${USAGE}`;
      }
      const entry = scheduler.start(
        schedule,
        prompt,
        max === undefined ? {} : { maxIterations: max },
      );
      const next = new Date(entry.nextRunAt).toISOString();
      return [
        `Loop ${entry.id} started: ${describeLoopSchedule(entry.schedule)} (max ${entry.maxIterations}).`,
        `Next run: ${next}`,
        "Use /loop list or /loop stop <id> to manage it.",
      ].join("\n");
    } catch (err) {
      return `${err instanceof Error ? err.message : String(err)}\n${USAGE}`;
    }
  },
};
