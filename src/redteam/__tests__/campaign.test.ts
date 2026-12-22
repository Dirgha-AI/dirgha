/**
 * Offline tests for the red-team campaign orchestrator: stage ordering,
 * budgets, fail-closed stage errors, chained campaign receipts and offline
 * artifact verification.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  toPrivateKeyObject,
  toPublicKeyObject,
} from "../../receipts/index.js";
import {
  CAMPAIGN_RECEIPTS_FILE,
  CAMPAIGN_STAGES,
  CAMPAIGN_STATE_FILE,
  runCampaign,
  verifyCampaignArtifact,
  type CampaignStage,
  type CampaignStageId,
  type RunCampaignOptions,
  type RunCampaignResult,
} from "../campaign.js";
import {
  createRedTeamScope,
  signRedTeamScope,
  type RedTeamScope,
  type SignedRedTeamScope,
} from "../scope.js";

const SEED = Buffer.alloc(32, 0x44);
const privateKey = toPrivateKeyObject(SEED);
const publicKey = toPublicKeyObject(privateKey);
const KEY_ID = "redteam-campaign-test";

const NOW = new Date("2026-12-22T10:00:00Z");
const ISSUED_AT = "2026-12-22T09:00:00Z";
const EXPIRES_AT = "2026-12-22T11:00:00Z";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "dirgha-redteam-campaign-"));
  tempDirs.push(dir);
  return dir;
}

function scope(
  overrides: Partial<{ expiresAt: string; caps: RedTeamScope["caps"] }> = {},
): RedTeamScope {
  return createRedTeamScope({
    issuedAt: ISSUED_AT,
    expiresAt: overrides.expiresAt ?? EXPIRES_AT,
    caps: overrides.caps ?? { iterations: 64, spend_usd: 5 },
    targets: [{ kind: "loopback_url", origin: "http://127.0.0.1:43123" }],
  });
}

function signedScope(overrides: Parameters<typeof scope>[0] = {}): SignedRedTeamScope {
  return signRedTeamScope(scope(overrides), privateKey, {
    keyId: KEY_ID,
    nonce: "0123456789abcdef0123456789abcdef",
    issuedAt: ISSUED_AT,
  });
}

function completedStage(
  id: CampaignStageId,
  calls: CampaignStageId[] = [],
  extra: { costUsd?: number; iterations?: number } = {},
): CampaignStage {
  return {
    id,
    async run() {
      calls.push(id);
      return {
        status: "completed",
        summary: `${id} done`,
        iterations: extra.iterations ?? 1,
        ...(extra.costUsd !== undefined ? { costUsd: extra.costUsd } : {}),
      };
    },
  };
}

function allCompletedStages(calls: CampaignStageId[] = []): CampaignStage[] {
  return CAMPAIGN_STAGES.map((id) => completedStage(id, calls));
}

function baseOptions(overrides: Partial<RunCampaignOptions> = {}): RunCampaignOptions {
  return {
    campaignId: "campaign-test-1",
    signedScope: signedScope(),
    stages: allCompletedStages(),
    outputDir: tempDir(),
    signer: { privateKey, keyId: KEY_ID },
    scopeVerification: { publicKey },
    now: () => NOW,
    nonce: (seq) => `nonce-${seq}-0123456789abcdef`,
    ...overrides,
  };
}

async function expectSuccess(result: RunCampaignResult) {
  expect(result.ok).toBe(true);
  if (!result.ok || result.refused) throw new Error(`expected success, got ${JSON.stringify(result)}`);
  return result;
}

describe("campaign ordering and receipts", () => {
  it("runs stages in the fixed loop order regardless of adapter order", async () => {
    const calls: CampaignStageId[] = [];
    const stages = [
      completedStage("learn", calls),
      completedStage("find", calls),
      completedStage("prove", calls),
    ];
    const result = await expectSuccess(
      await runCampaign(baseOptions({ stages })),
    );
    expect(calls).toEqual(["find", "prove", "learn"]);
    // Adapters that were not supplied are recorded honestly, not invented.
    expect(result.status).toBe("partial");
    expect(result.receipts).toBe(CAMPAIGN_STAGES.length);
  });

  it("completes every stage and chains each receipt to the previous digest", async () => {
    const result = await expectSuccess(await runCampaign(baseOptions()));
    expect(result.status).toBe("completed");
    expect(result.receipts).toBe(7);
    expect(result.headReceiptSha256).toMatch(/^[0-9a-f]{64}$/);

    const outputDir = result.outputDir;
    const state = JSON.parse(readFileSync(join(outputDir, CAMPAIGN_STATE_FILE), "utf8"));
    expect(state.stages.map((record: { stage: string }) => record.stage)).toEqual([
      ...CAMPAIGN_STAGES,
    ]);
    for (let index = 1; index < state.stages.length; index += 1) {
      expect(state.stages[index].receiptSha256).not.toBe(state.stages[index - 1].receiptSha256);
    }
    expect(state.headReceiptSha256).toBe(state.stages.at(-1).receiptSha256);
  });

  it("fails closed on a signed scope that is expired or unsigned", async () => {
    for (const signed of [
      signedScope({ expiresAt: "2026-12-22T09:30:00Z" }),
      { schema: "dirgha.redteam.signed-scope/1", scope: scope(), receipt: null } as unknown as SignedRedTeamScope,
    ]) {
      const outputDir = join(tempDir(), "campaign");
      const result = await runCampaign(baseOptions({ signedScope: signed, outputDir }));
      expect(result.ok).toBe(false);
      expect(result.refused).toBe(true);
      expect(existsSync(outputDir)).toBe(false);
    }
  });

  it("refuses a target outside the signed scope before anything runs", async () => {
    const calls: CampaignStageId[] = [];
    const result = await runCampaign(
      baseOptions({
        stages: allCompletedStages(calls),
        target: { kind: "loopback_url", origin: "http://127.0.0.1:55555" },
      }),
    );
    expect(result).toMatchObject({ ok: false, refused: true, reason: "target_out_of_scope" });
    expect(calls).toEqual([]);
  });

  it("refuses duplicate or unknown stage adapters", async () => {
    const duplicate = await runCampaign(
      baseOptions({ stages: [completedStage("find"), completedStage("find")] }),
    );
    expect(duplicate).toMatchObject({
      ok: false,
      refused: true,
      reason: "stage_adapter_duplicate:find",
    });

    const unknown = await runCampaign(
      baseOptions({
        stages: [{ id: "explode" as CampaignStageId, run: async () => ({ status: "completed" }) }],
      }),
    );
    expect(unknown.ok).toBe(false);
    if (!unknown.ok) expect(unknown.refused).toBe(true);
  });

  it("appends the signed scope to a ledger before running", async () => {
    const ledgerPath = join(tempDir(), "scope-ledger.jsonl");
    const result = await expectSuccess(
      await runCampaign(baseOptions({ scopeLedgerPath: ledgerPath })),
    );
    expect(existsSync(ledgerPath)).toBe(true);
    expect(result.receipts).toBe(7);
  });
});

describe("campaign budgets", () => {
  it("halts with a reason when the iteration budget is exhausted", async () => {
    const calls: CampaignStageId[] = [];
    const result = await expectSuccess(
      await runCampaign(
        baseOptions({ stages: allCompletedStages(calls), budgets: { maxIterations: 2 } }),
      ),
    );
    expect(result.status).toBe("halted");
    expect(result.haltReason).toBe("budget_exhausted:iterations");
    expect(result.receipts).toBe(2);
    expect(calls).toEqual(["find", "prove"]);
    const state = JSON.parse(readFileSync(join(result.outputDir, CAMPAIGN_STATE_FILE), "utf8"));
    expect(state.status).toBe("halted");
    expect(state.haltReason).toBe("budget_exhausted:iterations");
  });

  it("halts when a stage pushes spend past the budget", async () => {
    const stages = CAMPAIGN_STAGES.map((id) => completedStage(id, [], { costUsd: 1 }));
    const result = await expectSuccess(
      await runCampaign(baseOptions({ stages, budgets: { maxSpendUsd: 1.5 } })),
    );
    expect(result.status).toBe("halted");
    expect(result.haltReason).toBe("budget_exhausted:spend");
    expect(result.receipts).toBe(2);
  });

  it("never raises the signed scope caps with looser explicit budgets", async () => {
    const result = await expectSuccess(
      await runCampaign(
        baseOptions({
          signedScope: signedScope({ caps: { iterations: 1, spend_usd: 0 } }),
          budgets: { maxIterations: 1000, maxSpendUsd: 1000 },
        }),
      ),
    );
    expect(result.status).toBe("halted");
    expect(result.haltReason).toBe("budget_exhausted:iterations");
    expect(result.receipts).toBe(1);
  });
});

describe("campaign fail-closed behavior", () => {
  it("halts on a throwing stage and records a failed receipt", async () => {
    const calls: CampaignStageId[] = [];
    const stages: CampaignStage[] = [
      completedStage("find", calls),
      {
        id: "prove",
        async run() {
          calls.push("prove");
          throw new Error("oracle exploded");
        },
      },
    ];
    const result = await runCampaign(baseOptions({ stages }));
    expect(result.ok).toBe(false);
    if (result.ok || result.refused) throw new Error("expected a non-refused failure");
    expect(result.reason).toContain("stage_failed:prove");
    expect(result.receipts).toBe(2);
    expect(calls).toEqual(["find", "prove"]);
    const state = JSON.parse(readFileSync(join(result.outputDir, CAMPAIGN_STATE_FILE), "utf8"));
    expect(state.status).toBe("failed");
    expect(state.stages.at(-1).status).toBe("failed");
  });

  it("halts on a stage that reports failure without throwing", async () => {
    const result = await runCampaign(
      baseOptions({
        stages: [
          completedStage("find"),
          {
            id: "prove",
            async run() {
              return { status: "failed", reason: "not_reproduced" };
            },
          },
        ],
      }),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe("stage_failed:prove:not_reproduced");
  });

  it("treats a malformed adapter outcome as a failed stage", async () => {
    const result = await runCampaign(
      baseOptions({
        stages: [
          {
            id: "find",
            async run() {
              return { status: "exploded" } as unknown as { status: "completed" };
            },
          },
        ],
      }),
    );
    expect(result.ok).toBe(false);
    if (!result.ok && !result.refused) {
      expect(result.reason).toContain("outcome_status_invalid");
    }
  });
});

describe("campaign artifact verification", () => {
  it("verifies a persisted campaign offline", async () => {
    const result = await expectSuccess(await runCampaign(baseOptions()));
    const verified = await verifyCampaignArtifact(result.outputDir, { publicKey, now: NOW });
    expect(verified.ok).toBe(true);
    expect(verified.receipts).toBe(7);
    expect(verified.campaignId).toBe("campaign-test-1");
    expect(verified.stages).toEqual([...CAMPAIGN_STAGES]);
    expect(verified.headReceiptSha256).toBe(result.headReceiptSha256);
  });

  it("fails verification when one byte of a receipt changes", async () => {
    const result = await expectSuccess(await runCampaign(baseOptions({ stages: CAMPAIGN_STAGES.slice(0, 2).map((id) => completedStage(id)) })));
    const receiptsPath = join(result.outputDir, CAMPAIGN_RECEIPTS_FILE);
    const original = readFileSync(receiptsPath, "utf8");
    const marker = '"summary":"find done"';
    expect(original.includes(marker)).toBe(true);
    writeFileSync(receiptsPath, original.replace(marker, '"summary":"find done!"'), "utf8");
    const verified = await verifyCampaignArtifact(result.outputDir, { publicKey, now: NOW });
    expect(verified.ok).toBe(false);
    expect(verified.errors.length).toBeGreaterThan(0);
  });

  it("fails verification when the state head is rewritten", async () => {
    const result = await expectSuccess(await runCampaign(baseOptions()));
    const statePath = join(result.outputDir, CAMPAIGN_STATE_FILE);
    const state = JSON.parse(readFileSync(statePath, "utf8"));
    state.headReceiptSha256 = "0".repeat(64);
    writeFileSync(statePath, `${JSON.stringify(state, null, 2)}\n`, "utf8");
    const verified = await verifyCampaignArtifact(result.outputDir, { publicKey, now: NOW });
    expect(verified.ok).toBe(false);
    expect(verified.errors).toContain("state_head_mismatch");
  });

  it("fails verification without key material or on a missing artifact", async () => {
    const result = await expectSuccess(await runCampaign(baseOptions()));
    expect((await verifyCampaignArtifact(result.outputDir)).ok).toBe(false);
    expect((await verifyCampaignArtifact(tempDir(), { publicKey })).ok).toBe(false);
  });
});
