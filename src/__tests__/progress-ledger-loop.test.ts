import { describe, it, expect } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runAgentLoop } from "../kernel/agent-loop.js";
import { createEventStream } from "../kernel/event-stream.js";
import {
  ProgressLedgerTracker,
  loadProgressLedger,
  progressLedgerPath,
} from "../context/progress-ledger.js";
import { MockProvider } from "./fixtures/mock-provider.js";
import { MockToolExecutor } from "./fixtures/mock-executor.js";

describe("agent loop deterministic progress ledger updates", () => {
  it("updates progress.json across tool + assistant turns and survives restart", async () => {
    const dir = await mkdtemp(join(tmpdir(), "dirgha-loop-ledger-"));
    try {
      const path = progressLedgerPath("sess-loop", dir);
      const tracker = await ProgressLedgerTracker.open({
        sessionId: "sess-loop",
        path,
      });
      const provider = new MockProvider([
        {
          type: "tool_use",
          name: "fs_write",
          input: { path: "src/feature.ts", content: "export const x = 1;" },
        },
        {
          type: "text",
          content: [
            "Decision: persist anchor as progress.json",
            "Next: run targeted vitest and tsc",
            "Open question: should reads count as artifacts?",
          ].join("\n"),
        },
      ]);
      const executor = new MockToolExecutor({
        fs_write: "Created src/feature.ts (21 bytes)",
      });

      const result = await runAgentLoop({
        sessionId: "sess-loop",
        model: "mock-model",
        messages: [
          {
            role: "user",
            content: "Goal: ship MO2\nMust preserve system prompt",
          },
        ],
        tools: [],
        maxTurns: 3,
        provider,
        toolExecutor: executor,
        events: createEventStream(),
        progressLedger: tracker,
      });
      expect(result.stopReason).toBe("end_turn");
      expect(executor.callCountFor("fs_write")).toBe(1);

      const onDisk = await loadProgressLedger(path);
      expect(onDisk).not.toBeNull();
      expect(onDisk!.goal).toBe("ship MO2");
      expect(onDisk!.constraints).toContain("Must preserve system prompt");
      expect(onDisk!.decisions).toEqual([
        { turn: 1, summary: "persist anchor as progress.json" },
      ]);
      expect(onDisk!.artifacts).toEqual([
        { path: "src/feature.ts", action: "created", turn: 0 },
      ]);
      expect(onDisk!.nextStep).toBe("run targeted vitest and tsc");
      expect(onDisk!.openQuestions).toEqual([
        "should reads count as artifacts?",
      ]);
      expect(onDisk!.revision).toBeGreaterThan(0);

      // Restart: a fresh tracker reloads the persisted state.
      const restarted = await ProgressLedgerTracker.open({
        sessionId: "sess-loop",
        path,
      });
      expect(restarted.snapshot()).toEqual(onDisk);
      await restarted.observeTurn(
        {
          turn: 2,
          userText: "Constraint: keep ledger schema versioned",
        },
        "2026-12-19T02:00:00.000Z",
      );
      const afterRestart = await loadProgressLedger(path);
      expect(afterRestart!.constraints).toContain(
        "Constraint: keep ledger schema versioned",
      );
      expect(afterRestart!.revision).toBe(onDisk!.revision + 1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
