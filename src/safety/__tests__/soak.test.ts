/**
 * Nightly soak entry point (bounded): 20 cycles of a representative dry-run
 * pipeline, checked for determinism and for temp-file, handle, heap and
 * state growth. `npm run soak` runs exactly this file.
 */

import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runSoak } from "../soak.js";
import { planMailboxSend } from "../../state/mailbox.js";
import { runFleet } from "../../fleet/runner.js";
import { applyBack } from "../../fleet/apply-back.js";
import type { WorktreeHandle } from "../../fleet/types.js";

const worktree: WorktreeHandle = {
  path: "/tmp/dirgha-soak-worktree",
  branch: "fleet/soak/patch",
  repoRoot: "/tmp/dirgha-soak-repo",
  baseCommit: "0123456789abcdef",
};

describe("nightly soak", () => {
  it("runs 20 deterministic cycles with no temp-file, handle, heap or state leak", async () => {
    const dir = mkdtempSync(join(tmpdir(), "dirgha-soak-"));
    const statePath = join(dir, "state.json");
    try {
      const report = await runSoak({
        cycles: 20,
        tempDir: dir,
        statePath,
        flow: async () => {
          // Representative risky-flow pipeline: mail send plan, fleet dispatch
          // plan, git apply-back plan. All three are dry-runs, so the soak can
          // never spend, send or deploy.
          const mail = planMailboxSend({ from: "cli", to: "soak", body: "hello", id: "soak-1" });
          const fleet = await runFleet({
            goal: "soak goal",
            subtasks: [{ id: "patch", title: "Patch", task: "noop", type: "code" }],
            dryRun: true,
          });
          const apply = await applyBack(worktree, { dryRun: true });

          const cycleFile = join(dir, "cycle.json");
          writeFileSync(
            cycleFile,
            JSON.stringify({ mail, fleet: fleet.plan, apply: apply.plan }),
          );
          const digest = createHash("sha256")
            .update(readFileSync(cycleFile))
            .digest("hex");
          unlinkSync(cycleFile);
          // Same bytes every cycle: a growing state file would be a leak.
          writeFileSync(statePath, JSON.stringify({ digest }));
          return digest;
        },
      });

      expect(report.cycles).toBe(20);
      expect(report.digests).toHaveLength(20);
      expect(report.deterministic).toBe(true);
      expect(new Set(report.digests).size).toBe(1);
      expect(report.leaks).toEqual({ tempFiles: false, handles: false, heap: false, state: false });
      expect(report.measurements.tempFilesAfter).toBe(report.measurements.tempFilesBefore);
      expect(report.measurements.stateBytesAfter).toBe(report.measurements.stateBytesBefore);
      expect(report.ok).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("requires a bound", async () => {
    await expect(runSoak({ cycles: 0, flow: () => 1 })).rejects.toThrow(/positive integer/);
  });
});
