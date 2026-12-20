/**
 * Barrel for the built-in slash command set.
 *
 * Commands are described by a lightweight manifest (`manifest.ts`) and
 * their handler modules are imported on first use. Importing this barrel
 * therefore does not load the whole command graph — `/help` and startup
 * only need names, descriptions and aliases.
 *
 * The consuming integration (typically in `../slash.ts` or
 * `../interactive.ts`) should call `registerHelpSource(builtinSlashCommands)`
 * once, then bulk-register each command against a `SlashRegistry` via its
 * `execute` handler.
 */

import type { SlashCommand } from "./types.js";
import {
  builtinSlashCommandManifest,
  type BuiltinSlashCommandEntry,
} from "./manifest.js";
import { registerHelpSource } from "./help.js";

/**
 * Wrap a manifest entry as a `SlashCommand` whose handler module is only
 * imported when the command is first dispatched.
 */
function lazyCommand(entry: BuiltinSlashCommandEntry): SlashCommand {
  let resolved: SlashCommand | undefined;
  return {
    name: entry.name,
    description: entry.description,
    ...(entry.aliases !== undefined ? { aliases: entry.aliases } : {}),
    async execute(args, ctx) {
      resolved ??= await entry.load();
      return resolved.execute(args, ctx);
    },
  };
}

export const builtinSlashCommands: SlashCommand[] =
  builtinSlashCommandManifest.map(lazyCommand);

// Wire /help so it can introspect the full list without a circular import.
registerHelpSource(builtinSlashCommands);

export type { SlashCommand } from "./types.js";
export {
  builtinSlashCommandManifest,
  type BuiltinSlashCommandEntry,
} from "./manifest.js";
