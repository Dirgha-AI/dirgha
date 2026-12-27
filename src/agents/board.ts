/**
 * Unified agent board: background runs, custom agent definitions and custom
 * slash commands in one snapshot, rendered as plain text or JSON.
 *
 * The board is read-only: it loads the dashboard store
 * (`~/.dirgha/agents/runs.json` by default), `.dirgha/agents` and
 * `.dirgha/commands` (project + user) and never writes or stops anything.
 * `dirgha agents stop <id>` remains the way to request a stop.
 */

import { homedir } from "node:os";
import { join } from "node:path";
import {
  FileDashboardStore,
  renderAgentDashboard,
  type BackgroundAgentRecord,
  type DashboardStore,
} from "./background.js";
import {
  effectiveAgentTools,
  loadAgentDefinitions,
  type CustomAgentDefinition,
} from "./definitions.js";
import { loadCustomCommands, type CustomCommandDefinition } from "./commands.js";
import { builtInTools } from "../tools/index.js";

export interface AgentBoardCounts {
  running: number;
  queued: number;
  done: number;
  failed: number;
  canceled: number;
  agents: number;
  commands: number;
}

export interface AgentBoardAgent {
  name: string;
  description: string;
  source: string;
  tools: string[];
  model?: string;
  path: string;
}

export interface AgentBoardCommand {
  name: string;
  description: string;
  arguments: string[];
  source: string;
  path: string;
}

export interface AgentBoardError {
  path: string;
  message: string;
}

export interface AgentBoard {
  /** Run counts cover every persisted run; activeOnly only filters `runs`. */
  counts: AgentBoardCounts;
  runs: BackgroundAgentRecord[];
  agents: AgentBoardAgent[];
  commands: AgentBoardCommand[];
  errors: AgentBoardError[];
}

export interface BuildAgentBoardOptions {
  cwd: string;
  /** Dashboard store; defaults to the file store at ~/.dirgha/agents/runs.json. */
  store?: DashboardStore;
  /** Home directory for user-level agents/commands (default: os.homedir()). */
  userHome?: string;
  /** Known tool names used to resolve each agent's effective tool list. */
  knownTools?: Iterable<string>;
  /** Only queued/running/stop-requested runs. */
  activeOnly?: boolean;
  now?: number;
}

function isActiveRun(record: BackgroundAgentRecord): boolean {
  return record.state === "queued" || record.state === "running" || record.state === "stop-requested";
}

function countRuns(records: readonly BackgroundAgentRecord[]): Pick<
  AgentBoardCounts,
  "running" | "queued" | "done" | "failed" | "canceled"
> {
  const counts = { running: 0, queued: 0, done: 0, failed: 0, canceled: 0 };
  for (const record of records) {
    if (record.state === "running" || record.state === "stop-requested") counts.running += 1;
    else if (record.state === "queued") counts.queued += 1;
    else if (record.state === "completed") counts.done += 1;
    else if (record.state === "failed") counts.failed += 1;
    else if (record.state === "canceled") counts.canceled += 1;
  }
  return counts;
}

function toBoardAgent(definition: CustomAgentDefinition, knownTools: Iterable<string>): AgentBoardAgent {
  return {
    name: definition.name,
    description: definition.description,
    source: definition.source,
    tools: effectiveAgentTools(definition, knownTools),
    ...(definition.model ? { model: definition.model } : {}),
    path: definition.path,
  };
}

function toBoardCommand(definition: CustomCommandDefinition): AgentBoardCommand {
  return {
    name: definition.name,
    description: definition.description,
    arguments: [...definition.arguments],
    source: definition.source,
    path: definition.path,
  };
}

/** Build one read-only snapshot of runs, agents and commands. */
export async function buildAgentBoard(options: BuildAgentBoardOptions): Promise<AgentBoard> {
  const store = options.store ?? new FileDashboardStore();
  const allRuns = store.load();
  const runs = options.activeOnly === true ? allRuns.filter(isActiveRun) : allRuns;
  const providedTools = options.knownTools ? [...options.knownTools] : [];
  const knownTools =
    providedTools.length > 0 ? providedTools : builtInTools.map((tool) => tool.name);
  const [agentResult, commandResult] = await Promise.all([
    loadAgentDefinitions({
      cwd: options.cwd,
      ...(options.userHome !== undefined ? { userHome: options.userHome } : {}),
      knownTools,
    }),
    loadCustomCommands({
      cwd: options.cwd,
      ...(options.userHome !== undefined ? { userHome: options.userHome } : {}),
    }),
  ]);
  const agents = agentResult.agents
    .map((definition) => toBoardAgent(definition, knownTools))
    .sort((a, b) => a.name.localeCompare(b.name));
  const commands = commandResult.commands
    .map(toBoardCommand)
    .sort((a, b) => a.name.localeCompare(b.name));
  const errors = [...agentResult.errors, ...commandResult.errors].sort((a, b) =>
    a.path.localeCompare(b.path),
  );
  const runCounts = countRuns(allRuns);
  return {
    counts: {
      ...runCounts,
      agents: agents.length,
      commands: commands.length,
    },
    runs,
    agents,
    commands,
    errors,
  };
}

function oneLine(text: string, width: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  if (flat.length <= width) return flat;
  return `${flat.slice(0, Math.max(0, width - 1))}…`;
}

/** Plain-text board shared by `dirgha agents view`. */
export function renderAgentBoard(
  board: AgentBoard,
  opts: { now?: number; width?: number } = {},
): string {
  const now = opts.now ?? Date.now();
  const width = Math.max(60, opts.width ?? 100);
  const c = board.counts;
  const summary = [
    `${c.running} running`,
    `${c.queued} queued`,
    `${c.done} done`,
    ...(c.failed > 0 ? [`${c.failed} failed`] : []),
    ...(c.canceled > 0 ? [`${c.canceled} canceled`] : []),
  ].join(", ");
  const lines: string[] = [
    `Agent board — ${summary} · ${c.agents} custom agent(s) · ${c.commands} command(s)`,
    "",
  ];

  lines.push(`Background runs (${board.runs.length})`);
  if (board.runs.length === 0) {
    lines.push("  none");
  } else {
    const dashboard = renderAgentDashboard(board.runs, { now, width });
    for (const line of dashboard.split("\n")) lines.push(`  ${line}`);
    for (const record of board.runs) {
      if (record.task) {
        lines.push(`  ${record.id.slice(0, 14)}  task: ${oneLine(record.task, width - 24)}`);
      }
    }
  }

  lines.push("", `Custom agents (${board.agents.length})`);
  if (board.agents.length === 0) {
    lines.push("  none — add .dirgha/agents/<name>.md");
  } else {
    for (const agent of board.agents) {
      const tools = agent.tools.length === 0 ? "no tools" : agent.tools.join(",");
      const model = agent.model ? ` model=${agent.model}` : "";
      lines.push(
        `  ${agent.name}  [${agent.source}; ${tools}${model}]  ${oneLine(agent.description, width - 40)}`,
      );
    }
  }

  lines.push("", `Custom commands (${board.commands.length})`);
  if (board.commands.length === 0) {
    lines.push("  none — add .dirgha/commands/<name>.md");
  } else {
    for (const command of board.commands) {
      const args = command.arguments.length > 0 ? ` <${command.arguments.join("> <")}>` : "";
      lines.push(
        `  /${command.name}${args}  [${command.source}]  ${oneLine(command.description, width - 40)}`,
      );
    }
  }

  if (board.errors.length > 0) {
    lines.push("", `Definition errors (${board.errors.length})`);
    for (const error of board.errors) lines.push(`  ${error.path}: ${error.message}`);
  }
  return lines.join("\n");
}

/** JSON snapshot: counts, runs, agents, commands and definition errors. */
export function agentBoardJson(board: AgentBoard): Record<string, unknown> {
  return {
    counts: board.counts,
    runs: board.runs,
    agents: board.agents,
    commands: board.commands,
    errors: board.errors,
  };
}

/** Default dashboard store path, exported for tests and docs. */
export function defaultAgentBoardStorePath(home: string = homedir()): string {
  return join(home, ".dirgha", "agents", "runs.json");
}
