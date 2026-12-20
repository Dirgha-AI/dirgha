import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { CampaignObjective, ExperimentProposal, ExperimentResult } from "../../lab-contracts/src/index.js";
import {
  CAMPAIGN_STATE_SCHEMA,
  CAMPAIGN_STATE_VERSION,
  CampaignInterruptedError,
  CampaignStateError,
  LEGACY_CAMPAIGN_STATE_SCHEMA_V1,
  loadCampaignState,
  migrateCampaignState,
  restoreCampaignState,
  runCampaign,
  runPersistentCampaign,
  saveCampaignState,
  serializeCampaignState,
  validateCampaignRunState,
  type CampaignRunState,
} from "../src/index.js";

// State/resume tests exercise campaign orchestration, not evidence crypto, so
// they opt into the explicit development-only unsigned scheme rather than the
// fail-closed Ed25519 default (which requires a real signing key).
const SEAL = { scheme: "unsigned-dev" as const };

const FIXED_NOW = "2026-12-19T00:00:00.000Z";
const clock = () => new Date(FIXED_NOW);
const tempDirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "dirgha-lab-campaign-state-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function objective(overrides: Partial<CampaignObjective> = {}): CampaignObjective {
  return {
    metric: "score",
    direction: "maximize",
    bounds: { x: { min: 0, max: 1 } },
    max_experiments: 9,
    ...overrides,
  };
}

function instrument(proposal: ExperimentProposal): ExperimentResult {
  const x = proposal.parameters.x!;
  return {
    experiment_id: `exp-${proposal.proposal_id}`,
    parameters: proposal.parameters,
    value: -((x - 0.7) ** 2),
    cost_cents: 100,
    raw_sha256: "a".repeat(64),
  };
}

function legacyState(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schema: LEGACY_CAMPAIGN_STATE_SCHEMA_V1,
    campaign_id: "legacy-campaign",
    objective: objective({ max_experiments: 4 }),
    policy: "grid",
    seed: 0,
    started_at: FIXED_NOW,
    status: "running",
    history: [
      { experiment_id: "legacy-1", parameters: { x: 0 }, value: -0.49, cost_cents: 100, raw_sha256: "a".repeat(64) },
      { experiment_id: "legacy-2", parameters: { x: 1 }, value: -0.09, cost_cents: 100, raw_sha256: "b".repeat(64) },
    ],
    total_cost_cents: 200,
    ...overrides,
  };
}

describe("campaign persistent store and migrations", () => {
  it("migrates a legacy v1 running state to v2 deterministically", () => {
    const legacy = legacyState();
    const migrated = migrateCampaignState(legacy);
    expect(migrated.schema).toBe(CAMPAIGN_STATE_SCHEMA);
    expect(migrated.schema_version).toBe(CAMPAIGN_STATE_VERSION);
    expect(migrated.status).toBe("running");
    expect(migrated.best_value).toBe(-0.09);
    expect(migrated.best_parameters).toEqual({ x: 1 });
    expect(migrated.total_cost_cents).toBe(200);
    expect(migrated.event_log).toHaveLength(4);
    expect(migrated.report_sha256).toBeNull();
    expect(validateCampaignRunState(migrated)).toEqual([]);
    expect(JSON.stringify(migrateCampaignState(legacy))).toBe(JSON.stringify(migrated));
    expect(JSON.stringify(migrateCampaignState(migrated))).toBe(JSON.stringify(migrated));
  });

  it("migrates a legacy completed state and computes its report hash", () => {
    const legacy = legacyState({ status: "completed", stopped_reason: "budget_experiments" });
    const migrated = migrateCampaignState(legacy);
    expect(migrated.status).toBe("completed");
    expect(migrated.stopped_reason).toBe("budget_experiments");
    expect(migrated.report_sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(migrated.event_log.at(-1)?.type).toBe("campaign_completed");
    expect(validateCampaignRunState(migrated)).toEqual([]);
    expect(JSON.stringify(migrateCampaignState(legacy))).toBe(JSON.stringify(migrated));
  });

  it("loads a legacy file, migrates it, and round-trips as v2", () => {
    const dir = tempDir();
    const path = join(dir, "campaign-state.json");
    writeFileSync(path, JSON.stringify(legacyState()), "utf8");
    const loaded = loadCampaignState(path);
    expect(loaded.schema_version).toBe(CAMPAIGN_STATE_VERSION);
    saveCampaignState(path, loaded);
    expect(loadCampaignState(path)).toEqual(loaded);
    expect(readdirSync(dir)).toEqual(["campaign-state.json"]);
  });

  it("rejects unknown schemas, corrupt JSON and malformed legacy history", () => {
    expect(() => migrateCampaignState({ ...legacyState(), schema: "dirgha.lab.campaign-state/9" })).toThrow(CampaignStateError);
    const dir = tempDir();
    const corrupt = join(dir, "corrupt.json");
    writeFileSync(corrupt, "{ not json", "utf8");
    try {
      loadCampaignState(corrupt);
      throw new Error("expected failure");
    } catch (error) {
      expect(error).toBeInstanceOf(CampaignStateError);
      expect((error as CampaignStateError).code).toBe("CAMPAIGN_STATE_INVALID");
    }
    expect(() => migrateCampaignState(legacyState({
      history: [{ experiment_id: "bad", parameters: { x: 2 }, value: 0, cost_cents: 1, raw_sha256: "a".repeat(64) }],
      total_cost_cents: 1,
    }))).toThrow(CampaignStateError);
  });

  it("saves atomically and refuses invalid states without touching existing bytes", () => {
    const dir = tempDir();
    const path = join(dir, "campaign-state.json");
    const initial = migrateCampaignState(legacyState());
    saveCampaignState(path, initial);
    const before = readFileSync(path);
    const invalid = { ...initial, total_cost_cents: 999 };
    expect(() => saveCampaignState(path, invalid)).toThrow(CampaignStateError);
    expect(readFileSync(path).equals(before)).toBe(true);

    const completed = migrateCampaignState(legacyState({ status: "completed", stopped_reason: "budget_experiments" }));
    saveCampaignState(path, completed);
    expect(readdirSync(dir)).toEqual(["campaign-state.json"]);
    expect(loadCampaignState(path)).toEqual(completed);
  });

  it("restores a validated backup and refuses a corrupt one", () => {
    const dir = tempDir();
    const target = join(dir, "campaign-state.json");
    const backup = join(dir, "campaign-state.backup.json");
    const running = migrateCampaignState(legacyState());
    const completed = migrateCampaignState(legacyState({ status: "completed", stopped_reason: "target_reached" }));
    saveCampaignState(target, completed);
    saveCampaignState(backup, running);
    expect(restoreCampaignState(backup, target)).toEqual(running);
    expect(loadCampaignState(target)).toEqual(running);

    const before = readFileSync(target);
    writeFileSync(backup, "corrupt", "utf8");
    expect(() => restoreCampaignState(backup, target)).toThrow(CampaignStateError);
    expect(readFileSync(target).equals(before)).toBe(true);
  });

  it("serializes completed states byte-identically", () => {
    const state: CampaignRunState = migrateCampaignState(legacyState({ status: "completed", stopped_reason: "budget_experiments" }));
    const path = join(tempDir(), "campaign-state.json");
    saveCampaignState(path, state);
    expect(serializeCampaignState(state)).toBe(serializeCampaignState(loadCampaignState(path)));
  });
});

describe("persistent campaign crash-resume", () => {
  it("resumes mid-campaign to byte-identical state and report as an uninterrupted run", async () => {
    const dir = tempDir();
    const uninterruptedPath = join(dir, "uninterrupted.json");
    const resumedPath = join(dir, "resumed.json");
    const input = {
      campaign_id: "campaign-resume",
      objective: objective(),
      policy: "grid" as const,
      clock,
      instrument,
      seal: SEAL,
    };

    const uninterrupted = await runPersistentCampaign({ ...input, statePath: uninterruptedPath });
    expect(uninterrupted.ok).toBe(true);
    expect(uninterrupted.state.status).toBe("completed");

    const signal = { aborted: false };
    let calls = 0;
    const interruptedInput = {
      ...input,
      statePath: resumedPath,
      signal,
      instrument: (proposal: ExperimentProposal) => {
        calls += 1;
        const result = instrument(proposal);
        if (calls === 3) signal.aborted = true;
        return result;
      },
    };
    await expect(runPersistentCampaign(interruptedInput)).rejects.toMatchObject({
      name: "CampaignInterruptedError",
      completed_experiments: 3,
    });
    const midState = loadCampaignState(resumedPath);
    expect(midState.status).toBe("running");
    expect(midState.history).toHaveLength(3);

    const resumed = await runPersistentCampaign({ ...input, statePath: resumedPath });
    expect(resumed.ok).toBe(true);
    expect(resumed.state.status).toBe("completed");
    expect(resumed.report).toEqual(uninterrupted.report);
    expect(resumed.reproducibility.report_sha256).toBe(uninterrupted.reproducibility.report_sha256);
    expect(resumed.verification).toMatchObject({ ok: true });
    expect(readFileSync(resumedPath, "utf8")).toBe(readFileSync(uninterruptedPath, "utf8"));
    expect(readFileSync(resumedPath, "utf8")).toBe(serializeCampaignState(uninterrupted.state));

    const direct = await runCampaign(input);
    expect(direct.report).toEqual(uninterrupted.report);
    expect(direct.reproducibility.report_sha256).toBe(uninterrupted.reproducibility.report_sha256);
  });

  it("resumes a kernel-ucb campaign deterministically for the same seed", async () => {
    const dir = tempDir();
    const firstPath = join(dir, "first.json");
    const secondPath = join(dir, "second.json");
    const input = {
      campaign_id: "campaign-ucb",
      objective: objective({ max_experiments: 6 }),
      policy: "kernel-ucb" as const,
      seed: 4,
      clock,
      instrument,
      seal: SEAL,
    };
    const first = await runPersistentCampaign({ ...input, statePath: firstPath });

    const signal = { aborted: false };
    let calls = 0;
    await expect(runPersistentCampaign({
      ...input,
      statePath: secondPath,
      signal,
      instrument: (proposal: ExperimentProposal) => {
        calls += 1;
        const result = instrument(proposal);
        if (calls === 2) signal.aborted = true;
        return result;
      },
    })).rejects.toBeInstanceOf(CampaignInterruptedError);
    const second = await runPersistentCampaign({ ...input, statePath: secondPath });

    expect(second.report).toEqual(first.report);
    expect(readFileSync(secondPath, "utf8")).toBe(readFileSync(firstPath, "utf8"));
  });

  it("stops cleanly at the cost budget and keeps the stop across resume", async () => {
    const dir = tempDir();
    const uninterruptedPath = join(dir, "budget.json");
    const resumedPath = join(dir, "budget-resumed.json");
    const input = {
      campaign_id: "campaign-budget",
      objective: objective({ max_cost_cents: 300 }),
      policy: "grid" as const,
      clock,
      instrument,
      seal: SEAL,
    };
    const uninterrupted = await runPersistentCampaign({ ...input, statePath: uninterruptedPath });
    expect(uninterrupted.report.stopped_reason).toBe("budget_cost");
    expect(uninterrupted.report.experiments).toHaveLength(3);
    expect(uninterrupted.report.total_cost_cents).toBe(300);

    const signal = { aborted: false };
    let calls = 0;
    await expect(runPersistentCampaign({
      ...input,
      statePath: resumedPath,
      signal,
      instrument: (proposal: ExperimentProposal) => {
        calls += 1;
        const result = instrument(proposal);
        if (calls === 1) signal.aborted = true;
        return result;
      },
    })).rejects.toBeInstanceOf(CampaignInterruptedError);
    const resumed = await runPersistentCampaign({ ...input, statePath: resumedPath });
    expect(resumed.report).toEqual(uninterrupted.report);
    expect(resumed.report.stopped_reason).toBe("budget_cost");
    expect(readFileSync(resumedPath, "utf8")).toBe(readFileSync(uninterruptedPath, "utf8"));
  });

  it("stops before any experiment when the cost budget is zero", async () => {
    const dir = tempDir();
    let calls = 0;
    const result = await runPersistentCampaign({
      campaign_id: "campaign-zero-budget",
      objective: objective({ max_cost_cents: 0 }),
      policy: "grid",
      clock,
      instrument: (proposal) => {
        calls += 1;
        return instrument(proposal);
      },
      statePath: join(dir, "zero.json"),
      seal: SEAL,
    });
    expect(calls).toBe(0);
    expect(result.report.experiments).toEqual([]);
    expect(result.report.total_cost_cents).toBe(0);
    expect(result.report.stopped_reason).toBe("budget_cost");
    expect(result.state.status).toBe("completed");
  });

  it("rejects resuming with mismatched campaign identity and supports completed idempotency", async () => {
    const dir = tempDir();
    const path = join(dir, "campaign.json");
    const input = {
      campaign_id: "campaign-identity",
      objective: objective({ max_experiments: 2 }),
      policy: "grid" as const,
      clock,
      instrument,
      seal: SEAL,
    };
    const first = await runPersistentCampaign({ ...input, statePath: path });
    const again = await runPersistentCampaign({ ...input, statePath: path });
    expect(again.report).toEqual(first.report);
    expect(readFileSync(path, "utf8")).toBe(serializeCampaignState(first.state));

    await expect(runPersistentCampaign({ ...input, campaign_id: "other", statePath: path })).rejects.toMatchObject({
      code: "CAMPAIGN_STATE_MISMATCH",
    });
    await expect(runPersistentCampaign({ ...input, seed: 9, statePath: path })).rejects.toMatchObject({
      code: "CAMPAIGN_STATE_MISMATCH",
    });
    await expect(runPersistentCampaign({ ...input, objective: objective({ max_experiments: 3 }), statePath: path })).rejects.toMatchObject({
      code: "CAMPAIGN_STATE_MISMATCH",
    });
  });
});
