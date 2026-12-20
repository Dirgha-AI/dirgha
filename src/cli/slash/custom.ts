/**
 * Registration of user-defined slash commands from `.dirgha/commands/`.
 *
 * Custom commands load after the built-in set and may not shadow it: a
 * name collision is reported instead of silently replacing a built-in.
 * Each command expands its template with the invocation arguments and
 * hands the prompt to the context's `submitPrompt` sink when one exists
 * (the readline REPL and the Ink TUI both provide one).
 */

import type { SlashRegistry } from "../slash.js";
import {
  loadCustomCommands,
  renderCommandPrompt,
  type CustomCommandDefinition,
} from "../../agents/commands.js";
import type { AgentDefinitionIssue } from "../../agents/definitions.js";
import { addHelpSource } from "./help.js";
import type { SlashCommand } from "./types.js";

export interface RegisterCustomCommandsOptions {
  cwd?: string;
  userHome?: string;
}

export interface RegisterCustomCommandsResult {
  registered: CustomCommandDefinition[];
  conflicts: string[];
  errors: AgentDefinitionIssue[];
}

export async function registerCustomSlashCommands(
  registry: SlashRegistry,
  opts: RegisterCustomCommandsOptions = {},
): Promise<RegisterCustomCommandsResult> {
  const loaded = await loadCustomCommands(opts);
  const registered: CustomCommandDefinition[] = [];
  const conflicts: string[] = [];

  for (const command of loaded.commands) {
    if (registry.has(command.name)) {
      conflicts.push(command.name);
      continue;
    }
    registry.register(command.name, async (args, ctx) => {
      const prompt = renderCommandPrompt(command, args);
      if (ctx.submitPrompt) {
        ctx.submitPrompt(prompt);
        return `/${command.name}: queued as the next turn.`;
      }
      return `${prompt}\n\n(custom command expanded; this context has no prompt sink)`;
    });
    registered.push(command);
  }

  addHelpSource(
    registered.map(
      (command): SlashCommand => ({
        name: command.name,
        description: command.description,
        execute: async () => undefined,
      }),
    ),
  );

  return { registered, conflicts, errors: loaded.errors };
}
