/**
 * `dirgha digest` (alias: `dirgha chief-of-staff`) — Engineering Chief of Staff
 * digest over structured sources: open PRs, agent runs, approvals, budgets and
 * open questions.
 *
 * Offline by default: pass `--fixture` or `--file <path>` to read a structured
 * source bundle. Without either, every source is reported as unavailable
 * rather than inventing data. The optional schedule is off by default.
 */

import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { stderr, stdout } from "node:process";
import {
  DEFAULT_DIGEST_INTERVAL_MINUTES,
  EMPTY_FIXTURE,
  ENGINEERING_FIXTURE,
  baselineFromDigest,
  buildDigestFromBundle,
  formatDigestText,
  loadDigestSchedule,
  nextDigestRunAt,
  parseDigestBundle,
  parseDigestIntervalMinutes,
  resolveDigestSchedule,
  saveDigestSchedule,
  unavailableBundle,
  type DigestBaseline,
  type DigestDocument,
  type DigestScheduleConfig,
} from "../../chief-of-staff/index.js";
import type { Subcommand } from "./index.js";

const HELP = `usage: dirgha digest [options]
       dirgha digest schedule <status|enable|disable> [--interval <minutes>]

Build an Engineering Chief of Staff digest from structured sources: open PRs,
agent runs, approvals, budgets/spend and open questions.

Options:
  --json                  Print the digest as JSON
  --file <path>           Read an offline fixture/source bundle JSON file
  --fixture [name]        Use a built-in offline fixture: engineering | empty
                          (defaults to engineering when no name is given)
  --since <iso>           Reporting window start (ISO-8601); filters activity
  --previous <path>       Compare counts against a previous digest JSON file
  -h, --help              Show this help

Schedule (opt-in, off by default):
  dirgha digest schedule [status]          Show schedule state
  dirgha digest schedule enable --interval 60
  dirgha digest schedule disable

Examples:
  dirgha digest --fixture
  dirgha digest --fixture --json
  dirgha digest --file ./digest-sources.json --since 2026-12-18T12:00:00.000Z
  dirgha digest schedule status`;

interface ParsedDigestArgs {
  json: boolean;
  help: boolean;
  file: string | null;
  fixture: string | null;
  since: string | null;
  previous: string | null;
  interval: string | null;
  positionals: string[];
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function takeValue(argv: string[], index: number, option: string): { value: string; next: number } {
  const value = argv[index + 1];
  if (value === undefined) {
    throw new Error(`Option "${option}" requires a value.`);
  }
  return { value, next: index + 1 };
}

function parseDigestArgs(argv: string[]): ParsedDigestArgs {
  const parsed: ParsedDigestArgs = {
    json: false,
    help: false,
    file: null,
    fixture: null,
    since: null,
    previous: null,
    interval: null,
    positionals: [],
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] as string;
    if (arg === "--json") {
      parsed.json = true;
    } else if (arg === "--help" || arg === "-h") {
      parsed.help = true;
    } else if (arg === "--file") {
      const { value, next } = takeValue(argv, i, arg);
      parsed.file = value;
      i = next;
    } else if (arg.startsWith("--file=")) {
      parsed.file = arg.slice("--file=".length);
    } else if (arg === "--fixture") {
      const candidate = argv[i + 1];
      if (candidate !== undefined && !candidate.startsWith("-")) {
        parsed.fixture = candidate;
        i += 1;
      } else {
        parsed.fixture = "engineering";
      }
    } else if (arg.startsWith("--fixture=")) {
      parsed.fixture = arg.slice("--fixture=".length) || "engineering";
    } else if (arg === "--since") {
      const { value, next } = takeValue(argv, i, arg);
      parsed.since = value;
      i = next;
    } else if (arg.startsWith("--since=")) {
      parsed.since = arg.slice("--since=".length);
    } else if (arg === "--previous") {
      const { value, next } = takeValue(argv, i, arg);
      parsed.previous = value;
      i = next;
    } else if (arg.startsWith("--previous=")) {
      parsed.previous = arg.slice("--previous=".length);
    } else if (arg === "--interval") {
      const { value, next } = takeValue(argv, i, arg);
      parsed.interval = value;
      i = next;
    } else if (arg.startsWith("--interval=")) {
      parsed.interval = arg.slice("--interval=".length);
    } else if (arg.startsWith("-")) {
      throw new Error(`Unknown option "${arg}".\nRun 'dirgha digest --help' for usage.`);
    } else {
      parsed.positionals.push(arg);
    }
  }
  return parsed;
}

function validateSince(raw: string): string {
  if (Number.isNaN(Date.parse(raw))) {
    throw new Error(`--since must be an ISO-8601 timestamp (got "${raw}").`);
  }
  return raw;
}

async function readJsonFile(path: string, label: string): Promise<unknown> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (err) {
    throw new Error(`Cannot read ${label} at ${path}: ${errorMessage(err)}`);
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new Error(`${label} at ${path} is not valid JSON.`);
  }
}

function emitSchedule(
  config: DigestScheduleConfig,
  nextRunAt: string | null,
  json: boolean,
): void {
  if (json) {
    stdout.write(
      `${JSON.stringify(
        {
          enabled: config.enabled,
          intervalMinutes: config.intervalMinutes,
          lastRunAt: config.lastRunAt,
          nextRunAt,
        },
        null,
        2,
      )}\n`,
    );
    return;
  }
  const state = config.enabled ? "on" : "off";
  const suffix = config.enabled
    ? nextRunAt
      ? `; next run: ${nextRunAt}`
      : ""
    : "; opt-in, default off";
  stdout.write(
    `Chief of Staff digest schedule: ${state} (interval ${config.intervalMinutes} minutes${suffix})\n`,
  );
}

async function runSchedule(parsed: ParsedDigestArgs): Promise<number> {
  const action = parsed.positionals[1] ?? "status";
  const stored = await loadDigestSchedule();
  if (action === "status" || action === "show") {
    const resolved = resolveDigestSchedule(process.env, stored);
    emitSchedule(resolved, nextDigestRunAt(resolved, new Date()), parsed.json);
    return 0;
  }
  if (action === "enable" || action === "disable") {
    const intervalMinutes = parsed.interval !== null
      ? parseDigestIntervalMinutes(parsed.interval)
      : (stored?.intervalMinutes ?? DEFAULT_DIGEST_INTERVAL_MINUTES);
    const config: DigestScheduleConfig = {
      version: 1,
      enabled: action === "enable",
      intervalMinutes,
      lastRunAt: stored?.lastRunAt ?? null,
    };
    await saveDigestSchedule(config);
    const resolved = resolveDigestSchedule(process.env, config);
    emitSchedule(resolved, nextDigestRunAt(resolved, new Date()), parsed.json);
    return 0;
  }
  throw new Error(
    `Unknown digest schedule action "${action}" (expected status, enable, or disable).`,
  );
}

async function runDigest(
  parsed: ParsedDigestArgs,
  cwd: string,
): Promise<number> {
  if (parsed.file && parsed.fixture) {
    throw new Error("Use either --file or --fixture, not both.");
  }
  const since = parsed.since ? validateSince(parsed.since) : null;
  let baseline: DigestBaseline | undefined;
  if (parsed.previous) {
    const path = resolve(cwd, parsed.previous);
    baseline = baselineFromDigest(await readJsonFile(path, "previous digest"));
  }

  let digest: DigestDocument;
  if (parsed.file) {
    const path = resolve(cwd, parsed.file);
    const bundle = parseDigestBundle(await readJsonFile(path, "fixture file"));
    digest = await buildDigestFromBundle(bundle, { since, baseline });
  } else if (parsed.fixture) {
    const fixture = parsed.fixture === "engineering"
      ? ENGINEERING_FIXTURE
      : parsed.fixture === "empty"
        ? EMPTY_FIXTURE
        : null;
    if (!fixture) {
      throw new Error(
        `Unknown fixture "${parsed.fixture}" (expected engineering or empty).`,
      );
    }
    digest = await buildDigestFromBundle(fixture, { since, baseline });
  } else {
    const bundle = unavailableBundle(
      "no source adapter configured; use --fixture or --file",
    );
    digest = await buildDigestFromBundle(bundle, { since, baseline });
  }

  if (parsed.json) {
    stdout.write(`${JSON.stringify(digest, null, 2)}\n`);
  } else {
    stdout.write(formatDigestText(digest));
  }
  return 0;
}

export const digestSubcommand: Subcommand = {
  name: "digest",
  aliases: ["chief-of-staff"],
  description:
    "Engineering Chief of Staff digest: PRs, agent runs, approvals, budgets, open questions",
  async run(argv, ctx): Promise<number> {
    try {
      const parsed = parseDigestArgs(argv);
      if (parsed.help || parsed.positionals[0] === "help") {
        stdout.write(`${HELP}\n`);
        return 0;
      }
      const op = parsed.positionals[0];
      if (op === "schedule") {
        return await runSchedule(parsed);
      }
      if (op !== undefined && op !== "run" && op !== "show") {
        throw new Error(`Unknown digest subcommand "${op}".`);
      }
      return await runDigest(parsed, ctx.cwd);
    } catch (err) {
      stderr.write(`dirgha digest: ${errorMessage(err)}\n`);
      return 1;
    }
  },
};
