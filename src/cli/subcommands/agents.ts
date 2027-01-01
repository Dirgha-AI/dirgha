/**
 * `dirgha agents` — inspect custom agent definitions and background runs.
 *
 *   dirgha agents view [--active] [--json]  Unified board: runs, agents, commands
 *   dirgha agents status [--json]    Background run dashboard
 *   dirgha agents list [--json]      Markdown-defined agents (project + user)
 *   dirgha agents commands [--json]  Markdown/TOML-defined slash commands
 *   dirgha agents stop <id>          Request a run to stop
 *   dirgha agents wait <id>          Wait for durable terminal state
 *   dirgha agents resume <id>        Replay a completed run (read-only)
 *   dirgha agents validate [--json]  Validate every definition file
 *   dirgha agents watch <id> [--from=<seq>] [--follow] [--interval=<ms>] [--json]
 *                                     Durable job checkpoint and event log
 *   dirgha agents attach <id> [--watcher=<id>] [--label=<text>] [--json]
 *                                     Register a watcher on a durable job
 *   dirgha agents detach <id> <watcherId> [--json]
 *                                     Remove a watcher registration
 *   dirgha agents federation [--json] Local durable jobs plus the remote view
 *
 * Runs are mirrored to `~/.dirgha/agents/runs.json` by the owning session,
 * so `status` shows the last persisted snapshot from any process. `stop`
 * writes a stop request that the owning session reconciles; a run that has
 * already finished is reported as such.
 */

import { readFile } from "node:fs/promises";
import { stdout } from "node:process";
import type { Subcommand, SubcommandCtx } from "./index.js";
import { parseFlags } from "../flags.js";
import { builtInTools } from "../../tools/index.js";
import {
  effectiveAgentTools,
  loadAgentDefinitions,
} from "../../agents/definitions.js";
import { loadCustomCommands } from "../../agents/commands.js";
import { createAgentDefinition } from "../../agents/create.js";
import {
  FileDashboardStore,
  lookupBackgroundAgent,
  renderAgentDashboard,
  waitForDurableBackgroundAgent,
  type BackgroundAgentRecord,
} from "../../agents/background.js";
import { extractText } from "../../kernel/message.js";
import type { ReadonlySessionReplay } from "../../context/session.js";

import { type BackgroundReplayErrorCode } from "../../agents/replay.js";
import { redactMemoryText } from "../../context/memory-policy.js";
import { reportMemoryRetrievalDrop } from "../../context/memory-content-guard.js";
import {
  attachWatcher,
  detachWatcher,
  FileBackgroundJobStore,
  getJobSnapshot,
  isTerminalDurableState,
  type BackgroundJobEvent,
  type BackgroundJobStore,
  type JobCheckpoint,
} from "../../agents/durable.js";
import {
  buildFederationView,
  createArnikoJobsClient,
  type ArnikoJobsClient,
} from "../../agents/remote.js";
import {
  agentBoardJson,
  buildAgentBoard,
  renderAgentBoard,
} from "../../agents/board.js";

const EXIT_OK = 0;
const EXIT_FAILED = 1;
const EXIT_TIMEOUT = 2;
const DEFAULT_WAIT_TIMEOUT_MS = 30_000;
const MAX_WAIT_TIMEOUT_SECONDS = 24 * 60 * 60;

function printHelp(): void {
  stdout.write(
    `dirgha agents — custom agent definitions and background runs

Usage:
  dirgha agents view [--active] [--json]  Unified board: runs, agents, commands
  dirgha agents status [--json]     Background run dashboard
  dirgha agents list [--json]       Custom agents from .dirgha/agents
  dirgha agents commands [--json]   Custom commands from .dirgha/commands
  dirgha agents stop <id>           Request a background run to stop
  dirgha agents wait <id> [options] Wait for a durable terminal state
  dirgha agents resume <id> [--json]
                                    Replay a completed run's saved session
  dirgha agents validate [--json]   Validate all definition files
  dirgha agents create <name> --description <text> [--prompt <text>]
        [--model <id>] [--tools a,b] [--deny a,b] [--mode primary|subagent|all]
        [--scope project|user] [--force] [--json]
                                    Write a new agent definition file
  dirgha agents watch <id> [--from=<seq>] [--follow] [--interval=<ms>] [--json]
                                    Durable job checkpoint and event log
  dirgha agents attach <id> [--watcher=<id>] [--label=<text>] [--json]
                                    Register a watcher on a durable job
  dirgha agents detach <id> <watcherId> [--json]
                                    Remove a watcher registration
  dirgha agents federation [--json] Local durable jobs plus the remote view

Wait options:
  --timeout <seconds>  Deadline from 0 to 86400 (default: 30; 0 checks once)
  --json               Machine-readable result

resume only replays existing session history; it never starts a new turn.
Exit codes: 0 ok, 1 refused/failed, 2 wait timeout.

Agent files are Markdown with frontmatter:
  .dirgha/agents/<name>.md            project agents
  ~/.dirgha/agents/<name>.md          user agents
  .opencode/agents/<name>.md          project agents (OpenCode compat; .dirgha wins)
  ~/.config/opencode/agents/<name>.md user agents (OpenCode compat)
`,
  );
}

function knownToolNames(): string[] {
  return builtInTools.map((tool) => tool.name);
}

export interface AgentsCtx extends SubcommandCtx {
  /** Directory holding durable job manifests and event logs (tests). */
  stateDir?: string;
  jobStore?: BackgroundJobStore;
  remoteJobs?: ArnikoJobsClient;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

function jobStoreFor(ctx?: AgentsCtx): BackgroundJobStore {
  if (ctx?.jobStore) return ctx.jobStore;
  return new FileBackgroundJobStore(ctx?.stateDir ? { dir: ctx.stateDir } : {});
}

function renderEvent(event: BackgroundJobEvent): string {
  const prefix = `#${event.seq} ${event.type}`;
  switch (event.type) {
    case "created":
    case "state":
    case "output":
      return `${prefix} ${event.state} — ${event.lastLine}`;
    case "progress": {
      const parts: string[] = [];
      if (event.lastLine !== undefined) parts.push(event.lastLine);
      if (event.usage) parts.push(`tokens ${event.usage.inputTokens}/${event.usage.outputTokens}`);
      if (event.sessionId) parts.push(`session ${event.sessionId}`);
      return `${prefix} ${parts.join(" · ") || "(update)"}`;
    }
    case "resumed":
      return `${prefix} attempt ${event.attempt} from checkpoint #${event.fromSeq} by ${event.owner}`;
  }
}

function renderCheckpoint(checkpoint: JobCheckpoint, name: string): string {
  return `job ${checkpoint.jobId} [${checkpoint.state}] checkpoint #${checkpoint.seq} · ${name} — ${checkpoint.lastLine || "-"}`;
}

function commandError(code: string, message: string, json: boolean): number {
  if (json) {
    stdout.write(`${JSON.stringify({ ok: false, error: { code, message } }, null, 2)}\n`);
  } else {
    stdout.write(`${message}\n`);
  }
  return EXIT_FAILED;
}

interface WaitArgs {
  id?: string;
  json: boolean;
  help: boolean;
  timeoutMs: number;
  error?: string;
}

function parseWaitArgs(argv: readonly string[]): WaitArgs {
  const positionals: string[] = [];
  const json = argv.includes("--json");
  const help = argv.includes("--help") || argv.includes("-h");
  let timeoutMs = DEFAULT_WAIT_TIMEOUT_MS;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--json") {
      continue;
    }
    if (arg === "--help" || arg === "-h") {
      continue;
    }
    if (arg === "--timeout" || arg.startsWith("--timeout=")) {
      let raw: string | undefined;
      if (arg === "--timeout") {
        raw = argv[i + 1];
        if (raw !== undefined) i++;
      } else {
        raw = arg.slice("--timeout=".length);
      }
      const seconds = raw === undefined || raw.trim() === "" ? Number.NaN : Number(raw);
      if (
        !Number.isFinite(seconds) ||
        seconds < 0 ||
        seconds > MAX_WAIT_TIMEOUT_SECONDS
      ) {
        return {
          json,
          help,
          timeoutMs,
          error: `--timeout must be a number from 0 to ${MAX_WAIT_TIMEOUT_SECONDS} seconds`,
        };
      }
      timeoutMs = Math.round(seconds * 1000);
      continue;
    }
    if (arg.startsWith("-")) {
      return { json, help, timeoutMs, error: `Unknown wait option: ${arg.replace(/[^\x20-\x7e]/g, "?")}` };
    }
    positionals.push(arg);
  }
  if (positionals.length !== 1) {
    return { json, help, timeoutMs, error: "Usage: dirgha agents wait <id> [--timeout seconds] [--json]" };
  }
  return { id: positionals[0], json, help, timeoutMs };
}

function truncateUtf8Bytes(text: string, limit: number): string {
  if (Buffer.byteLength(text, "utf8") <= limit) return text;
  let length = 0;
  let result = "";
  for (const character of text) {
    const bytes = Buffer.byteLength(character, "utf8");
    if (length + bytes > limit) break;
    length += bytes;
    result += character;
  }
  return result;
}

function jsonSafeAgentMessage(text: string): string {
  return text.replace(/[\\"]/g, "?").replace(/[\u0000-\u001f\u007f]/g, "?");
}

function metadataRefusal(code: BackgroundReplayErrorCode, json: boolean, rules: readonly string[] = []): number {
  if (code === "poisoned-metadata") reportMemoryRetrievalDrop("background agent run metadata", 1, rules);
  return commandError(code, "Agent metadata refused; use a valid non-poisoned lifecycle record.", json);
}

function writeReplayText(record: Pick<BackgroundAgentRecord, "id" | "name">, replay: {
  messages: ReadonlySessionReplay["messages"];
  filtered: { dropped: number; rules: string[] };
  bounded: boolean;
}): void {
  stdout.write(`Agent run ${record.id} (${record.name}) — completed\n`);
  stdout.write(`  replayed: ${replay.messages.length} message(s), read-only; no new turn\n`);
  if (replay.filtered.dropped > 0) {
    stdout.write(
      `  filtered: ${replay.filtered.dropped} poisoned entr${replay.filtered.dropped === 1 ? "y" : "ies"} (${replay.filtered.rules.join(", ")})\n`,
    );
  }
  const lastAssistant = [...replay.messages].reverse().find((message) => message.role === "assistant");
  const excerpt = extractText(lastAssistant ?? { role: "system", content: "" })
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "?");
  if (excerpt) stdout.write(`\nLast assistant (bounded to 4096 bytes):\n${truncateUtf8Bytes(excerpt, 4096)}\n`);
  if (replay.bounded) {
    stdout.write("\nBounded replay: older entries outside the byte/tail window were omitted.\n");
  }
}

export async function runAgents(argv: string[], ctx?: AgentsCtx): Promise<number> {

  const [action, ...rest] = argv;
  const cwd = ctx?.cwd ?? process.cwd();
  if (!action || action === "help" || action === "--help" || action === "-h") {
    printHelp();
    return EXIT_OK;
  }
  const parsed = parseFlags(rest);
  const json = parsed.flags.json === true;

  switch (action) {
    case "view": {
      const board = await buildAgentBoard({
        cwd,
        knownTools: knownToolNames(),
        activeOnly: parsed.flags.active === true,
      });
      if (json) {
        stdout.write(`${JSON.stringify(agentBoardJson(board), null, 2)}\n`);
      } else {
        stdout.write(`${renderAgentBoard(board)}\n`);
      }
      return board.errors.length > 0 ? EXIT_FAILED : EXIT_OK;
    }
    case "status": {
      const records = new FileDashboardStore().load();
      if (json) {
        stdout.write(`${JSON.stringify({ agents: records }, null, 2)}\n`);
      } else {
        stdout.write(`${renderAgentDashboard(records)}\n`);
      }
      return EXIT_OK;
    }
    case "list": {
      const { agents, errors } = await loadAgentDefinitions({
        cwd,
        knownTools: knownToolNames(),
      });
      if (json) {
        stdout.write(`${JSON.stringify({ agents, errors }, null, 2)}\n`);
        return errors.length > 0 ? EXIT_FAILED : EXIT_OK;
      }
      stdout.write(`Custom agents (${agents.length})\n`);
      for (const agent of agents) {
        const tools = effectiveAgentTools(agent, knownToolNames());
        stdout.write(
          `  ${agent.name}  ${agent.description}  [${agent.source}; ${
            tools.length === 0 ? "no tools" : tools.join(",")
          }]\n`,
        );
      }
      for (const error of errors) stdout.write(`  error: ${error.path}: ${error.message}\n`);
      return errors.length > 0 ? EXIT_FAILED : EXIT_OK;
    }
    case "commands": {
      const { commands, errors } = await loadCustomCommands({ cwd });
      if (json) {
        stdout.write(`${JSON.stringify({ commands, errors }, null, 2)}\n`);
        return errors.length > 0 ? EXIT_FAILED : EXIT_OK;
      }
      stdout.write(`Custom commands (${commands.length})\n`);
      for (const command of commands) {
        const args =
          command.arguments.length > 0 ? ` <${command.arguments.join("> <")}>` : "";
        stdout.write(`  /${command.name}${args}  ${command.description}  [${command.source}]\n`);
      }
      for (const error of errors) stdout.write(`  error: ${error.path}: ${error.message}\n`);
      return errors.length > 0 ? EXIT_FAILED : EXIT_OK;
    }
    case "stop": {
      const id = parsed.positionals[0];
      if (!id) {
        stdout.write("usage: dirgha agents stop <id>\n");
        return EXIT_FAILED;
      }
      const requested = new FileDashboardStore().requestStop(id);
      stdout.write(
        requested
          ? `Stop requested for ${id}. The owning session applies it on its next status or save.\n`
          : `No queued or running agent matches "${id}".\n`,
      );
      return requested ? EXIT_OK : EXIT_FAILED;
    }
    case "wait": {
      const args = parseWaitArgs(rest);
      if (args.help) {
        stdout.write("usage: dirgha agents wait <id> [--timeout <seconds>] [--json]\n");
        return EXIT_OK;
      }
      if (args.error) {
        const code = args.error.startsWith("Unknown wait option") ? "unknown-option" : args.error.startsWith("Usage:") ? "usage" : "invalid-timeout";
        return commandError(code, args.error, args.json);
      }
      if (!args.id) return commandError("usage", "Usage: dirgha agents wait <id> [--timeout seconds] [--json]", args.json);
      const id = args.id;
      if (id.length > 1024 || redactMemoryText(id) !== id) {
        return commandError("invalid-id", "Agent run id failed the read gate.", args.json);
      }
      try {
        const outcome = await waitForDurableBackgroundAgent(new FileDashboardStore(), id, {
          timeoutMs: args.timeoutMs,
        });
        if (outcome.status === "not-found") {
          return commandError("not-found", `No agent run matches "${args.id}".`, args.json);
        }
        if (outcome.status === "ambiguous") {
          return commandError(
            "ambiguous-id",
            jsonSafeAgentMessage(`Agent run id "${args.id}" is ambiguous: ${outcome.matches.join(", ")}`),
            args.json,
          );
        }
        if (outcome.status === "metadata-refused") {
          return metadataRefusal(
            outcome.reason === "poisoned" ? "poisoned-metadata" : "invalid-metadata",
            args.json, outcome.rules,
          );
        }
        if (outcome.status === "timeout") {
          if (args.json) {
            stdout.write(
              `${JSON.stringify({ outcome: "timeout", timedOut: true, waitedMs: outcome.waitedMs, agent: outcome.record }, null, 2)}\n`,
            );
          } else {
            stdout.write(
              `Timed out after ${(outcome.waitedMs / 1000).toFixed(1)}s waiting for ${args.id}; latest state: ${outcome.record?.state ?? "unknown"}.\n`,
            );
          }
          return EXIT_TIMEOUT;
        }
        const { record } = outcome;
        if (args.json) {
          stdout.write(
            `${JSON.stringify({ outcome: record.state, timedOut: false, waitedMs: outcome.waitedMs, agent: record }, null, 2)}\n`,
          );
        } else {
          stdout.write(
            `${record.id} reached ${record.state} after ${(outcome.waitedMs / 1000).toFixed(1)}s.\n`,
          );
        }
        return record.state === "completed" ? EXIT_OK : EXIT_FAILED;
      } catch (error) {
        return commandError("wait-failed", "Background agent wait failed; no session was opened.", args.json);
      }
    }
    case "resume": {
      const resumeRest = rest.filter((arg) => !arg.startsWith("-"));
      if (rest.includes("--help") || rest.includes("-h")) {
        stdout.write(
          "usage: dirgha agents resume <id> [--json]\n" +
            "  Replay a completed agent run's saved session; read-only, no new turn.\n",
        );
        return EXIT_OK;
      }
      const unknownResumeFlag = rest.find((arg) => arg.startsWith("-") && arg !== "--json");
      if (unknownResumeFlag) {
        return commandError("unknown-option", `unknown resume option ${unknownResumeFlag}`, json);
      }
      const id = resumeRest[0];
      if (!id || resumeRest.length > 1) {
        return commandError(
          "usage",
          "usage: dirgha agents resume <id> [--json] (read-only replay; no new prompt or turn)",
          json,
        );
      }
      if (id.length > 1024 || redactMemoryText(id) !== id) {
        return commandError("invalid-id", "Agent run id is invalid.", json);
      }
      const lookup = lookupBackgroundAgent(new FileDashboardStore().load(), id);
      if (lookup.kind === "not-found") {
        return commandError("not-found", `No agent run matches "${id}".`, json);
      }
      if (lookup.kind === "ambiguous") {
        return commandError(
          "ambiguous-id",
          jsonSafeAgentMessage(`Agent run id "${id}" is ambiguous: ${lookup.matches.join(", ")}`),
          json,
        );
      }
      try {
        const { replayBackgroundAgent } = await import("../../agents/replay.js");
        const replay = await replayBackgroundAgent(lookup.record);
        if (json) {
          stdout.write(`${JSON.stringify({ ok: true, run: replay.run, replay }, null, 2)}\n`);
        } else {
          writeReplayText(replay.run, replay);
        }
        return EXIT_OK;
      } catch (error) {
        const { BackgroundReplayError } = await import("../../agents/replay.js");
        if (error instanceof BackgroundReplayError) {
          return commandError(error.code, error.message, json);
        }
        return commandError(
          "replay-failed",
          `Could not replay agent run: ${error instanceof Error ? error.message : String(error)}`,
          json,
        );
      }
    }
    case "create": {
      const args = rest;
      const positionals: string[] = [];
      const options: Record<string, string> = {};
      let force = false;
      let jsonOut = json;
      for (let index = 0; index < args.length; index += 1) {
        const arg = args[index]!;
        if (!arg.startsWith("--")) {
          positionals.push(arg);
          continue;
        }
        const eq = arg.indexOf("=");
        const key = eq >= 0 ? arg.slice(2, eq) : arg.slice(2);
        if (key === "force") {
          force = true;
          continue;
        }
        if (key === "json") {
          jsonOut = true;
          continue;
        }
        let value: string | undefined;
        if (eq >= 0) {
          value = arg.slice(eq + 1);
        } else {
          const next = args[index + 1];
          if (next !== undefined && !next.startsWith("--")) {
            value = next;
            index += 1;
          }
        }
        if (value === undefined) {
          return commandError("usage", `missing value for --${key}`, jsonOut);
        }
        options[key] = value;
      }
      const name = positionals[0];
      if (!name) {
        stdout.write(
          "usage: dirgha agents create <name> --description <text> [--prompt <text>] [--model <id>] [--tools a,b] [--deny a,b] [--mode primary|subagent|all] [--scope project|user] [--force] [--json]\n",
        );
        return EXIT_FAILED;
      }
      const description = (options["description"] ?? "").trim();
      if (!description) {
        return commandError(
          "usage",
          "missing --description <text>: say what the agent does",
          jsonOut,
        );
      }
      let prompt = options["prompt"];
      const promptFile = options["prompt-file"];
      if (prompt === undefined && promptFile !== undefined) {
        try {
          prompt = await readFile(promptFile, "utf8");
        } catch (error) {
          return commandError(
            "usage",
            `cannot read --prompt-file ${promptFile}: ${error instanceof Error ? error.message : String(error)}`,
            jsonOut,
          );
        }
      }
      const promptText = (prompt ?? `You are ${name}. ${description}`).trim();
      const listOption = (value: string | undefined): string[] =>
        (value ?? "")
          .split(",")
          .map((item) => item.trim())
          .filter((item) => item.length > 0);
      const modeFlag = options["mode"];
      if (modeFlag !== undefined && !["primary", "subagent", "all"].includes(modeFlag)) {
        return commandError(
          "usage",
          `unknown --mode ${modeFlag} (expected primary, subagent or all)`,
          jsonOut,
        );
      }
      const scopeFlag = options["scope"];
      if (scopeFlag !== undefined && !["project", "user"].includes(scopeFlag)) {
        return commandError(
          "usage",
          `unknown --scope ${scopeFlag} (expected project or user)`,
          jsonOut,
        );
      }
      try {
        const created = await createAgentDefinition({
          name,
          description,
          prompt: promptText,
          ...(options["model"] !== undefined ? { model: options["model"] } : {}),
          tools: listOption(options["tools"]),
          deny: listOption(options["deny"]),
          ...(modeFlag !== undefined
            ? { mode: modeFlag as "primary" | "subagent" | "all" }
            : {}),
          scope: scopeFlag === "user" ? "user" : "project",
          cwd,
          force,
          knownTools: knownToolNames(),
        });
        if (jsonOut) {
          stdout.write(
            `${JSON.stringify(
              {
                ok: true,
                name: created.definition.name,
                path: created.path,
                source: created.source,
                model: created.definition.model ?? null,
                tools: created.definition.tools.allow,
                deny: created.definition.tools.deny,
              },
              null,
              2,
            )}\n`,
          );
        } else {
          stdout.write(
            `Created agent ${created.definition.name} at ${created.path}\n` +
              `Run it with: dirgha run --agent ${created.definition.name}\n`,
          );
        }
        return EXIT_OK;
      } catch (error) {
        return commandError(
          "create-failed",
          error instanceof Error ? error.message : String(error),
          jsonOut,
        );
      }
    }
    case "validate": {
      const agents = await loadAgentDefinitions({ cwd, knownTools: knownToolNames() });
      const commands = await loadCustomCommands({ cwd });
      const errors = [...agents.errors, ...commands.errors];
      if (json) {
        stdout.write(
          `${JSON.stringify(
            {
              ok: errors.length === 0,
              agents: agents.agents.length,
              commands: commands.commands.length,
              errors,
            },
            null,
            2,
          )}\n`,
        );
      } else if (errors.length === 0) {
        stdout.write(
          `ok: ${agents.agents.length} agent(s), ${commands.commands.length} command(s)\n`,
        );
      } else {
        stdout.write(`invalid: ${errors.length} error(s)\n`);
        for (const error of errors) stdout.write(`  ${error.path}: ${error.message}\n`);
      }
      return errors.length === 0 ? EXIT_OK : EXIT_FAILED;
    }
    case "watch": {
      const id = parsed.positionals[0];
      if (!id) {
        stdout.write("usage: dirgha agents watch <id> [--from=<seq>] [--follow] [--interval=<ms>] [--json]\n");
        return EXIT_FAILED;
      }
      const fromFlag = parsed.flags.from;
      const from =
        fromFlag === undefined
          ? 0
          : typeof fromFlag === "string" && /^\d+$/.test(fromFlag)
            ? Number(fromFlag)
            : Number.NaN;
      if (!Number.isInteger(from) || from < 0) {
        stdout.write(`invalid --from value "${String(fromFlag)}"\n`);
        return EXIT_FAILED;
      }
      const intervalFlag = parsed.flags.interval;
      const rawInterval =
        intervalFlag === undefined
          ? 1000
          : typeof intervalFlag === "string" && /^\d+$/.test(intervalFlag)
            ? Number(intervalFlag)
            : Number.NaN;
      if (!Number.isFinite(rawInterval)) {
        stdout.write(`invalid --interval value "${String(intervalFlag)}"\n`);
        return EXIT_FAILED;
      }
      const interval = Math.min(60_000, Math.max(10, rawInterval));
      const store = jobStoreFor(ctx);
      const snapshot = getJobSnapshot(store, id, from);
      if (!snapshot) {
        stdout.write(`No durable background job matches "${id}".\n`);
        return EXIT_FAILED;
      }
      const follow = parsed.flags.follow === true;
      if (json && !follow) {
        stdout.write(
          `${JSON.stringify({ job: snapshot.manifest, checkpoint: snapshot.checkpoint, events: snapshot.events }, null, 2)}\n`,
        );
        return EXIT_OK;
      }
      if (json) {
        stdout.write(
          `${JSON.stringify({ type: "snapshot", checkpoint: snapshot.checkpoint, events: snapshot.events })}\n`,
        );
      } else {
        stdout.write(`${renderCheckpoint(snapshot.checkpoint, snapshot.manifest.name)}\n`);
        for (const event of snapshot.events) stdout.write(`${renderEvent(event)}\n`);
      }
      if (!follow) return EXIT_OK;
      let after = snapshot.events.length > 0 ? snapshot.events[snapshot.events.length - 1]!.seq : from;
      const sleep = ctx?.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
      for (;;) {
        const fresh = store.readEvents(id, after);
        for (const event of fresh) {
          stdout.write(json ? `${JSON.stringify(event)}\n` : `${renderEvent(event)}\n`);
          after = event.seq;
        }
        const current = store.loadManifest(id);
        if (!current) return EXIT_OK;
        if (fresh.length === 0 && isTerminalDurableState(current.state)) return EXIT_OK;
        await sleep(interval);
      }
    }
    case "attach": {
      const id = parsed.positionals[0];
      if (!id) {
        stdout.write("usage: dirgha agents attach <id> [--watcher=<id>] [--label=<text>] [--json]\n");
        return EXIT_FAILED;
      }
      const watcherFlag = parsed.flags.watcher;
      const labelFlag = parsed.flags.label;
      const result = attachWatcher(jobStoreFor(ctx), id, {
        ...(typeof watcherFlag === "string" && watcherFlag.length > 0 ? { watcherId: watcherFlag } : {}),
        ...(typeof labelFlag === "string" ? { label: labelFlag } : {}),
        ...(ctx?.now ? { now: ctx.now() } : {}),
      });
      if (!result.ok) {
        stdout.write(`No durable background job matches "${id}".\n`);
        return EXIT_FAILED;
      }
      if (json) {
        stdout.write(
          `${JSON.stringify(
            {
              job: result.manifest,
              watcherId: result.watcherId,
              attached: result.attached,
              checkpoint: result.checkpoint,
            },
            null,
            2,
          )}\n`,
        );
      } else {
        stdout.write(
          `${result.attached ? "Attached" : "Already attached"} watcher ${result.watcherId} to ${id} at checkpoint #${result.checkpoint.seq} (${result.checkpoint.state}).\n`,
        );
      }
      return EXIT_OK;
    }
    case "detach": {
      const id = parsed.positionals[0];
      const watcherFlag = parsed.flags.watcher;
      const watcherId =
        typeof watcherFlag === "string" && watcherFlag.length > 0 ? watcherFlag : parsed.positionals[1];
      if (!id || !watcherId) {
        stdout.write("usage: dirgha agents detach <id> <watcherId> [--json]\n");
        return EXIT_FAILED;
      }
      const result = detachWatcher(jobStoreFor(ctx), id, watcherId, ctx?.now ? { now: ctx.now() } : {});
      if (!result.ok) {
        stdout.write(`No durable background job matches "${id}".\n`);
        return EXIT_FAILED;
      }
      if (json) {
        stdout.write(
          `${JSON.stringify(
            { job: result.manifest, watcherId, removed: result.removed, checkpoint: result.checkpoint },
            null,
            2,
          )}\n`,
        );
      } else if (result.removed) {
        stdout.write(
          `Detached watcher ${watcherId} from ${id}; job stays ${result.checkpoint.state} at checkpoint #${result.checkpoint.seq}.\n`,
        );
      } else {
        stdout.write(`Watcher ${watcherId} was not attached to ${id}.\n`);
      }
      return EXIT_OK;
    }
    case "federation": {
      const store = jobStoreFor(ctx);
      const local = store.listManifests();
      const remote = await (ctx?.remoteJobs ?? createArnikoJobsClient()).listJobs();
      const view = buildFederationView(local, remote);
      if (json) {
        stdout.write(`${JSON.stringify(view, null, 2)}\n`);
        return EXIT_OK;
      }
      if (view.jobs.length === 0) stdout.write("No background jobs.\n");
      for (const job of view.jobs) {
        const checkpoint = "checkpointSeq" in job && job.checkpointSeq !== undefined ? `#${job.checkpointSeq}` : "#-";
        const watchers = "watchers" in job ? ` watchers=${job.watchers}` : "";
        stdout.write(
          `[${job.source}] ${job.id.padEnd(14)} ${job.state.padEnd(10)} ${checkpoint.padEnd(5)}${watchers} ${job.name} — ${job.lastLine || "-"}\n`,
        );
      }
      if (view.remote.ok) {
        stdout.write(`remote: ${view.remote.count} job(s)\n`);
      } else {
        stdout.write(`remote: ${view.remote.reason}${view.remote.detail ? ` (${view.remote.detail})` : ""}\n`);
      }
      return EXIT_OK;
    }
    default:
      stdout.write(`agents: unknown subcommand "${action}"\n`);
      printHelp();
      return EXIT_FAILED;
  }
}

export const agentsSubcommand: Subcommand = {
  name: "agents",
  description: "Custom agent definitions and background run dashboard",
  run: runAgents,
};
