/** /commands — list user-defined slash commands from `.dirgha/commands/`. */

import type { SlashCommand } from "./types.js";
import { loadCustomCommands } from "../../agents/commands.js";

export const commandsCommand: SlashCommand = {
  name: "commands",
  description: "List user-defined slash commands",
  async execute() {
    const { commands, errors } = await loadCustomCommands();
    const lines = [`Custom commands (${commands.length})`];
    if (commands.length === 0) {
      lines.push("  (none) — add .dirgha/commands/<name>.md");
    } else {
      for (const command of commands) {
        const args =
          command.arguments.length > 0 ? ` <${command.arguments.join("> <")}>` : "";
        lines.push(`  /${command.name}${args}  ${command.description}  [${command.source}]`);
      }
      lines.push("", "Arguments: $ARGUMENTS for all, $1..$9 positional, $name for declared names.");
    }
    if (errors.length > 0) {
      lines.push("", `Command file errors (${errors.length})`);
      for (const error of errors) lines.push(`  ${error.path}: ${error.message}`);
    }
    return lines.join("\n");
  },
};
