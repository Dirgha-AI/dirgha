import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import {
  applyApprovedDraft,
  compareBenchmark,
  createApprovalDecision,
  FIXTURE_BASELINE_SOURCE,
  FIXTURE_IMPROVED_SOURCE,
  createFixtureBenchmarkRepo,
  disposeHillClimbCampaign,
  fixtureCandidates,
  runBenchmarkCommand,
  runHillClimbCampaign,
  type BenchmarkSummary,
} from "../index.js";

const pexec = promisify(execFile);

function summary(overrides: Partial<BenchmarkSummary> = {}): BenchmarkSummary {
  const samples = overrides.samples ?? [100, 100, 100];
  const median = overrides.median ?? 100;
  return {
    samples,
    median,
    p50: overrides.p50 ?? median,
    min: overrides.min ?? Math.min(...samples),
    max: overrides.max ?? Math.max(...samples),
    mad: overrides.mad ?? 0,
    repetitions: overrides.repetitions ?? samples.length,
    unit: overrides.unit ?? "work-units",
    ...(overrides.checksum !== undefined ? { checksum: overrides.checksum } : {}),
  };
}

const tempDirs: string[] = [];
afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

describe("benchmark comparison gate", () => {
  it("accepts a measured improvement above the noise floor with numbers", () => {
    const baseline = summary({ samples: [1000, 1000, 1000], median: 1000, p50: 1000 });
    const candidate = summary({ samples: [700, 700, 700], median: 700, p50: 700 });
    const result = compareBenchmark(baseline, candidate, { minRelativeImprovement: 0.02 });
    expect(result.accepted).toBe(true);
    expect(result.reason).toBeUndefined();
    expect(result.improvement.relative).toBeCloseTo(0.3, 6);
    expect(result.improvement.absolute).toBe(300);
    expect(result.measured.baselineMedian).toBe(1000);
    expect(result.measured.candidateMedian).toBe(700);
    expect(result.noiseFloor.relative).toBeCloseTo(0.02, 6);
    expect(result.summary).toContain("accepted");
    expect(result.summary).toContain("30.00%");
  });

  it("rejects noise below the relative threshold with a named reason", () => {
    const result = compareBenchmark(
      summary({ samples: [1000, 1000, 1000], median: 1000 }),
      summary({ samples: [996, 996, 996], median: 996 }),
      { minRelativeImprovement: 0.02 },
    );
    expect(result.accepted).toBe(false);
    expect(result.reason).toBe("below_noise_threshold");
    expect(result.summary).toContain("noise threshold");
  });

  it("rejects improvements inside the measured dispersion floor", () => {
    const baseline = summary({ samples: [90, 100, 110], median: 100, mad: 10 });
    const candidate = summary({ samples: [96, 96, 96], median: 96, mad: 0 });
    const result = compareBenchmark(baseline, candidate, {
      minRelativeImprovement: 0.02,
      noiseMultiplier: 2,
    });
    expect(result.accepted).toBe(false);
    expect(result.reason).toBe("below_noise_threshold");
    expect(result.noiseFloor.relative).toBeCloseTo(0.1, 6);
  });

  it("rejects no improvement, regressions, checksum mismatches and too few repetitions", () => {
    expect(
      compareBenchmark(summary(), summary()).reason,
    ).toBe("no_improvement");
    expect(
      compareBenchmark(summary(), summary({ median: 120, samples: [120, 120, 120] })).reason,
    ).toBe("regressed");
    expect(
      compareBenchmark(
        summary({ checksum: 42 }),
        summary({ median: 50, samples: [50, 50, 50], checksum: 7 }),
      ).reason,
    ).toBe("correctness_mismatch");
    expect(
      compareBenchmark(
        summary({ samples: [100, 100], repetitions: 2 }),
        summary({ median: 50, samples: [50, 50], repetitions: 2 }),
      ).reason,
    ).toBe("insufficient_repetitions");
  });
});

describe("benchmark command runner", () => {
  it("runs repetitions and reports median/p50 and MAD", async () => {
    const dir = await tempDir("dirgha-bench-run-");
    const run = await runBenchmarkCommand({
      command: process.execPath,
      args: [
        "-e",
        "console.log(JSON.stringify({ metric: 50, unit: 'ms', checksum: 'abc' }))",
      ],
      cwd: dir,
      repetitions: 3,
    });
    expect(run.ok).toBe(true);
    if (!run.ok) return;
    expect(run.summary.median).toBe(50);
    expect(run.summary.p50).toBe(50);
    expect(run.summary.mad).toBe(0);
    expect(run.summary.repetitions).toBe(3);
    expect(run.summary.unit).toBe("ms");
    expect(run.summary.checksum).toBe("abc");
  });

  it("rejects invalid benchmark output with a named reason", async () => {
    const dir = await tempDir("dirgha-bench-bad-");
    const run = await runBenchmarkCommand({
      command: process.execPath,
      args: ["-e", "console.log(JSON.stringify({ metric: -1 }))"],
      cwd: dir,
      repetitions: 3,
    });
    expect(run.ok).toBe(false);
    if (run.ok) return;
    expect(run.reason).toBe("invalid_metric");
  });
});

describe("fixture hill-climb campaign", () => {
  it("accepts the improved candidate with measured numbers and rejects unverified claims", async () => {
    const root = await tempDir("dirgha-hillclimb-");
    const fixture = await createFixtureBenchmarkRepo(join(root, "repo"));
    const result = await runHillClimbCampaign({
      repoRoot: fixture.repoRoot,
      benchmarkScript: fixture.benchmarkScript,
      candidates: fixtureCandidates(),
      repetitions: 3,
      noisePolicy: { minRelativeImprovement: 0.02 },
    });
    expect(result.status).toBe("improved");
    expect(result.baseline?.median).toBe(20000);
    expect(result.baseline?.p50).toBe(20000);
    expect(result.baseline?.unit).toBe("work-units");

    const byId = new Map(result.candidates.map((candidate) => [candidate.id, candidate]));
    expect(byId.get("improved")?.accepted).toBe(true);
    expect(byId.get("improved")?.measured?.measured.baselineMedian).toBe(20000);
    expect(byId.get("improved")?.measured?.measured.candidateMedian).toBe(1);
    expect(byId.get("improved")?.measured?.improvement.percent).toBeGreaterThan(99);

    const rejected = new Map(result.rejected.map((entry) => [entry.id, entry.reason]));
    expect(rejected.get("noise")).toBe("below_noise_threshold");
    expect(rejected.get("regressed")).toBe("regressed");
    expect(rejected.get("broken")).toBe("correctness_mismatch");
    const noiseResult = byId.get("noise");
    expect(noiseResult?.measured?.measured.candidateMedian).toBe(19900);

    expect(result.proposal).toBeDefined();
    const proposal = result.proposal!;
    expect(proposal.approval.required).toBe(true);
    expect(proposal.approval.status).toBe("pending_approval");
    expect(proposal.applied).toBe(false);
    expect(proposal.pushed).toBe(false);
    expect(proposal.draft.status).toBe("pending_approval");
    expect(proposal.draft.approvalRequired).toBe(true);
    expect(proposal.draft.patch).toContain("--- a/candidate.mjs");
    expect(proposal.draft.patch).toContain("+  return 1;");
    expect(proposal.comparison.accepted).toBe(true);
    expect(proposal.comparison.summary).toContain("accepted: baseline p50=20000 work-units -> candidate p50=1 work-units");

    // Target checkout is untouched before approval; draft lives in worktree.
    const mainBefore = await readFile(join(fixture.repoRoot, "candidate.mjs"), "utf8");
    expect(mainBefore).toBe(FIXTURE_BASELINE_SOURCE);
    const staged = byId.get("improved")?.worktreePath;
    expect(staged).toBeTruthy();
    expect(await readFile(join(staged!, "candidate.mjs"), "utf8")).toBe(FIXTURE_IMPROVED_SOURCE);

    // No approval -> no apply.
    const noDecision = await applyApprovedDraft(proposal.draft, undefined, { targetRoot: fixture.repoRoot });
    expect(noDecision.applied).toBe(false);
    expect(noDecision.error).toBe("approval_required");
    expect(await readFile(join(fixture.repoRoot, "candidate.mjs"), "utf8")).toBe(FIXTURE_BASELINE_SOURCE);

    const rejectedDecision = createApprovalDecision(proposal.draft, {
      decision: "rejected",
      approvedBy: "reviewer",
    });
    expect((await applyApprovedDraft(proposal.draft, rejectedDecision, { targetRoot: fixture.repoRoot })).error).toBe(
      "approval_required",
    );

    const wrongDigest = { ...createApprovalDecision(proposal.draft, { decision: "approved", approvedBy: "reviewer" }), digest: "0".repeat(64) };
    expect((await applyApprovedDraft(proposal.draft, wrongDigest, { targetRoot: fixture.repoRoot })).error).toBe(
      "approval_mismatch",
    );
    expect(await readFile(join(fixture.repoRoot, "candidate.mjs"), "utf8")).toBe(FIXTURE_BASELINE_SOURCE);

    const approved = createApprovalDecision(proposal.draft, {
      decision: "approved",
      approvedBy: "reviewer",
      decidedAt: "2026-12-19T00:00:00.000Z",
    });
    const applied = await applyApprovedDraft(proposal.draft, approved, { targetRoot: fixture.repoRoot });
    expect(applied.applied).toBe(true);
    expect(applied.pushed).toBe(false);
    expect(await readFile(join(fixture.repoRoot, "candidate.mjs"), "utf8")).toBe(FIXTURE_IMPROVED_SOURCE);

    const remotes = await pexec("git", ["remote"], { cwd: fixture.repoRoot });
    expect(remotes.stdout.trim()).toBe("");
    await disposeHillClimbCampaign(result, fixture.repoRoot);
    await expect(stat(staged!)).rejects.toThrow();
  });

  it("emits no proposal when every candidate is noise or worse", async () => {
    const root = await tempDir("dirgha-hillclimb-noise-");
    const fixture = await createFixtureBenchmarkRepo(join(root, "repo"));
    const candidates = fixtureCandidates().filter((candidate) => candidate.id !== "improved");
    const result = await runHillClimbCampaign({
      repoRoot: fixture.repoRoot,
      benchmarkScript: fixture.benchmarkScript,
      candidates,
      repetitions: 3,
    });
    expect(result.status).toBe("no_verified_improvement");
    expect(result.proposal).toBeUndefined();
    expect(result.approvalRequired).toBe(true);
    expect(result.autoApplied).toBe(false);
    expect(result.pushed).toBe(false);
    expect(result.rejected.map((entry) => entry.reason)).toContain("below_noise_threshold");
    expect(await readFile(join(fixture.repoRoot, "candidate.mjs"), "utf8")).toBe(FIXTURE_BASELINE_SOURCE);
    await disposeHillClimbCampaign(result, fixture.repoRoot);
  });
});
