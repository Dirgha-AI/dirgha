/**
 * Subagent reports (A-06): a subagent launched in the background finishes
 * after the parent's turn has moved on, so its final text is queued for
 * the parent session and injected at the parent's next turn boundary —
 * the same shape as the background-shell completion notices.
 */

export interface SubagentReport {
  /** Session id of the finished subagent run. */
  sessionId: string;
  /** Named agent used for the run, when one was given. */
  agent?: string;
  /** The sub-agent's goal. */
  task: string;
  /** How the sub-agent stopped (`end_turn`, `error`, …). */
  stopReason: string;
  /** The sub-agent's final text. */
  output: string;
}

const inbox = new Map<string, SubagentReport[]>();

/** One-line-plus-output notice the parent model reads at its next turn. */
export function renderSubagentReport(report: SubagentReport): string {
  const label = report.agent ?? "subagent";
  const head = `[subagent report] ${label} (${report.sessionId}) stopped: ${report.stopReason} — "${report.task.trim()}"`;
  const body = report.output.trim();
  return body.length > 0 ? `${head}\n${body}` : head;
}

/** Queue a finished sub-agent's report for its parent session. */
export function queueSubagentReport(parentSessionId: string, report: SubagentReport): void {
  const list = inbox.get(parentSessionId) ?? [];
  list.push(report);
  inbox.set(parentSessionId, list);
}

/** Take every report queued for this parent session. */
export function drainSubagentReports(parentSessionId: string): string[] {
  const list = inbox.get(parentSessionId);
  if (list === undefined || list.length === 0) return [];
  inbox.delete(parentSessionId);
  return list.map(renderSubagentReport);
}

/** Test hook: forget queued reports. */
export function clearSubagentReports(parentSessionId?: string): void {
  if (parentSessionId === undefined) inbox.clear();
  else inbox.delete(parentSessionId);
}
