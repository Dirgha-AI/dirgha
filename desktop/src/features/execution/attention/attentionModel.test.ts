import { describe, expect, it } from "vitest";
import {
  applyRunEvent,
  buildAttentionQueue,
  isTerminal,
  needsAttention,
  transitionRun,
  type AttentionRun,
} from "./attentionModel";

function run(overrides: Partial<AttentionRun> = {}): AttentionRun {
  return {
    id: "run-1",
    sessionId: "ses-1",
    title: "Fix parser",
    phase: "running",
    updatedAt: "2026-12-30T00:00:00.000Z",
    ...overrides,
  };
}

describe("attention queue model", () => {
  it("orders error before approvals before input and ignores running/terminal runs", () => {
    const queue = buildAttentionQueue([
      run({ id: "r1", phase: "running" }),
      run({ id: "r2", phase: "waiting-input", updatedAt: "2026-12-30T01:00:00.000Z" }),
      run({ id: "r3", phase: "error", updatedAt: "2026-12-30T00:30:00.000Z" }),
      run({ id: "r4", phase: "waiting-approval", updatedAt: "2026-12-30T02:00:00.000Z" }),
      run({ id: "r5", phase: "done" }),
      run({ id: "r6", phase: "canceled" }),
    ]);
    expect(queue.items.map((item) => item.id)).toEqual(["r3", "r4", "r2"]);
    expect(queue.counts).toEqual({ needsAttention: 3, running: 1, terminal: 2, total: 6 });
    expect(needsAttention({ phase: "waiting-approval" })).toBe(true);
    expect(needsAttention({ phase: "running" })).toBe(false);
    expect(isTerminal({ phase: "killed" })).toBe(true);
    expect(isTerminal({ phase: "error" })).toBe(false);
  });

  it("moves a run through approval and input round-trips", () => {
    const waiting = transitionRun(run(), "approval-requested", "2026-12-30T00:01:00.000Z");
    expect(waiting.changed).toBe(true);
    expect(waiting.run.phase).toBe("waiting-approval");
    expect(waiting.run.updatedAt).toBe("2026-12-30T00:01:00.000Z");

    const resumed = transitionRun(waiting.run, "approved", "2026-12-30T00:02:00.000Z");
    expect(resumed.run.phase).toBe("running");

    const asked = transitionRun(resumed.run, "input-requested");
    expect(asked.run.phase).toBe("waiting-input");
    expect(transitionRun(asked.run, "answered").run.phase).toBe("running");
  });

  it("treats cancel and kill as idempotent and refuses them on finished runs", () => {
    const canceled = transitionRun(run(), "cancel");
    expect(canceled.run.phase).toBe("canceled");
    const canceledAgain = transitionRun(canceled.run, "cancel");
    expect(canceledAgain.changed).toBe(false);
    expect(canceledAgain.refused).toBeUndefined();

    const killed = transitionRun(run({ phase: "waiting-approval" }), "kill");
    expect(killed.run.phase).toBe("killed");
    expect(transitionRun(killed.run, "kill").changed).toBe(false);

    const done = run({ phase: "done" });
    expect(transitionRun(done, "cancel").refused).toContain("cannot cancel a done run");
    expect(transitionRun(done, "kill").refused).toContain("cannot kill a done run");
  });

  it("refuses illegal transitions and requires restart after error or terminal states", () => {
    expect(transitionRun(run(), "approved").refused).toContain("not valid while running");
    expect(transitionRun(run({ phase: "error" }), "approved").refused).toContain("restart first");
    expect(transitionRun(run({ phase: "waiting-input" }), "approved").refused).toContain(
      "not valid while waiting for input",
    );
    const errored = transitionRun(run(), "error");
    expect(errored.run.phase).toBe("error");
    expect(transitionRun(errored.run, "restart").run.phase).toBe("running");
    expect(transitionRun(run({ phase: "killed" }), "restart").run.phase).toBe("running");
  });

  it("applies an event to one run in a list without mutating others", () => {
    const runs = [run({ id: "a" }), run({ id: "b", phase: "waiting-approval" })];
    const { runs: next, result } = applyRunEvent(runs, "b", "approved", "2026-12-30T03:00:00.000Z");
    expect(result?.changed).toBe(true);
    expect(next[1]!.phase).toBe("running");
    expect(runs[1]!.phase).toBe("waiting-approval");
    const missing = applyRunEvent(runs, "zzz", "cancel");
    expect(missing.result).toBeNull();
    expect(missing.runs).toEqual(runs);
  });
});
