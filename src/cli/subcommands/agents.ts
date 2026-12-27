/**
 * `dirgha agents` — inspect custom agent definitions and background runs.
 *
 *   dirgha agents view [--active] [--json]  Unified board: runs, agents, commands
 *   dirgha agents status [--json]    Background run dashboard
 *   dirgha agents list [--json]      Markdown-defined agents (project + user)
 *   dirgha agents commands [--json]  Markdown/TOML-defined slash commands
 *   dirgha agents stop <id>          Request a run to stop
 *   dirgha agents validate [--json]  Validate every definition file
 *
 * Runs are mirrored to `~/.dirgha/agents/runs.json` by the owning session,
 * so `status` shows the last persisted snapshot from any process. `stop`
 * writes a stop request that the owning session reconciles; a run that has
 * already finished is reported as such.
 */

import { stdout } from "node:process";
import type { Subcommand, SubcommandCtx } from "./index.js";
import { parseFlags } from "../flags.js";
import { builtInTools } from "../../tools/index.js";
import {
  effectiveAgentTools,
  loadAgentDefinitions,
} from "../../agents/definitions.js";
import { loadCustomCommands } from "../../agents/commands.js";
import {
  FileDashboardStore,
  renderAgentDashboard,
} from "../../agents/background.js";
import {
  agentBoardJson,
  buildAgentBoard,
  renderAgentBoard,
} from "../../agents/board.js";

const EXIT_OK = 0;
const EXIT_FAILED = 1;

function printHelp(): void {
  stdout.write(
    `dirgha agents — custom agent definitions and background runs

Usage:
  dirgha agents view [--active] [--json]  Unified board: runs, agents, commands
  dirgha agents status [--json]     Background run dashboard
  dirgha agents list [--json]       Custom agents from .dirgha/agents
  dirgha agents commands [--json]   Custom commands from .dirgha/commands
  dirgha agents stop <id>           Request a background run to stop
  dirgha agents validate [--json]   Validate all definition files

Agent files are Markdown with frontmatter:
  .dirgha/agents/<name>.md   project agents
  ~/.dirgha/agents/<name>.md  user agents
`,
  );
}

function knownToolNames(): string[] {
  return builtInTools.map((tool) => tool.name);
}

export async function runAgents(argv: string[], ctx?: SubcommandCtx): Promise<number> {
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
