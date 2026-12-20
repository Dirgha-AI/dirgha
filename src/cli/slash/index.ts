/**
 * Barrel for the built-in slash command set. The consuming integration
 * (typically in `../slash.ts` or `../interactive.ts`) should call
 * `registerHelpSource(builtinSlashCommands)` once, then bulk-register
 * each command against a `SlashRegistry` via its `execute` handler.
 */

import type { SlashCommand } from "./types.js";

import { accountCommand } from "./account.js";
import { agentCommand, agentsCommand } from "./agents.js";
import { clearCommand } from "./clear.js";
import { commandsCommand } from "./commands.js";
import { compactCommand } from "./compact.js";
import { computerSlashCommand } from "./computer.js";
import { configCommand } from "./config.js";
import { connectCommand } from "./connect.js";
import { costCommand } from "./cost.js";
import { diffCommand } from "./diff.js";
import { exitCommand } from "./exit.js";
import { exportCommand } from "./export.js";
import { fleetCommand } from "./fleet.js";
import { spawnCommand } from "./spawn.js";
import { fsCommand } from "./fs.js";
import { helpCommand, registerHelpSource } from "./help.js";
import { historyCommand } from "./history.js";
import { hunksCommand } from "./hunks.js";
import { initCommand } from "./init.js";
import { keysCommand } from "./keys.js";
import { loginCommand } from "./login.js";
import { loopCommand } from "./loop.js";
import { mcpCommand } from "./mcp.js";
import { voiceSlashCommand } from "./voice.js";
import { memoryCommand } from "./memory.js";
import { learnCommand } from "./learn.js";
import { curatorCommand } from "./curator.js";
import { modeCommand } from "./mode.js";
import { modelsCommand } from "./models.js";
import { pasteCommand } from "./paste.js";
import { providerCommand } from "./provider.js";
import { resumeCommand } from "./resume.js";
import { rewindCommand } from "./rewind.js";
import { forkCommand, cloneCommand } from "./fork.js";
import { renameCommand } from "./rename.js";
import { reviewCommand } from "./review.js";
import { sandboxCommand } from "./sandbox.js";
import { sessionCommand } from "./session.js";
import { setupCommand } from "./setup.js";
import { statusCommand } from "./status.js";
import { themeCommand } from "./theme.js";
import { usageCommand } from "./usage.js";
import { updateCommand } from "./update.js";
import { upgradeCommand } from "./upgrade.js";

export const builtinSlashCommands: SlashCommand[] = [
  initCommand,
  keysCommand,
  modelsCommand,
  helpCommand,
  clearCommand,
  agentCommand,
  agentsCommand,
  commandsCommand,
  loginCommand,
  setupCommand,
  statusCommand,
  memoryCommand,
  learnCommand,
  curatorCommand,
  compactCommand,
  costCommand,
  diffCommand,
  usageCommand,
  modeCommand,
  exitCommand,
  historyCommand,
  hunksCommand,
  resumeCommand,
  rewindCommand,
  forkCommand,
  cloneCommand,
  renameCommand,
  reviewCommand,
  sandboxCommand,
  sessionCommand,
  themeCommand,
  fleetCommand,
  spawnCommand,
  accountCommand,
  pasteCommand,
  providerCommand,
  updateCommand,
  upgradeCommand,
  configCommand,
  connectCommand,
  exportCommand,
  fsCommand,
  mcpCommand,
  loopCommand,
  voiceSlashCommand,
  computerSlashCommand,
];

// Wire /help so it can introspect the full list without a circular import.
registerHelpSource(builtinSlashCommands);

export type { SlashCommand } from "./types.js";
export {
  accountCommand,
  agentCommand,
  agentsCommand,
  clearCommand,
  commandsCommand,
  compactCommand,
  computerSlashCommand,
  configCommand,
  connectCommand,
  costCommand,
  diffCommand,
  exitCommand,
  exportCommand,
  fleetCommand,
  fsCommand,
  helpCommand,
  historyCommand,
  hunksCommand,
  initCommand,
  keysCommand,
  loginCommand,
  loopCommand,
  mcpCommand,
  memoryCommand,
  learnCommand,
  curatorCommand,
  modeCommand,
  modelsCommand,
  providerCommand,
  resumeCommand,
  rewindCommand,
  forkCommand,
  cloneCommand,
  renameCommand,
  reviewCommand,
  sandboxCommand,
  sessionCommand,
  setupCommand,
  spawnCommand,
  statusCommand,
  themeCommand,
  updateCommand,
  upgradeCommand,
  usageCommand,
};
