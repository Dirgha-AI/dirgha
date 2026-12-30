/**
 * Needs-attention queue model (W1-09 first slice).
 *
 * Pure functions over run state for the desktop attention queue: which runs
 * need a human decision (waiting approval, waiting input, error), in what
 * order, and which lifecycle transitions are legal (approve, answer, cancel,
 * kill, fail, finish, restart). Cancel and kill are idempotent; terminal
 * runs never move back to running without an explicit restart; illegal
 * transitions are refused with a reason instead of mutating state.
 */

export type RunPhase =
  | "running"
  | "waiting-approval"
  | "waiting-input"
  | "error"
  | "canceled"
  | "killed"
  | "done";

export interface AttentionRun {
  id: string;
  sessionId: string;
  title: string;
  phase: RunPhase;
  updatedAt: string;
  detail?: string;
}

export type RunEvent =
  | "approval-requested"
  | "input-requested"
  | "approved"
  | "answered"
  | "cancel"
  | "kill"
  | "error"
  | "done"
  | "restart";

export interface TransitionResult {
  run: AttentionRun;
  changed: boolean;
  refused?: string;
}

export interface AttentionQueue {
  items: AttentionRun[];
  counts: {
    needsAttention: number;
    running: number;
    terminal: number;
    total: number;
  };
}

const ATTENTION_PHASES: ReadonlySet<RunPhase> = new Set([
  "waiting-approval",
  "waiting-input",
  "error",
]);

const TERMINAL_PHASES: ReadonlySet<RunPhase> = new Set(["canceled", "killed", "done"]);

const PRIORITY: Record<RunPhase, number> = {
  error: 0,
  "waiting-approval": 1,
  "waiting-input": 2,
  running: 3,
  canceled: 4,
  killed: 5,
  done: 6,
};

export function needsAttention(run: Pick<AttentionRun, "phase">): boolean {
  return ATTENTION_PHASES.has(run.phase);
}

export function isTerminal(run: Pick<AttentionRun, "phase">): boolean {
  return TERMINAL_PHASES.has(run.phase);
}

/** Build the ordered needs-attention queue (attention phases only). */
export function buildAttentionQueue(runs: readonly AttentionRun[]): AttentionQueue {
  const items = runs
    .filter((run) => needsAttention(run))
    .slice()
    .sort((a, b) => {
      const priority = PRIORITY[a.phase] - PRIORITY[b.phase];
      if (priority !== 0) return priority;
      if (a.updatedAt !== b.updatedAt) return a.updatedAt < b.updatedAt ? 1 : -1;
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    });
  return {
    items,
    counts: {
      needsAttention: items.length,
      running: runs.filter((run) => run.phase === "running").length,
      terminal: runs.filter((run) => isTerminal(run)).length,
      total: runs.length,
    },
  };
}

function nextPhase(current: RunPhase, event: RunEvent): RunPhase | string {
  if (event === "cancel") {
    if (current === "canceled") return current;
    if (TERMINAL_PHASES.has(current)) return `cannot cancel a ${current} run`;
    return "canceled";
  }
  if (event === "kill") {
    if (current === "killed") return current;
    if (TERMINAL_PHASES.has(current)) return `cannot kill a ${current} run`;
    return "killed";
  }
  switch (current) {
    case "running":
      if (event === "approval-requested") return "waiting-approval";
      if (event === "input-requested") return "waiting-input";
      if (event === "error") return "error";
      if (event === "done") return "done";
      return `event ${event} is not valid while running`;
    case "waiting-approval":
      if (event === "approved") return "running";
      if (event === "error") return "error";
      return `event ${event} is not valid while waiting for approval`;
    case "waiting-input":
      if (event === "answered") return "running";
      if (event === "error") return "error";
      return `event ${event} is not valid while waiting for input`;
    case "error":
      if (event === "restart") return "running";
      return `event ${event} is not valid for an errored run (restart first)`;
    default:
      if (event === "restart") return "running";
      return `event ${event} is not valid for a ${current} run`;
  }
}

/** Apply one lifecycle event. Returns a new run object, or a refusal. */
export function transitionRun(run: AttentionRun, event: RunEvent, at?: string): TransitionResult {
  const next = nextPhase(run.phase, event);
  if (next.startsWith("cannot ") || next.includes(" is not valid")) {
    return { run, changed: false, refused: next };
  }
  if (next === run.phase) {
    return { run, changed: false };
  }
  return {
    run: { ...run, phase: next as RunPhase, updatedAt: at ?? run.updatedAt },
    changed: true,
  };
}

/** Apply an event to one run in a list; unknown ids are a no-op. */
export function applyRunEvent(
  runs: readonly AttentionRun[],
  id: string,
  event: RunEvent,
  at?: string,
): { runs: AttentionRun[]; result: TransitionResult | null } {
  const index = runs.findIndex((run) => run.id === id);
  if (index < 0) return { runs: [...runs], result: null };
  const result = transitionRun(runs[index]!, event, at);
  if (!result.changed) return { runs: [...runs], result };
  const next = runs.slice();
  next[index] = result.run;
  return { runs: next, result };
}
