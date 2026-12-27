/**
 * `dirgha hooks` — inspect and test lifecycle hooks (command and HTTP).
 *
 *   dirgha hooks list [--json]
 *   dirgha hooks test <event> [--payload=<json>] [--tool=<name>]
 *                             [--dry-run] [--json]
 *
 * `test --dry-run` prints the exact request (method, URL, headers with
 * credential-like values redacted, body) or command argv without sending or
 * running anything. Without `--dry-run` the matching hooks run through the
 * same runner the agent loop uses (bounded timeout, failure policy, audit).
 */

import { stdout, stderr } from "node:process";
import type { Subcommand, SubcommandCtx } from "./index.js";
import { parseFlags } from "../flags.js";
import { loadConfig } from "../config.js";
import {
  buildHookPayload,
  createHooksRunnerFromConfig,
  describeHookRequest,
  normalizeHookDefinitions,
  type HookDefinition,
  type HookLifecycleEvent,
} from "../../hooks/index.js";

const EVENTS: readonly HookLifecycleEvent[] = [
  "session_start",
  "session_end",
  "turn_start",
  "turn_end",
  "pre_tool",
  "post_tool",
];

const LEGACY_EVENT_ALIASES: Record<string, HookLifecycleEvent> = {
  before_turn: "turn_start",
  after_turn: "turn_end",
  before_tool_call: "pre_tool",
  after_tool_call: "post_tool",
};

function printHelp(): void {
  stdout.write(`dirgha hooks — inspect and test lifecycle hooks

Usage:
  dirgha hooks list [--json]
      List configured hooks (command and HTTP) with transport, target,
      timeout, matcher and failure policy.
  dirgha hooks test <event> [--payload=<json>] [--tool=<name>]
                            [--dry-run] [--json]
      Run the hooks configured for one event. --dry-run prints the exact
      HTTP request (secrets redacted) or command argv without sending or
      running anything. --tool sets the tool name for pre_tool/post_tool
      matchers and payloads.

Events: ${EVENTS.join(", ")}
Legacy aliases: ${Object.keys(LEGACY_EVENT_ALIASES).join(", ")}

Hooks are configured under "hooks" in ~/.dirgha/config.json or a trusted
project .dirgha/config.json. HTTP hook example:
  { "type": "http", "url": "https://hooks.example.com/dirgha",
    "headers": { "Authorization": "Bearer …" }, "secret": "…", "timeout": 5000 }
`);
}

function resolveEvent(raw: string): HookLifecycleEvent | undefined {
  const key = raw.trim().toLowerCase();
  if ((EVENTS as readonly string[]).includes(key)) return key as HookLifecycleEvent;
  return LEGACY_EVENT_ALIASES[key];
}

/** Hide query strings and userinfo so tokens in a webhook URL never print. */
function displayUrl(url: string | undefined): string {
  if (!url) return "(missing url)";
  try {
    const parsed = new URL(url);
    const query = parsed.search ? "?<redacted>" : "";
    return `${parsed.protocol}//${parsed.host}${parsed.pathname}${query}`;
  } catch {
    return url;
  }
}

function hookRow(def: HookDefinition): Record<string, unknown> {
  return {
    event: def.event,
    sourceEvent: def.sourceEvent,
    transport: def.transport,
    target: def.transport === "http" ? displayUrl(def.url) : def.command,
    timeoutMs: def.timeoutMs,
    ...(def.matcher ? { matcher: def.matcher } : {}),
    ...(def.onFailure ? { onFailure: def.onFailure } : {}),
    ...(def.headers ? { headerNames: Object.keys(def.headers) } : {}),
    ...(def.secret ? { signed: true } : {}),
    ...(def.invalid ? { invalid: def.invalid } : {}),
  };
}

function parsePayload(raw: string | boolean | undefined): Record<string, unknown> | { error: string } {
  if (raw === undefined) return {};
  if (typeof raw !== "string") return { error: "--payload needs a JSON object" };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    return { error: `--payload is not valid JSON: ${error instanceof Error ? error.message : String(error)}` };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { error: "--payload must be a JSON object" };
  }
  return parsed as Record<string, unknown>;
}

function buildTestPayload(
  event: HookLifecycleEvent,
  cwd: string,
  extra: Record<string, unknown>,
  tool: string | undefined,
): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    sessionId: "cli",
    cwd,
    ...extra,
  };
  if (event === "pre_tool" || event === "post_tool") {
    payload.call = { id: "hook-test", name: tool ?? "shell", input: {} };
    if (event === "post_tool") payload.result = { content: "", isError: false };
  }
  return payload;
}

export async function runHooks(argv: string[], ctx?: SubcommandCtx): Promise<number> {
  const [action, ...rest] = argv;
  const cwd = ctx?.cwd ?? process.cwd();
  if (!action || action === "help" || action === "--help" || action === "-h") {
    printHelp();
    return action ? 0 : 1;
  }
  const parsed = parseFlags(rest);
  const json = parsed.flags.json === true;

  if (action === "list") {
    const config = await loadConfig(cwd);
    const defs = normalizeHookDefinitions(config.hooks);
    if (json) {
      stdout.write(
        `${JSON.stringify(
          {
            hooks: defs.map(hookRow),
            failurePolicy: config.hooks?.failurePolicy ?? null,
            events: EVENTS,
          },
          null,
          2,
        )}\n`,
      );
      return 0;
    }
    if (defs.length === 0) {
      stdout.write(`No hooks configured.\nEvents: ${EVENTS.join(", ")}\n`);
      return 0;
    }
    stdout.write(`Hooks (${defs.length})\n`);
    for (const def of defs) {
      const row = hookRow(def);
      const extras = [
        `${def.timeoutMs}ms`,
        def.matcher ? `matcher=${def.matcher}` : "",
        def.onFailure ? `onFailure=${def.onFailure}` : "",
        def.secret ? "signed" : "",
        def.invalid ? `INVALID: ${def.invalid}` : "",
      ].filter(Boolean);
      stdout.write(`  ${def.event}  [${def.transport}]  ${String(row.target)}  (${extras.join(", ")})\n`);
    }
    return 0;
  }

  if (action === "test") {
    const rawEvent = parsed.positionals[0];
    if (!rawEvent) {
      stderr.write(`hooks test needs an event (${EVENTS.join(", ")}).\n`);
      return 2;
    }
    const event = resolveEvent(rawEvent);
    if (!event) {
      stderr.write(`unknown hook event '${rawEvent}'; expected one of ${EVENTS.join(", ")}.\n`);
      return 2;
    }
    const extra = parsePayload(parsed.flags.payload);
    if ("error" in extra) {
      stderr.write(`${extra.error}\n`);
      return 2;
    }
    const tool = typeof parsed.flags.tool === "string" ? parsed.flags.tool : undefined;
    const payload = buildTestPayload(event, cwd, extra, tool);
    const config = await loadConfig(cwd);
    const defs = normalizeHookDefinitions(config.hooks).filter((def) => def.event === event);
    const matching = defs.filter((def) => {
      if (!def.matcher) return true;
      if (!tool) return false;
      try {
        return new RegExp(def.matcher).test(tool);
      } catch {
        return false;
      }
    });

    if (parsed.flags["dry-run"] === true) {
      const plan = matching.map((def) => describeHookRequest(def, payload));
      if (json) {
        stdout.write(`${JSON.stringify({ dryRun: true, event, hooks: plan }, null, 2)}\n`);
      } else if (plan.length === 0) {
        stdout.write(`No hooks configured for ${event}${tool ? ` matching tool '${tool}'` : ""}.\n`);
      } else {
        stdout.write(`Dry run: ${plan.length} hook(s) for ${event}; nothing was sent or run.\n`);
        for (const item of plan) {
          if (item.transport === "http" && item.request) {
            stdout.write(`\n${item.request.method} ${item.request.url}\n`);
            for (const [name, value] of Object.entries(item.request.headers)) {
              stdout.write(`  ${name}: ${value}\n`);
            }
            stdout.write(`  body: ${item.request.body}\n`);
          } else {
            stdout.write(`\ncommand: ${(item.argv ?? []).join(" ")}\n`);
            stdout.write(`  stdin: ${JSON.stringify(buildHookPayload({ event: item.event, sourceEvent: item.sourceEvent }, payload))}\n`);
          }
          if (item.invalid) stdout.write(`  invalid: ${item.invalid}\n`);
        }
      }
      return 0;
    }

    if (matching.length === 0) {
      if (json) {
        stdout.write(`${JSON.stringify({ ok: true, event, blocked: false, results: [] }, null, 2)}\n`);
      } else {
        stdout.write(`No hooks configured for ${event}${tool ? ` matching tool '${tool}'` : ""}.\n`);
      }
      return 0;
    }

    const runner = createHooksRunnerFromConfig(config, {
      sessionId: "cli",
      cwd,
      onLog: (line) => stderr.write(`${line}\n`),
    });
    const outcome = await runner.runEvent(event, payload, tool ? { toolName: tool } : {});
    await runner.flush();
    if (json) {
      stdout.write(
        `${JSON.stringify(
          {
            ok: !outcome.blocked,
            event,
            blocked: outcome.blocked,
            ...(outcome.reason ? { reason: outcome.reason } : {}),
            results: outcome.results.map((result) => ({
              event: result.event,
              sourceEvent: result.sourceEvent,
              transport: result.transport,
              command: result.command,
              ...(result.statusCode !== undefined ? { statusCode: result.statusCode } : {}),
              exitCode: result.exitCode,
              timedOut: result.timedOut,
              durationMs: result.durationMs,
              ok: result.ok,
              ...(result.block ? { block: result.block } : {}),
              stdout: result.stdout.slice(0, 2000),
              stderr: result.stderr.slice(0, 2000),
            })),
          },
          null,
          2,
        )}\n`,
      );
    } else {
      for (const result of outcome.results) {
        const status = result.ok ? (result.block ? "vetoed" : "ok") : "failed";
        const code = result.transport === "http" && result.statusCode !== undefined
          ? `HTTP ${result.statusCode}`
          : `exit ${result.exitCode}`;
        stdout.write(`  [${status}] ${result.sourceEvent} [${result.transport}] ${code} (${result.durationMs}ms)\n`);
        if (result.stderr.trim()) stdout.write(`    ${result.stderr.trim().split("\n")[0]}\n`);
      }
      if (outcome.blocked) stdout.write(`Blocked: ${outcome.reason ?? "hook blocked"}\n`);
      else stdout.write(`${outcome.results.length} hook(s) ran; nothing blocked.\n`);
    }
    return outcome.blocked ? 1 : 0;
  }

  stderr.write(`hooks: unknown subcommand "${action}". Run 'dirgha hooks --help'.\n`);
  return 2;
}

export const hooksSubcommand: Subcommand = {
  name: "hooks",
  description: "Inspect and test lifecycle hooks (command and HTTP)",
  run: runHooks,
};
