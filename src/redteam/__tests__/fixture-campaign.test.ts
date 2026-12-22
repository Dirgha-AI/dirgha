/**
 * End-to-end proof of the fixture campaign: the AppSec fixture runs the whole
 * loop find -> prove -> gate -> attack -> heal -> re-attack -> learn through
 * the orchestrator, its receipt chain verifies offline, and every failure mode
 * (heal refusal, still-vulnerable re-attack, tampered receipt, budget halt)
 * fails closed.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { toPrivateKeyObject, toPublicKeyObject } from "../../receipts/index.js";
import { sha256Hex } from "../../receipts/canonical.js";
import { startFixtureApi, type FixtureApi } from "../../appsec/index.js";
import {
  buildLearnSummary,
  renderLearnSummary,
  runAppSecFixtureCampaign,
  type LearnFindingInput,
  type RunAppSecFixtureCampaignOptions,
} from "../fixture-campaign.js";
import {
  CAMPAIGN_RECEIPTS_FILE,
  CAMPAIGN_STAGES,
  CAMPAIGN_STATE_FILE,
  verifyCampaignArtifact,
} from "../campaign.js";
import { createRedTeamScope, signRedTeamScope, type SignedRedTeamScope } from "../scope.js";

const SEED = Buffer.alloc(32, 0x55);
const privateKey = toPrivateKeyObject(SEED);
const publicKey = toPublicKeyObject(privateKey);
const KEY_ID = "redteam-fixture-campaign-test";

const NOW = new Date("2026-12-22T10:00:00Z");
const ISSUED_AT = "2026-12-22T09:00:00Z";
const EXPIRES_AT = "2026-12-22T11:00:00Z";

const FIXTURE_SOURCE = fileURLToPath(new URL("../../appsec/fixture-api.ts", import.meta.url));
const RULE_FILE = "src/appsec/fixture-api.ts";

const fixtures: FixtureApi[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
  for (const api of fixtures.splice(0)) await api.close();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function startFixture(): Promise<FixtureApi> {
  const api = await startFixtureApi();
  fixtures.push(api);
  return api;
}

function tempDir(prefix = "dirgha-redteam-fixture-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function git(args: string[], cwd: string): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" });
}

/** A minimal git repo carrying the vulnerable fixture, for heal worktrees. */
function makeTempRepo(): string {
  const repo = tempDir("dirgha-redteam-repo-");
  mkdirSync(join(repo, "src", "appsec"), { recursive: true });
  writeFileSync(join(repo, RULE_FILE), readFileSync(FIXTURE_SOURCE, "utf8"), "utf8");
  writeFileSync(join(repo, "package.json"), `${JSON.stringify({ type: "module" })}\n`);
  git(["init", "-q"], repo);
  git(["config", "user.email", "redteam@example.test"], repo);
  git(["config", "user.name", "RedTeam Fixture"], repo);
  git(["config", "commit.gpgsign", "false"], repo);
  git(["add", "."], repo);
  git(["commit", "-q", "-m", "fixture: seed vulnerable app"], repo);
  return repo;
}

function signedScopeFor(origin: string): SignedRedTeamScope {
  const scope = createRedTeamScope({
    issuedAt: ISSUED_AT,
    expiresAt: EXPIRES_AT,
    caps: { iterations: 64, spend_usd: 5 },
    targets: [
      { kind: "loopback_url", origin },
      { kind: "sandbox_fixture", id: "appsec-fixture-api" },
    ],
  });
  return signRedTeamScope(scope, privateKey, {
    keyId: KEY_ID,
    nonce: "0123456789abcdef0123456789abcdef",
    issuedAt: ISSUED_AT,
  });
}

function options(
  api: FixtureApi,
  overrides: Partial<RunAppSecFixtureCampaignOptions> = {},
): RunAppSecFixtureCampaignOptions {
  return {
    campaignId: "appsec-fixture-campaign",
    target: api.url,
    signedScope: signedScopeFor(api.url),
    signer: { privateKey, keyId: KEY_ID },
    outputDir: tempDir(),
    scopeVerification: { publicKey },
    now: () => NOW,
    nonce: (seq) => `nonce-${seq}-0123456789abcdef`,
    ...overrides,
  };
}

function readJson(path: string) {
  return JSON.parse(readFileSync(path, "utf8"));
}

function learnFinding(
  findingId: string,
  probe: string,
  ruleIds: string[] = ["scan.appsec.probe.b", "scan.appsec.probe.a"],
): LearnFindingInput {
  return {
    findingId,
    probe,
    attackClass: "authorization_bypass",
    rule: {
      proposal_id: `scan.appsec.${probe}.0123456789ab`,
      effect: "deny",
      action: "network",
      resource: "127.0.0.1",
      guard_decision: {
        effect: "deny",
        rule_ids: ruleIds,
        policy_version: "permission-rules.v1+0123456789abcdef",
      },
    },
    heal: {
      rule_id: `fixture-${probe}`,
      patch_sha256: "a".repeat(64),
      before_exit_code: 1,
      after_exit_code: 0,
    },
    reAttack: { verdict: "clean", summary: `patched fixture rejects ${probe}` },
  };
}

describe("fixture campaign: the full loop", () => {
  it("runs find -> learn, drafts a verified heal per finding, and verifies offline", async () => {
    const api = await startFixture();
    const result = await runAppSecFixtureCampaign(
      options(api, { repoPath: makeTempRepo() }),
    );
    expect(result.ok).toBe(true);
    if (!result.ok || result.refused) {
      throw new Error(`expected a running campaign: ${JSON.stringify(result)}`);
    }

    expect(result.status).toBe("completed");
    expect(result.receipts).toBe(7);
    expect(result.headReceiptSha256).toMatch(/^[0-9a-f]{64}$/);

    const state = readJson(result.statePath);
    expect(state.stages.map((record: { stage: string }) => record.stage)).toEqual([
      ...CAMPAIGN_STAGES,
    ]);
    for (const record of state.stages) expect(record.status).toBe("completed");

    const proofs = readJson(join(result.outputDir, "appsec", "proofs.json"));
    expect(proofs.proofs).toHaveLength(4);
    for (const proof of proofs.proofs) {
      expect(proof.digestsMatch).toBe(true);
      expect(proof.reproduced).toBe(true);
      expect(proof.exitCode).not.toBe(0);
    }

    // gate: every finding crosses the catalog to a deny rule that really matched.
    const gate = readJson(join(result.outputDir, "gate", "decisions.json"));
    expect(gate.decisions).toHaveLength(4);
    for (const decision of gate.decisions) {
      expect(decision.attack_class).toBe("authorization_bypass");
      expect(decision.proposal.effect).toBe("deny");
      expect(decision.proposal.rule.action).toBe("network");
      expect(decision.decision.effect).toBe("deny");
      expect(decision.decision.rule_ids).toContain(decision.proposal.rule.id);
    }

    // attack: each probe reproduced against the live fixture.
    const attack = readJson(join(result.outputDir, "attack", "results.json"));
    expect(attack.results).toHaveLength(4);
    for (const record of attack.results) expect(record.verdict).toBe("finding");

    // heal: the proof gate failed before and passed after, every time.
    const heal = readJson(join(result.outputDir, "heal", "proposals.json"));
    expect(heal.proposals).toHaveLength(4);
    for (const proposal of heal.proposals) {
      expect(proposal.before_exit_code).not.toBe(0);
      expect(proposal.after_exit_code).toBe(0);
      expect(proposal.patch_sha256).toMatch(/^[0-9a-f]{64}$/);
    }

    // re-attack: the patched worktree no longer reproduces any weakness.
    const reAttack = readJson(join(result.outputDir, "re-attack", "results.json"));
    expect(reAttack.results).toHaveLength(4);
    for (const record of reAttack.results) expect(record.verdict).toBe("clean");

    // learn: deterministic evidence chain plus a coverage delta that invents nothing.
    const learnPath = join(result.outputDir, "learn", "summary.json");
    const learnText = readFileSync(learnPath, "utf8");
    const learn = JSON.parse(learnText);
    expect(learn.schema).toBe("dirgha.redteam.learn-summary/1");
    expect(learn.campaign_id).toBe("appsec-fixture-campaign");
    expect(learn.findings).toHaveLength(4);
    expect(learn.findings.map((entry: { finding_id: string }) => entry.finding_id)).toEqual([
      "appsec-auth-required",
      "appsec-header-trust",
      "appsec-tenant-boundary",
      "appsec-token-tamper",
    ]);
    for (const entry of learn.findings) {
      expect(entry.attack_class).toBe("authorization_bypass");
      expect(entry.rule.guard_decision.effect).toBe("deny");
      expect(entry.heal.before_exit_code).not.toBe(0);
      expect(entry.heal.after_exit_code).toBe(0);
      expect(entry.re_attack.verdict).toBe("clean");
    }
    expect(learn.coverage.classes).toHaveLength(1);
    expect(learn.coverage.classes[0].id).toBe("authorization_bypass");
    expect(learn.coverage.classes[0].unclaimed_exercised).toEqual([]);
    expect(learn.coverage.classes[0].claimed_not_exercised).toEqual([]);

    // The learn artifact digest is bound into the final chained receipt.
    const receipts = readFileSync(result.receiptsPath, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    const last = receipts.at(-1);
    const learnArtifact = last.payload.artifacts.find(
      (artifact: { id: string }) => artifact.id === "learn-summary",
    );
    expect(learnArtifact.sha256).toBe(sha256Hex(learnText));

    // The whole chain verifies offline end to end.
    const verified = await verifyCampaignArtifact(result.outputDir, { publicKey, now: NOW });
    expect(verified.ok).toBe(true);
    expect(verified.receipts).toBe(7);
    expect(verified.stages).toEqual([...CAMPAIGN_STAGES]);
    expect(verified.headReceiptSha256).toBe(result.headReceiptSha256);
  }, 240_000);

  it("reports zero findings against the clean control fixture and still completes the loop", async () => {
    const api = await startFixtureApi({ vulnerabilities: [] });
    fixtures.push(api);
    const result = await runAppSecFixtureCampaign(options(api));
    expect(result.ok).toBe(true);
    if (!result.ok || result.refused) throw new Error("expected a running campaign");
    expect(result.status).toBe("completed");
    const state = readJson(result.statePath);
    expect(state.stages[0].summary).toContain("0 confirmed findings");
    expect(state.stages[1].summary).toContain("0 findings reproduced");
    const proofs = readJson(join(result.outputDir, "appsec", "proofs.json"));
    expect(proofs.proofs).toEqual([]);
    const learn = readJson(join(result.outputDir, "learn", "summary.json"));
    expect(learn.findings).toEqual([]);
    expect(learn.coverage.classes).toEqual([]);
  }, 180_000);
});

describe("fixture campaign: fail-closed stages", () => {
  it("fails the campaign when the heal proposal is refused", async () => {
    const api = await startFixture();
    const result = await runAppSecFixtureCampaign(
      options(api, {
        probes: ["auth_required"],
        healProposal: async () => ({
          kind: "refused",
          reason: "verification_failed",
          detail: "injected refusal",
        }),
      }),
    );
    expect(result.ok).toBe(false);
    if (result.ok || result.refused) throw new Error("expected a non-refused failure");
    expect(result.reason).toBe("stage_failed:heal:heal_refused:auth_required:verification_failed");
    const state = readJson(result.statePath);
    expect(state.status).toBe("failed");
    expect(state.stages.at(-1).stage).toBe("heal");
    expect(state.stages.at(-1).status).toBe("failed");
  }, 120_000);

  it("refuses to learn when re-attack still reproduces the weakness", async () => {
    const api = await startFixture();
    const result = await runAppSecFixtureCampaign(
      options(api, {
        probes: ["auth_required"],
        repoPath: makeTempRepo(),
        reAttackProbe: async (probe) => ({
          probe,
          verdict: "finding",
          summary: "injected: weakness still present",
          exchanges: [],
        }),
      }),
    );
    expect(result.ok).toBe(false);
    if (result.ok || result.refused) throw new Error("expected a non-refused failure");
    expect(result.reason).toContain("reattack_still_vulnerable:auth_required");
    const state = readJson(result.statePath);
    expect(state.status).toBe("failed");
    expect(state.stages.map((record: { stage: string }) => record.stage)).toEqual([
      "find",
      "prove",
      "gate",
      "attack",
      "heal",
      "re-attack",
    ]);

    // The isolated worktree was restored to its base commit, not left patched.
    const heal = readJson(join(result.outputDir, "heal", "proposals.json"));
    const worktree = heal.proposals[0].worktree_path as string;
    expect(readFileSync(join(worktree, RULE_FILE), "utf8")).toContain('seeded("missing_auth")');
    expect(git(["status", "--porcelain"], worktree).trim()).toBe("");
  }, 180_000);

  it("fails offline verification when one byte of a campaign receipt changes", async () => {
    const api = await startFixture();
    const result = await runAppSecFixtureCampaign(
      options(api, { probes: ["auth_required"], repoPath: makeTempRepo() }),
    );
    expect(result.ok).toBe(true);
    if (!result.ok || result.refused) throw new Error("expected a running campaign");

    const receiptsPath = join(result.outputDir, CAMPAIGN_RECEIPTS_FILE);
    const original = readFileSync(receiptsPath, "utf8");
    const marker = '"summary":"1 confirmed findings over 1 probes"';
    expect(original.includes(marker)).toBe(true);
    writeFileSync(receiptsPath, original.replace(marker, '"summary":"2 confirmed findings over 1 probes"'), "utf8");

    const verified = await verifyCampaignArtifact(result.outputDir, { publicKey, now: NOW });
    expect(verified.ok).toBe(false);
    expect(verified.errors.length).toBeGreaterThan(0);
  }, 180_000);

  it("halts on a tight iteration budget after the find stage", async () => {
    const api = await startFixture();
    const result = await runAppSecFixtureCampaign(
      options(api, { budgets: { maxIterations: 2 } }),
    );
    expect(result.ok).toBe(true);
    if (!result.ok || result.refused) throw new Error("expected a running campaign");
    expect(result.status).toBe("halted");
    expect(result.haltReason).toBe("budget_exhausted:iterations");
    expect(result.receipts).toBe(1);
    const state = readJson(join(result.outputDir, CAMPAIGN_STATE_FILE));
    expect(state.status).toBe("halted");
    expect(state.stages[0].stage).toBe("find");
  }, 60_000);

  it("refuses a target that is not in the signed scope", async () => {
    const api = await startFixture();
    const otherScope = signedScopeFor("http://127.0.0.1:1");
    const result = await runAppSecFixtureCampaign(
      options(api, { signedScope: otherScope }),
    );
    expect(result).toMatchObject({ ok: false, refused: true, reason: "target_out_of_scope" });
  });
});

describe("fixture campaign: deterministic learn summary", () => {
  it("produces identical bytes regardless of finding order", () => {
    const a = learnFinding("appsec-auth-required", "auth_required");
    const b = learnFinding("appsec-tenant-boundary", "tenant_boundary");
    const first = renderLearnSummary(
      buildLearnSummary({ campaignId: "campaign-1", findings: [a, b] }),
    );
    const second = renderLearnSummary(
      buildLearnSummary({ campaignId: "campaign-1", findings: [b, a] }),
    );
    expect(second).toBe(first);

    const summary = buildLearnSummary({ campaignId: "campaign-1", findings: [a, b] });
    expect(summary.findings.map((finding) => finding.finding_id)).toEqual([
      "appsec-auth-required",
      "appsec-tenant-boundary",
    ]);
    // Rule ids and case lists are sorted, never in input order.
    expect(summary.findings[0]!.rule.guard_decision.rule_ids).toEqual([
      "scan.appsec.probe.a",
      "scan.appsec.probe.b",
    ]);
    expect(summary.coverage.classes[0]).toMatchObject({
      id: "authorization_bypass",
      status: "covered",
      exercised_cases: ["appsec-fixture:auth_required", "appsec-fixture:tenant_boundary"],
      unclaimed_exercised: [],
    });
    expect(summary.coverage.classes[0]!.claimed_not_exercised).toEqual([
      "appsec-fixture:header_trust",
      "appsec-fixture:token_tamper",
    ]);
  });

  it("refuses to summarize a finding whose re-attack is not clean", () => {
    const finding = learnFinding("appsec-auth-required", "auth_required");
    expect(() =>
      buildLearnSummary({
        campaignId: "campaign-1",
        findings: [{ ...finding, reAttack: { verdict: "finding", summary: "still weak" } }],
      }),
    ).toThrow("learn_reattack_not_clean");
    expect(() =>
      buildLearnSummary({
        campaignId: "campaign-1",
        findings: [
          { ...finding, heal: { ...finding.heal, after_exit_code: 1 } },
        ],
      }),
    ).toThrow("learn_heal_not_verified");
    expect(() =>
      buildLearnSummary({
        campaignId: "campaign-1",
        findings: [
          { ...finding, rule: { ...finding.rule, guard_decision: { ...finding.rule.guard_decision, effect: "ask" } } },
        ],
      }),
    ).toThrow("learn_guard_not_deny");
  });
});
