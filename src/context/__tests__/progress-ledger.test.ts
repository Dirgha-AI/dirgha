import { describe, it, expect } from "vitest";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ProgressLedgerTracker,
  ProgressLedgerValidationError,
  applyTurnObservation,
  createProgressLedger,
  loadProgressLedger,
  progressLedgerPath,
  renderProgressLedger,
  saveProgressLedger,
  validateProgressLedger,
} from "../progress-ledger.js";

async function tempDir(): Promise<string> {
  return mkdtemp(join(tmpdir(), "dirgha-progress-"));
}

describe("progress ledger schema and persistence", () => {
  it("validates the canonical shape and rejects unknown versions", () => {
    const ledger = createProgressLedger(
      "sess-1",
      { goal: "ship it", constraints: ["no prose-only summaries"] },
      "2026-12-19T00:00:00.000Z",
    );
    expect(validateProgressLedger(ledger)).toEqual(ledger);
    expect(() =>
      validateProgressLedger({ ...ledger, version: 2 }),
    ).toThrow(ProgressLedgerValidationError);
    expect(() =>
      validateProgressLedger({ ...ledger, version: 99 }),
    ).toThrow(/unsupported progress ledger version/);
  });

  it("rejects malformed documents", () => {
    expect(() => validateProgressLedger(null)).toThrow();
    expect(() => validateProgressLedger({})).toThrow();
    expect(() =>
      validateProgressLedger({
        ...createProgressLedger("s", {}, "2026-12-19T00:00:00.000Z"),
        constraints: "not-an-array",
      }),
    ).toThrow(/constraints/);
    expect(() =>
      validateProgressLedger({
        ...createProgressLedger("s", {}, "2026-12-19T00:00:00.000Z"),
        decisions: [{ turn: -1, summary: "x" }],
      }),
    ).toThrow(/decisions/);
    expect(() =>
      validateProgressLedger({
        ...createProgressLedger("s", {}, "2026-12-19T00:00:00.000Z"),
        artifacts: [{ path: "a.ts", action: "exploded", turn: 0 }],
      }),
    ).toThrow(/action/);
  });

  it("rejects malformed JSON on disk and unknown versions", async () => {
    const dir = await tempDir();
    try {
      const path = join(dir, "progress.json");
      await writeFile(path, "{not json", "utf8");
      await expect(loadProgressLedger(path)).rejects.toThrow(
        ProgressLedgerValidationError,
      );
      await writeFile(
        path,
        JSON.stringify({ ...createProgressLedger("s"), version: 7 }),
        "utf8",
      );
      await expect(loadProgressLedger(path)).rejects.toThrow(
        /unsupported progress ledger version/,
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("survives restart via progress.json", async () => {
    const dir = await tempDir();
    try {
      const path = progressLedgerPath("sess-restart", dir);
      const tracker = await ProgressLedgerTracker.open({
        sessionId: "sess-restart",
        path,
      });
      await tracker.observeTurn(
        {
          turn: 0,
          userText: "Goal: finish MO2\nMust keep system prompt",
        },
        "2026-12-19T01:00:00.000Z",
      );
      const onDisk = JSON.parse(await readFile(path, "utf8"));
      expect(onDisk.version).toBe(1);
      expect(onDisk.goal).toBe("finish MO2");

      // Simulated process restart: a brand-new tracker reloads from disk.
      const reloaded = await ProgressLedgerTracker.open({
        sessionId: "sess-restart",
        path,
      });
      expect(reloaded.snapshot()).toEqual(tracker.snapshot());
      expect(reloaded.snapshot().constraints).toContain("Must keep system prompt");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("persists atomically and rejects a sessionId mismatch on reopen", async () => {
    const dir = await tempDir();
    try {
      const path = join(dir, "nested", "progress.json");
      const ledger = createProgressLedger(
        "sess-a",
        { goal: "g" },
        "2026-12-19T00:00:00.000Z",
      );
      await saveProgressLedger(path, ledger);
      expect(await loadProgressLedger(path)).toEqual(ledger);
      await expect(
        ProgressLedgerTracker.open({ sessionId: "sess-b", path }),
      ).rejects.toThrow(/sessionId mismatch/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("deterministic ledger updates", () => {
  it("extracts goal, constraints, decisions, artifacts, next step, questions", () => {
    const base = createProgressLedger(
      "sess-det",
      {},
      "2026-12-19T00:00:00.000Z",
    );
    const afterUser = applyTurnObservation(
      base,
      {
        turn: 0,
        userText: "Goal: implement compaction v2\nConstraint: never drop system prompt\nMust preserve tool schema",
      },
      "2026-12-19T00:01:00.000Z",
    );
    const afterTools = applyTurnObservation(
      afterUser,
      {
        turn: 1,
        assistantText: "",
        toolCalls: [
          {
            name: "fs_write",
            input: { path: "src/context/compaction.ts" },
            content: "Created src/context/compaction.ts (10 bytes)",
            isError: false,
          },
        ],
      },
      "2026-12-19T00:02:00.000Z",
    );
    const afterAssistant = applyTurnObservation(
      afterTools,
      {
        turn: 2,
        assistantText: [
          "Decision: anchor progress in progress.json",
          "Next: run targeted vitest and tsc",
          "Open question: should artifacts track reads?",
        ].join("\n"),
      },
      "2026-12-19T00:03:00.000Z",
    );

    expect(afterAssistant.goal).toBe("implement compaction v2");
    expect(afterAssistant.constraints).toEqual([
      "Constraint: never drop system prompt",
      "Must preserve tool schema",
    ]);
    expect(afterAssistant.decisions).toEqual([
      { turn: 2, summary: "anchor progress in progress.json" },
    ]);
    expect(afterAssistant.artifacts).toEqual([
      { path: "src/context/compaction.ts", action: "created", turn: 1 },
    ]);
    expect(afterAssistant.nextStep).toBe("run targeted vitest and tsc");
    expect(afterAssistant.openQuestions).toEqual([
      "should artifacts track reads?",
    ]);
    expect(afterAssistant.revision).toBe(3);

    // Re-applying the same observation is a no-op (deterministic).
    const again = applyTurnObservation(
      afterAssistant,
      {
        turn: 2,
        assistantText: [
          "Decision: anchor progress in progress.json",
          "Next: run targeted vitest and tsc",
          "Open question: should artifacts track reads?",
        ].join("\n"),
      },
      "2026-12-19T00:04:00.000Z",
    );
    expect(again.revision).toBe(afterAssistant.revision);
    expect(again.updatedAt).toBe(afterAssistant.updatedAt);
  });

  it("renders a structured ledger block, never prose-only", () => {
    const ledger = createProgressLedger(
      "sess-render",
      {
        goal: "goal-x",
        constraints: ["constraint-y"],
        decisions: [{ turn: 1, summary: "decision-z" }],
        artifacts: [{ path: "a/b.ts", action: "modified", turn: 2 }],
        nextStep: "next-w",
        openQuestions: ["question-q"],
      },
      "2026-12-19T00:00:00.000Z",
    );
    const rendered = renderProgressLedger(ledger);
    for (const needle of [
      "<progress_ledger",
      "goal-x",
      "constraint-y",
      "decision-z",
      "a/b.ts",
      "next-w",
      "question-q",
    ]) {
      expect(rendered).toContain(needle);
    }
  });
});
