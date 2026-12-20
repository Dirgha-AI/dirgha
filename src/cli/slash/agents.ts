/**
 * /agents and /agent — Markdown-defined custom agents.
 *
 *   /agents [list]                 List definitions (and background runs)
 *   /agents status                 Background run dashboard
 *   /agents spawn <name>[,<name>] <task>
 *                                  Queue one or more runs in the background
 *   /agents attach <id>            Show one run's state and output tail
 *   /agents stop <id>              Abort a queued or running run
 *   /agent <name> <task>           Run a definition in the foreground
 *
 * Definitions come from `.dirgha/agents/*.md` (project) and
 * `~/.dirgha/agents/*.md` (user). Tool access is deny-by-default and is
 * enforced by the delegator's scoped registry: a tool the definition does
 * not allow is never sent to the model.
 */

import type { SlashCommand } from "./types.js";
import type { SlashContext } from "../slash.js";
import { builtInTools, createToolRegistry } from "../../tools/index.js";
import { SubagentDelegator } from "../../subagents/delegator.js";
import {
  effectiveAgentTools,
  findAgentDefinition,
  loadAgentDefinitions,
  type CustomAgentDefinition,
} from "../../agents/definitions.js";
import {
  BackgroundAgentManager,
  FileDashboardStore,
} from "../../agents/background.js";
import { GitWorktreeIsolator } from "../../agents/worktree.js";
import { SubagentBackgroundRunner } from "../../agents/runtime.js";

const managers = new Map<string, BackgroundAgentManager>();

function knownToolNames(): string[] {
  return builtInTools.map((tool) => tool.name);
}

function createDelegator(ctx: SlashContext): SubagentDelegator | undefined {
  const provider = ctx.getProvider();
  if (!provider) return undefined;
  return new SubagentDelegator({
    registry: createToolRegistry(builtInTools),
    provider,
    defaultModel: ctx.model,
    cwd: process.cwd(),
    parentSessionId: ctx.sessionId,
  });
}

function managerFor(ctx: SlashContext): BackgroundAgentManager | undefined {
  const existing = managers.get(ctx.sessionId);
  if (existing) return existing;
  const delegator = createDelegator(ctx);
  if (!delegator) return undefined;
  const manager = new BackgroundAgentManager({
    runner: new SubagentBackgroundRunner({ delegator }),
    isolate: new GitWorktreeIsolator(),
    store: new FileDashboardStore(),
    maxConcurrent: 2,
  });
  managers.set(ctx.sessionId, manager);
  return manager;
}

/** Test hook: forget per-session managers. */
export function resetAgentManagers(): void {
  managers.clear();
}

async function definitions(cwd = process.cwd()) {
  return loadAgentDefinitions({ cwd, knownTools: knownToolNames() });
}

function describe(agent: CustomAgentDefinition): string {
  const tools = effectiveAgentTools(agent, knownToolNames());
  const policy = tools.length === 0 ? "no tools" : tools.join(",");
  return `${agent.name}  ${agent.description}  [${agent.source}; ${policy}]`;
}

function renderList(agents: CustomAgentDefinition[], errors: { path: string; message: string }[]): string {
  const lines = [`Custom agents (${agents.length})`];
  if (agents.length === 0) {
    lines.push("  (none) — add .dirgha/agents/<name>.md");
  } else {
    for (const agent of agents) lines.push(`  ${describe(agent)}`);
  }
  if (errors.length > 0) {
    lines.push("", `Agent file errors (${errors.length})`);
    for (const error of errors) lines.push(`  ${error.path}: ${error.message}`);
  }
  return lines.join("\n");
}

function renderStatus(ctx: SlashContext): string {
  const manager = managers.get(ctx.sessionId);
  return manager ? manager.renderDashboard() : "No background agents.";
}

function renderAttach(ctx: SlashContext, id: string): string {
  const manager = managers.get(ctx.sessionId);
  const record = manager?.get(id);
  if (!record) return `No agent run matches "${id}".`;
  const lines = [
    `Agent run ${record.id} (${record.name})`,
    `  state   : ${record.state}`,
    `  tools   : ${record.tools.length === 0 ? "(none)" : record.tools.join(", ")}`,
    `  tokens  : in=${record.usage.inputTokens} out=${record.usage.outputTokens}`,
    `  session : ${record.sessionId ?? "(not reported)"}`,
    ...(record.worktree ? [`  worktree: ${record.worktree}`] : []),
    ...(record.error ? [`  error   : ${record.error}`] : []),
    `  last    : ${record.lastLine}`,
  ];
  if (record.outputTail) {
    lines.push("", "Output tail:", record.outputTail);
  }
  return lines.join("\n");
}

async function spawn(ctx: SlashContext, args: string[]): Promise<string> {
  const [namesRaw, ...taskWords] = args;
  if (!namesRaw) {
    return "Usage: /agents spawn <name>[,<name>] <task>";
  }
  const manager = managerFor(ctx);
  if (!manager) return "spawn: no provider available — start a session first.";
  const loaded = await definitions();
  const names = namesRaw.split(",").map((name) => name.trim()).filter(Boolean);
  const task = taskWords.join(" ").trim();
  if (task.length === 0) {
    return "Usage: /agents spawn <name>[,<name>] <task> (the task is the request, not the role prompt)";
  }
  const spawned: string[] = [];
  const missing: string[] = [];
  const failed: string[] = [];
  for (const name of names) {
    const definition = findAgentDefinition(loaded.agents, name);
    if (!definition) {
      missing.push(name);
      continue;
    }
    try {
      const record = manager.spawn({
        definition,
        task,
        cwd: process.cwd(),
        knownTools: knownToolNames(),
      });
      spawned.push(`${record.id} (${record.name})`);
    } catch (error) {
      failed.push(`${definition.name}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  const lines: string[] = [];
  if (spawned.length > 0) {
    lines.push(`Spawned ${spawned.join(", ")}.`);
    lines.push("Follow with /agents status, inspect with /agents attach <id>, stop with /agents stop <id>.");
  }
  if (failed.length > 0) {
    lines.push(`Failed to spawn: ${failed.join("; ")}`);
  }
  if (missing.length > 0) {
    const available = loaded.agents.map((agent) => agent.name).join(", ") || "(none)";
    lines.push(`Unknown agent${missing.length > 1 ? "s" : ""}: ${missing.join(", ")}. Available: ${available}.`);
  }
  return lines.join("\n");
}

function stop(ctx: SlashContext, id: string | undefined): string {
  if (!id) return "Usage: /agents stop <id>";
  const manager = managers.get(ctx.sessionId);
  if (!manager) return "No background agents in this session.";
  return manager.stop(id)
    ? `Stop requested for ${id}.`
    : `No queued or running agent matches "${id}".`;
}

async function runAgents(args: string[], ctx: SlashContext): Promise<string> {
  const [sub, ...rest] = args;
  switch (sub) {
    case undefined:
    case "list": {
      const loaded = await definitions();
      const list = renderList(loaded.agents, loaded.errors);
      if (sub === "list") return list;
      return `${list}\n\nBackground agents\n${renderStatus(ctx)}`;
    }
    case "status":
      return renderStatus(ctx);
    case "spawn":
      return spawn(ctx, rest);
    case "attach":
      return renderAttach(ctx, rest[0] ?? "");
    case "stop":
      return stop(ctx, rest[0]);
    case "help":
      return [
        "Usage:",
        "  /agents [list]                    List custom agent definitions",
        "  /agents status                    Background run dashboard",
        "  /agents spawn <name>[,<name>] <task>  Queue background runs",
        "  /agents attach <id>               Inspect one run",
        "  /agents stop <id>                 Abort a run",
        "  /agent <name> <task>              Run one definition in the foreground",
      ].join("\n");
    default:
      return `Unknown /agents subcommand "${sub}". Try /agents help.`;
  }
}

async function runAgent(args: string[], ctx: SlashContext): Promise<string> {
  const [name, ...taskWords] = args;
  if (!name) return "Usage: /agent <name> <task>";
  const loaded = await definitions();
  const definition = findAgentDefinition(loaded.agents, name);
  if (!definition) {
    const available = loaded.agents.map((agent) => agent.name).join(", ") || "(none)";
    return `Unknown agent "${name}". Available: ${available}.`;
  }
  const delegator = createDelegator(ctx);
  if (!delegator) return "agent: no provider available — start a session first.";
  const tools = effectiveAgentTools(definition, knownToolNames());
  const task = taskWords.join(" ").trim();
  const prompt = task.length > 0 ? `${definition.prompt}\n\nTask:\n${task}` : definition.prompt;
  const start = Date.now();
  const result = await delegator.delegate({
    prompt,
    toolAllowlist: tools,
    maxTurns: 12,
    ...(definition.model !== undefined ? { model: definition.model } : {}),
  });
  const elapsed = ((Date.now() - start) / 1000).toFixed(1);
  const summary =
    `[agent ${definition.name} done in ${elapsed}s, ${result.stopReason}, ` +
    `in=${result.usage.inputTokens} out=${result.usage.outputTokens}]`;
  return result.output ? `${result.output}\n\n${summary}` : summary;
}

export const agentsCommand: SlashCommand = {
  name: "agents",
  description: "List custom agents and manage background runs",
  async execute(args, ctx) {
    return runAgents(args, ctx);
  },
};

export const agentCommand: SlashCommand = {
  name: "agent",
  description: "Run a custom agent definition: /agent <name> <task>",
  async execute(args, ctx) {
    return runAgent(args, ctx);
  },
};
