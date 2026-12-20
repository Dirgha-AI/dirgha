/**
 * The REPL's core help block, as data rather than a string literal.
 *
 * `/help` renders this alongside the built-in command list, and the slash
 * registry evidence test cross-checks it against the registry so the help
 * can never document a command that does not exist (or omit one that does).
 */

export interface CoreHelpEntry {
  /** Every command name this line documents. */
  names: readonly string[];
  description: string;
}

export const CORE_REPL_HELP: readonly CoreHelpEntry[] = [
  { names: ["help"], description: "Show this message" },
  { names: ["model"], description: "Show or switch model" },
  { names: ["mode"], description: "Change execution mode (plan/act/yolo/verify/ask)" },
  { names: ["theme"], description: "Change TUI theme" },
  { names: ["compact"], description: "Manually compact history" },
  { names: ["clear"], description: "Clear transcript (keeps session on disk)" },
  { names: ["curator"], description: "Prune/merge memory entries (dry-run preview)" },
  { names: ["session"], description: "List, load or branch sessions" },
  { names: ["resume"], description: "Resume picker / load a saved session" },
  { names: ["fork"], description: "Fork current session (parent stays intact)" },
  { names: ["clone"], description: "Clone current session" },
  { names: ["rewind"], description: "Restore workspace + transcript to a turn checkpoint" },
  { names: ["rename"], description: "Name the current session" },
  { names: ["skills"], description: "List skills available for this turn" },
  { names: ["learn"], description: "Distill a reusable skill from this session" },
  { names: ["cost"], description: "Show cumulative usage" },
  { names: ["diff"], description: "Review diffs (working|branch|last-turn; read-only)" },
  { names: ["login"], description: "Sign in via device-code flow" },
  { names: ["account"], description: "Show billing tier, balance, limits" },
  { names: ["upgrade"], description: "Upgrade to a paid tier" },
  { names: ["exit", "quit", "stop"], description: "Exit" },
];

export function renderCoreReplHelp(): string {
  const lines = ["Slash commands:"];
  for (const entry of CORE_REPL_HELP) {
    const names = entry.names.map((n) => `/${n}`).join(", ");
    lines.push(`  ${names.padEnd(18)} ${entry.description}`);
  }
  return lines.join("\n");
}
