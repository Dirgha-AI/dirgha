/**
 * /background — inspect and control background agent runs.
 *
 *   /background                 list persisted background runs
 *   /background list            same
 *   /background attach <id>     show one run's state, task and output tail
 *   /background cancel <id>     request a stop for a queued/running run
 *
 * Reads the same dashboard store the owning session mirrors to
 * (`~/.dirgha/agents/runs.json`). Cancelling writes a stop request that the
 * owning session reconciles; it never kills a process from this command.
 */

import type { SlashCommand } from "./types.js";
import { FileDashboardStore, type BackgroundAgentRecord } from "../../agents/background.js";

const USAGE = [
  "Usage:",
  "  /background                    List persisted background runs",
  "  /background attach <id>        Show one run's state and output tail",
  "  /background cancel <id>        Request a stop for a queued/running run",
].join("\n");

function findRun(runs: readonly BackgroundAgentRecord[], id: string): BackgroundAgentRecord | undefined {
  const exact = runs.find((run) => run.id === id);
  if (exact) return exact;
  const prefixed = runs.filter((run) => run.id.startsWith(id));
  return prefixed.length === 1 ? prefixed[0] : undefined;
}

function formatRuns(runs: readonly BackgroundAgentRecord[]): string {
  if (runs.length === 0) return "No background runs.";
  const lines = [`Background runs (${runs.length}):`];
  for (const run of runs) {
    const tail = run.lastLine ? `  ${run.lastLine.slice(0, 80)}` : "";
    lines.push(`  ${run.id}  [${run.state}]  ${run.name}  ${run.task.slice(0, 60)}${tail}`);
  }
  return lines.join("\n");
}

export const backgroundCommand: SlashCommand = {
  name: "background",
  description: "List, attach to or cancel background agent runs: /background [list|attach <id>|cancel <id>]",
  async execute(args, _ctx) {
    const store = new FileDashboardStore();
    const action = (args[0] ?? "list").toLowerCase();
    const runs = store.load();
    if (action === "list") return formatRuns(runs);
    if (action === "attach") {
      const id = args[1];
      if (!id) return `${USAGE}\nMissing run id.`;
      const run = findRun(runs, id);
      if (!run) return `No background run matches "${id}".`;
      const lines = [
        `Run ${run.id} — ${run.name}`,
        `  state:     ${run.state}`,
        `  task:      ${run.task}`,
        `  tools:     ${run.tools.join(", ") || "(none)"}`,
        `  session:   ${run.sessionId ?? "(none)"}`,
        ...(run.worktree ? [`  worktree:  ${run.worktree}`] : []),
        `  updated:   ${new Date(run.updatedAt).toISOString()}`,
      ];
      if (run.error) lines.push(`  error:     ${run.error}`);
      if (run.outputTail) lines.push("", "Output tail:", run.outputTail);
      else if (run.lastLine) lines.push("", `Last line: ${run.lastLine}`);
      return lines.join("\n");
    }
    if (action === "cancel" || action === "stop") {
      const id = args[1];
      if (!id) return `${USAGE}\nMissing run id.`;
      const run = findRun(runs, id);
      if (!run) return `No background run matches "${id}".`;
      if (["completed", "failed", "canceled"].includes(run.state)) {
        return `Run ${run.id} is already ${run.state}.`;
      }
      const requested = store.requestStop(run.id);
      return requested
        ? `Stop requested for ${run.id}; the owning session will reconcile it.`
        : `Could not request a stop for ${run.id}.`;
    }
    return `${USAGE}\nUnknown action "${args[0]}".`;
  },
};
