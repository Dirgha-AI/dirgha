/**
 * Lazy manifest of the built-in slash commands.
 *
 * The slash registry only needs each command's name, description and
 * aliases at startup; the handler module is imported the first time the
 * command actually runs. Keeping the metadata here means `/help` can list
 * every command without pulling in the whole command graph (agents and
 * spawn alone reach ~160 modules each).
 *
 * Metadata is duplicated from the command modules by design; the
 * registry test suite fails if an entry drifts from its implementation.
 */

import type { SlashCommand } from "./types.js";

export interface BuiltinSlashCommandEntry {
  name: string;
  description: string;
  aliases?: string[];
  /** Import the module that implements this command. */
  load(): Promise<SlashCommand>;
}

export const builtinSlashCommandManifest: BuiltinSlashCommandEntry[] = [
  {
    name: "init",
    description: "Initialise DIRGHA.md in the current directory",
    load: () => import("./init.js").then((m) => m.initCommand),
  },
  {
    name: "keys",
    description: "Manage BYOK API keys at ~/.dirgha/keys.json",
    load: () => import("./keys.js").then((m) => m.keysCommand),
  },
  {
    name: "models",
    aliases: ["mod"],
    description: "List models and optionally switch the current one",
    load: () => import("./models.js").then((m) => m.modelsCommand),
  },
  {
    name: "help",
    aliases: ["?"],
    description: "Show every slash command",
    load: () => import("./help.js").then((m) => m.helpCommand),
  },
  {
    name: "clear",
    description: "Clear the transcript (on-disk session is preserved)",
    load: () => import("./clear.js").then((m) => m.clearCommand),
  },
  {
    name: "new",
    description: "Start a new session (the current one stays on disk)",
    load: () => import("./new.js").then((m) => m.newCommand),
  },
  {
    name: "agent",
    description: "Run a custom agent definition: /agent <name> <task>",
    load: () => import("./agents.js").then((m) => m.agentCommand),
  },
  {
    name: "agents",
    description: "List custom agents and manage background runs",
    load: () => import("./agents.js").then((m) => m.agentsCommand),
  },
  {
    name: "commands",
    description: "List user-defined slash commands",
    load: () => import("./commands.js").then((m) => m.commandsCommand),
  },
  {
    name: "login",
    description: "Sign in via device-code flow",
    load: () => import("./login.js").then((m) => m.loginCommand),
  },
  {
    name: "setup",
    description: "Show provider key status and point at the full wizard",
    load: () => import("./setup.js").then((m) => m.setupCommand),
  },
  {
    name: "status",
    description: "Runtime status: model, provider, context %, session, uptime",
    load: () => import("./status.js").then((m) => m.statusCommand),
  },
  {
    name: "memory",
    description: "Inspect or edit long-term memory in ~/.dirgha/memory",
    load: () => import("./memory.js").then((m) => m.memoryCommand),
  },
  {
    name: "learn",
    description: "Distill a reusable skill from this session or a fixture",
    load: () => import("./learn.js").then((m) => m.learnCommand),
  },
  {
    name: "curator",
    description: "Prune/merge memory entries with a dry-run preview",
    load: () => import("./curator.js").then((m) => m.curatorCommand),
  },
  {
    name: "compact",
    description: "Summarise older turns to free up context budget",
    load: () => import("./compact.js").then((m) => m.compactCommand),
  },
  {
    name: "cost",
    description: "Show per-turn token usage and estimated cost",
    load: () => import("./cost.js").then((m) => m.costCommand),
  },
  {
    name: "diff",
    aliases: ["diffs"],
    description: "Review diffs (working|branch|last-turn; unified|split; read-only)",
    load: () => import("./diff.js").then((m) => m.diffCommand),
  },
  {
    name: "usage",
    description: "Aggregate token usage and cost across saved sessions",
    load: () => import("./usage.js").then((m) => m.usageCommand),
  },
  {
    name: "mode",
    description: "Show or switch execution mode (plan|act|yolo|verify|ask)",
    load: () => import("./mode.js").then((m) => m.modeCommand),
  },
  {
    name: "exit",
    aliases: ["quit"],
    description: "Exit the REPL",
    load: () => import("./exit.js").then((m) => m.exitCommand),
  },
  {
    name: "history",
    description: "Show prompts from the current session",
    load: () => import("./history.js").then((m) => m.historyCommand),
  },
  {
    name: "hunks",
    aliases: ["hunk"],
    description: "Review/apply diff hunks (list, --accept 1,3, --reject 2, --keys ...)",
    load: () => import("./hunks.js").then((m) => m.hunksCommand),
  },
  {
    name: "resume",
    description: "Resume a prior session by id (or list them)",
    load: () => import("./resume.js").then((m) => m.resumeCommand),
  },
  {
    name: "rewind",
    aliases: ["checkpoints"],
    description: "Restore workspace + transcript to a turn checkpoint (or list them)",
    load: () => import("./rewind.js").then((m) => m.rewindCommand),
  },
  {
    name: "undo",
    description: "Undo the latest turn and return its prompt to the composer",
    load: () => import("./rewind.js").then((m) => m.undoCommand),
  },
  {
    name: "redo",
    description: "Redo the turn that /undo reverted",
    load: () => import("./rewind.js").then((m) => m.redoCommand),
  },
  {
    name: "btw",
    aliases: ["side"],
    description: "Ask a side question — answered in a notice, not added to the conversation",
    load: () => import("./rewind.js").then((m) => m.btwCommand),
  },
  {
    name: "editor",
    description: "Compose the prompt in $VISUAL / $EDITOR",
    load: () => import("./rewind.js").then((m) => m.editorCommand),
  },
  {
    name: "fork",
    description: "Fork the current session into a child (parent stays intact)",
    load: () => import("./fork.js").then((m) => m.forkCommand),
  },
  {
    name: "clone",
    description: "Clone the current session into a new session",
    load: () => import("./fork.js").then((m) => m.cloneCommand),
  },
  {
    name: "rename",
    description: "Name the current session (shown in /resume picker)",
    load: () => import("./rename.js").then((m) => m.renameCommand),
  },
  {
    name: "review",
    description: "Run a reviewer-role pass over the current transcript",
    load: () => import("./review.js").then((m) => m.reviewCommand),
  },
  {
    name: "sandbox",
    description: "View or change tool sandbox mode (off | auto | strict). Affects shell/git; fs-* tools unsandboxed today. Enabled modes fail closed.",
    load: () => import("./sandbox.js").then((m) => m.sandboxCommand),
  },
  {
    name: "session",
    description: "Session management: list / load / rename / branch",
    load: () => import("./session.js").then((m) => m.sessionCommand),
  },
  {
    name: "theme",
    description: "Pick TUI theme (named palettes incl. high-contrast/colorblind-safe/monochrome)",
    load: () => import("./theme.js").then((m) => m.themeCommand),
  },
  {
    name: "fleet",
    description: "Parallel agents in git worktrees (`/fleet list`, `/fleet help` here; `dirgha fleet launch` in a shell)",
    load: () => import("./fleet.js").then((m) => m.fleetCommand),
  },
  {
    name: "spawn",
    description: "Dispatch an in-process sub-agent: /spawn <prompt>",
    load: () => import("./spawn.js").then((m) => m.spawnCommand),
  },
  {
    name: "account",
    description: "Show billing tier, balance, and limits",
    load: () => import("./account.js").then((m) => m.accountCommand),
  },
  {
    name: "paste",
    description: "Paste from system clipboard (image or text) into the next turn",
    load: () => import("./paste.js").then((m) => m.pasteCommand),
  },
  {
    name: "provider",
    aliases: ["providers"],
    description: "List, add, or check LLM providers",
    load: () => import("./provider.js").then((m) => m.providerCommand),
  },
  {
    name: "update",
    aliases: ["up"],
    description: "Check for a newer @dirgha/code on npm",
    load: () => import("./update.js").then((m) => m.updateCommand),
  },
  {
    name: "upgrade",
    description: "Show current plan and upgrade URL",
    load: () => import("./upgrade.js").then((m) => m.upgradeCommand),
  },
  {
    name: "config",
    description: "Show or edit DIRGHA.md in the current directory",
    load: () => import("./config.js").then((m) => m.configCommand),
  },
  {
    name: "connect",
    description: "Quick provider connect/switch (cloud or local)",
    load: () => import("./connect.js").then((m) => m.connectCommand),
  },
  {
    name: "export",
    description: "Export session as markdown, JSON, or HTML",
    load: () => import("./export.js").then((m) => m.exportCommand),
  },
  {
    name: "share",
    description: "Write a verifiable share bundle for the current session",
    load: () => import("./share.js").then((m) => m.shareCommand),
  },
  {
    name: "fs",
    description: "Filesystem mount management: /fs mount | /fs unmount | /fs list",
    load: () => import("./fs.js").then((m) => m.fsCommand),
  },
  {
    name: "mcp",
    aliases: ["mcps"],
    description: "Manage MCP connections: /mcp connect | /mcp list | /mcp disconnect | /mcp saved",
    load: () => import("./mcp.js").then((m) => m.mcpCommand),
  },
  {
    name: "loop",
    description: "Repeat a prompt on an interval or cron schedule",
    load: () => import("./loop.js").then((m) => m.loopCommand),
  },
  {
    name: "voice",
    description: "🎤 Record voice, transcribe, and submit as prompt",
    load: () => import("./voice.js").then((m) => m.voiceSlashCommand),
  },
  {
    name: "computer",
    description: "Drive Savvy computer-use tasks: /computer status | start | pause | stop | inject | respond | events | screenshot",
    load: () => import("./computer.js").then((m) => m.computerSlashCommand),
  },
  {
    name: "plan",
    description: "Show or toggle read-only plan mode: /plan [on|off|status]",
    load: () => import("./plan.js").then((m) => m.planCommand),
  },
  {
    name: "spec",
    description:
      "Write a specification for a task before implementing: /spec <task>",
    load: () => import("./spec.js").then((m) => m.specCommand),
  },
  {
    name: "background",
    description: "List, attach to or cancel background agent runs: /background [list|attach <id>|cancel <id>]",
    load: () => import("./background.js").then((m) => m.backgroundCommand),
  },
];
