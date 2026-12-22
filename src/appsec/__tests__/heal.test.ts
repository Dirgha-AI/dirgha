/**
 * AppSec heal proposal tests: a proposal is drafted in an isolated git
 * worktree, the regression test must flip from failing to passing, applying
 * requires a digest-bound approval, push is impossible, receipts verify
 * offline, and every error path fails closed.
 */

import { execFileSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import {
  existsSync,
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
import {
  APPSEC_HEAL_APPROVAL_ACTION,
  APPSEC_HEAL_APPROVAL_TOOL,
  APPSEC_HEAL_FIX_RULES,
  APPSEC_HEAL_PROPOSAL_SCHEMA,
  APPSEC_HEAL_PUSH_REFUSAL,
  HEAL_APPLIED_RECEIPT_KIND,
  HEAL_PROPOSED_RECEIPT_KIND,
  applyApprovedHeal,
  buildHealApprovalInput,
  buildHealProposedReceiptPayload,
  computeFindingDigest,
  emitHealReceipt,
  isHealGitCommandAllowed,
  matchHealRule,
  proposeHeal,
  proposalDigestOf,
  pushHeal,
  runAppSecProbes,
  startFixtureApi,
  verifyHealReceipt,
  type FixtureApi,
  type HealFindingInput,
  type HealProposal,
  type HealReceiptSigner,
  type ProbeId,
} from "../index.js";
import { buildReceipt } from "../report.js";
import { LocalApprovalStore } from "../../approvals/store.js";
import { sha256Hex } from "../../evidence/canonical.js";

const FIXTURE_SOURCE = fileURLToPath(new URL("../fixture-api.ts", import.meta.url));
const RULE_FILE = "src/appsec/fixture-api.ts";
const T0 = new Date("2026-12-22T10:00:00.000Z");

const { privateKey, publicKey } = generateKeyPairSync("ed25519");
const otherKeys = generateKeyPairSync("ed25519");
const signer: HealReceiptSigner = { keyId: "dirgha-test-heal-key", privateKey };
const issuance = { issuedAt: "2026-12-22T10:00:00.000Z", nonce: "0123456789abcdef" };

const fixtures: FixtureApi[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
  for (const api of fixtures.splice(0)) await api.close();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix = "dirgha-heal-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function startFixture(): Promise<FixtureApi> {
  const api = await startFixtureApi();
  fixtures.push(api);
  return api;
}

function git(args: string[], cwd: string): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" });
}

function makeTempRepo(fixtureSource?: string): string {
  const repo = tempDir("dirgha-heal-repo-");
  mkdirSync(join(repo, "src", "appsec"), { recursive: true });
  writeFileSync(
    join(repo, RULE_FILE),
    fixtureSource ?? readFileSync(FIXTURE_SOURCE, "utf8"),
    "utf8",
  );
  writeFileSync(join(repo, "package.json"), `${JSON.stringify({ type: "module" })}\n`);
  git(["init", "-q"], repo);
  git(["config", "user.email", "heal@example.test"], repo);
  git(["config", "user.name", "Heal Fixture"], repo);
  git(["config", "commit.gpgsign", "false"], repo);
  git(["add", "."], repo);
  git(["commit", "-q", "-m", "fixture: seed vulnerable app"], repo);
  return repo;
}

async function makeFinding(
  probe: ProbeId,
  api: FixtureApi,
  outputDir: string,
): Promise<HealFindingInput> {
  const result = await runAppSecProbes({ target: api.url, outputDir, probes: [probe] });
  if (!result.ok || result.refused) throw new Error(`probe run failed for ${probe}`);
  const finding = result.findings[0];
  if (!finding) throw new Error(`no finding for ${probe}`);
  return {
    findingId: finding.findingId,
    probe: finding.probe,
    target: result.target,
    evidenceSha256: finding.evidenceSha256,
    testSha256: finding.testSha256,
    receipt: finding.receipt,
    regressionTestPath: finding.paths.testPath,
  };
}

/** Rebuild a finding whose regression test is replaced by arbitrary bytes. */
function syntheticFinding(
  base: HealFindingInput,
  testSource: string,
  testPath: string,
): HealFindingInput {
  const testSha256 = `sha256:${sha256Hex(testSource)}`;
  const receipt = buildReceipt({
    probe: base.probe,
    origin: base.target,
    evidenceSha256: base.evidenceSha256,
    testSha256,
    policyReason: base.receipt.policy.reason,
    issuedAt: base.receipt.issuedAt,
  });
  return { ...base, testSha256, receipt, regressionTestPath: testPath };
}

function writeTestFile(source: string): string {
  const path = join(tempDir("dirgha-heal-test-"), "regression.test.mjs");
  writeFileSync(path, source, "utf8");
  return path;
}

function makeApprovalStore(): LocalApprovalStore {
  return new LocalApprovalStore({
    dir: tempDir("dirgha-heal-approvals-"),
    now: () => T0,
    auditWriter: async () => undefined,
  });
}

/** Record a real action-bound local step-up, then approve at T0. */
async function approveWithStepUp(store: LocalApprovalStore, approvalId: string): Promise<void> {
  await store.stepUp({
    operatorId: "reviewer@example.test",
    scope: "action",
    approvalId,
    confirmation: { source: "flag" },
    now: T0,
  });
  const decided = await store.decide(approvalId, {
    decision: "approve",
    decidedBy: "reviewer@example.test",
    now: T0,
  });
  expect(decided.ok).toBe(true);
}

function fakeProposal(): HealProposal {
  const patch = "diff --git a/x b/x\n--- a/x\n+++ b/x\n";
  const proposal: HealProposal = {
    schemaVersion: 1,
    kind: APPSEC_HEAL_PROPOSAL_SCHEMA,
    id: "appsec-heal-fixture-missing-auth-deadbeefcafe-000000",
    ruleId: "fixture-missing-auth",
    findingId: "appsec-auth-required",
    findingDigest: "a".repeat(64),
    probe: "auth_required",
    title: "Require a bearer token on the admin route",
    body: "draft",
    repoRoot: "/repo",
    branch: "appsec-heal/fixture-missing-auth-deadbeef",
    baseCommit: "b".repeat(40),
    worktreePath: "/repo-worktree",
    changedFiles: [RULE_FILE],
    patch,
    patchSha256: sha256Hex(patch),
    verification: {
      status: "passed",
      before: { command: "node --test t.mjs", exitCode: 1, output: "fail" },
      after: { command: "node --test t.mjs", exitCode: 0, output: "pass" },
    },
    state: "draft_awaiting_approval",
    push: { allowed: false, reason: APPSEC_HEAL_PUSH_REFUSAL },
    proposalDigest: "",
    receipt: null,
  };
  proposal.proposalDigest = proposalDigestOf(proposal);
  return proposal;
}

describe("AppSec heal proposals", () => {
  it("drafts in an isolated worktree, gates apply on a digest-bound approval, and never pushes", async () => {
    const api = await startFixture();
    const finding = await makeFinding("auth_required", api, tempDir("dirgha-heal-out-"));
    const repo = makeTempRepo();
    const worktreeRoot = tempDir("dirgha-heal-wt-");
    const auditFile = join(tempDir("dirgha-heal-audit-"), "audit.jsonl");

    const result = await proposeHeal(finding, {
      repoPath: repo,
      worktreeRoot,
      signer,
      issuance,
      auditFile,
      now: T0,
    });
    expect(result.kind).toBe("proposal");
    if (result.kind !== "proposal") throw new Error(`proposal refused: ${result.detail}`);
    const proposal = result.proposal;

    // The proposal is verified, bound to the finding and patch, and unapproved.
    expect(proposal.kind).toBe(APPSEC_HEAL_PROPOSAL_SCHEMA);
    expect(proposal.state).toBe("draft_awaiting_approval");
    expect(proposal.verification.status).toBe("passed");
    expect(proposal.verification.before.exitCode).not.toBe(0);
    expect(proposal.verification.after.exitCode).toBe(0);
    expect(proposal.changedFiles).toEqual([RULE_FILE]);
    expect(proposal.patchSha256).toBe(sha256Hex(proposal.patch));
    expect(proposal.findingDigest).toBe(computeFindingDigest(finding));
    expect(proposal.proposalDigest).toBe(proposalDigestOf(proposal));
    expect(proposal.push).toEqual({ allowed: false, reason: APPSEC_HEAL_PUSH_REFUSAL });

    // Isolated worktree: the caller's tree is untouched and the staged tree is clean.
    expect(existsSync(proposal.worktreePath)).toBe(true);
    expect(proposal.worktreePath.startsWith(worktreeRoot)).toBe(true);
    expect(proposal.worktreePath).not.toBe(repo);
    expect(readFileSync(join(repo, RULE_FILE), "utf8")).toContain('seeded("missing_auth")');
    expect(git(["status", "--porcelain"], proposal.worktreePath).trim()).toBe("");
    expect(git(["rev-parse", "HEAD"], proposal.worktreePath).trim()).toBe(proposal.baseCommit);

    // heal.proposed receipt verifies offline and is bound to the proposal.
    expect(proposal.receipt).not.toBeNull();
    if (!proposal.receipt) throw new Error("missing heal.proposed receipt");
    expect(proposal.receipt.kind).toBe(HEAL_PROPOSED_RECEIPT_KIND);
    expect(proposal.receipt.payload).toEqual(buildHealProposedReceiptPayload(proposal));
    expect(verifyHealReceipt(proposal.receipt, { publicKey, proposal })).toMatchObject({
      ok: true,
      state: "verified",
    });
    expect(
      verifyHealReceipt(proposal.receipt, {
        publicKey: otherKeys.publicKey,
        proposal,
      }).ok,
    ).toBe(false);
    expect(
      verifyHealReceipt(proposal.receipt, {
        publicKey,
        proposal: { ...proposal, patchSha256: "0".repeat(64) },
      }).ok,
    ).toBe(false);

    // Approval requests are bound to the proposal id and its digest.
    const store = makeApprovalStore();
    const approvalInput = buildHealApprovalInput(proposal, {
      workspaceId: "ws-redteam",
      requester: { id: "redteam-heal", kind: "agent" },
    });
    expect(approvalInput.action).toMatchObject({
      tool: APPSEC_HEAL_APPROVAL_TOOL,
      action: APPSEC_HEAL_APPROVAL_ACTION,
      target: proposal.id,
      inputDigest: proposal.proposalDigest,
    });
    const request = await store.request(approvalInput);

    // Apply refuses: missing, pending, wrong digest, tampered proposal.
    expect(
      await applyApprovedHeal(proposal, {
        store,
        approvalId: "apr_missing",
        signer,
        issuance,
      }),
    ).toMatchObject({ ok: false, code: "approval_not_found" });
    expect(
      await applyApprovedHeal(proposal, {
        store,
        approvalId: request.id,
        signer,
        issuance,
        auditFile,
      }),
    ).toMatchObject({ ok: false, code: "approval_pending" });

    const wrongDigestRequest = await store.request({
      ...approvalInput,
      action: { ...approvalInput.action, inputDigest: "0".repeat(64) },
    });
    await approveWithStepUp(store, wrongDigestRequest.id);
    expect(
      await applyApprovedHeal(proposal, {
        store,
        approvalId: wrongDigestRequest.id,
        signer,
        issuance,
        now: T0,
      }),
    ).toMatchObject({ ok: false, code: "approval_digest_mismatch" });

    const tampered = { ...proposal, patchSha256: "0".repeat(64) };
    expect(
      await applyApprovedHeal(tampered, { store, approvalId: request.id, signer, issuance, now: T0 }),
    ).toMatchObject({ ok: false, code: "proposal_tampered" });
    expect(
      await applyApprovedHeal(
        { ...proposal, patch: `${proposal.patch}\n` },
        { store, approvalId: request.id, signer, issuance, now: T0 },
      ),
    ).toMatchObject({ ok: false, code: "patch_integrity_failed" });

    // Even with a matching approval, apply never targets the caller's tree.
    const selfTarget: HealProposal = { ...proposal, worktreePath: repo };
    selfTarget.proposalDigest = proposalDigestOf(selfTarget);
    const selfRequest = await store.request(
      buildHealApprovalInput(selfTarget, {
        workspaceId: "ws-redteam",
        requester: { id: "redteam-heal", kind: "agent" },
      }),
    );
    await approveWithStepUp(store, selfRequest.id);
    expect(
      await applyApprovedHeal(selfTarget, {
        store,
        approvalId: selfRequest.id,
        signer,
        issuance,
        now: T0,
      }),
    ).toMatchObject({ ok: false, code: "worktree_mismatch" });

    // A receipt signing failure refuses without staging the patch.
    await approveWithStepUp(store, request.id);
    expect(
      await applyApprovedHeal(proposal, {
        store,
        approvalId: request.id,
        signer: { keyId: "bad", privateKey: "not-a-key" },
        issuance,
        now: T0,
      }),
    ).toMatchObject({ ok: false, code: "receipt_failed" });
    expect(readFileSync(join(proposal.worktreePath, RULE_FILE), "utf8")).toContain(
      'seeded("missing_auth")',
    );

    // Approved apply stages the patch in the worktree only.
    const applied = await applyApprovedHeal(proposal, {
      store,
      approvalId: request.id,
      signer,
      issuance,
      auditFile,
      now: T0,
    });
    expect(applied.ok).toBe(true);
    if (!applied.ok) throw new Error(`apply refused: ${applied.code} ${applied.reason}`);
    expect(applied.worktreePath).toBe(proposal.worktreePath);
    expect(readFileSync(join(proposal.worktreePath, RULE_FILE), "utf8")).toContain(
      "if (!hasAuthorizationHeader(req))",
    );
    expect(readFileSync(join(repo, RULE_FILE), "utf8")).toContain('seeded("missing_auth")');
    if (!applied.receipt) throw new Error("missing heal.applied receipt");
    expect(applied.receipt.kind).toBe(HEAL_APPLIED_RECEIPT_KIND);
    const approvalRecord = await store.get(request.id);
    if (!approvalRecord) throw new Error("approval vanished");
    expect(
      verifyHealReceipt(applied.receipt, { publicKey, proposal, approval: approvalRecord }),
    ).toMatchObject({ ok: true, state: "verified" });

    // Re-applying the same patch is refused.
    expect(
      await applyApprovedHeal(proposal, {
        store,
        approvalId: request.id,
        signer,
        issuance,
        now: T0,
      }),
    ).toMatchObject({ ok: false, code: "git_apply_check_failed" });

    // Push is impossible by construction.
    expect(isHealGitCommandAllowed(["push", "origin", "main"])).toBe(false);
    expect(isHealGitCommandAllowed(["apply", "-"])).toBe(true);
    expect(isHealGitCommandAllowed([])).toBe(false);
    expect(pushHeal().pushed).toBe(false);

    // Audit trail records propose, refusals, and apply.
    const auditLines = readFileSync(auditFile, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { kind: string; pushed?: boolean });
    expect(auditLines.some((line) => line.kind === "appsec_heal.proposed")).toBe(true);
    expect(auditLines.some((line) => line.kind === "appsec_heal.apply_refused")).toBe(true);
    expect(auditLines.find((line) => line.kind === "appsec_heal.applied")?.pushed).toBe(false);
  }, 120_000);

  it("proves the regression-test flip for every fixture fix rule", async () => {
    const api = await startFixture();
    const repo = makeTempRepo();
    const worktreeRoot = tempDir("dirgha-heal-wt-all-");

    for (const rule of APPSEC_HEAL_FIX_RULES) {
      const finding = await makeFinding(rule.probe, api, tempDir("dirgha-heal-out-"));
      const result = await proposeHeal(finding, {
        repoPath: repo,
        worktreeRoot,
        signer,
        issuance,
      });
      expect(result.kind, `probe ${rule.probe}`).toBe("proposal");
      if (result.kind !== "proposal") {
        throw new Error(`probe ${rule.probe} refused: ${result.detail}`);
      }
      const proposal = result.proposal;
      expect(proposal.ruleId, `probe ${rule.probe}`).toBe(rule.id);
      expect(proposal.verification.before.exitCode, `probe ${rule.probe}`).not.toBe(0);
      expect(proposal.verification.after.exitCode, `probe ${rule.probe}`).toBe(0);
      expect(proposal.patch, `probe ${rule.probe}`).toContain(
        rule.edits[0]!.replacement.split("\n")[0]!,
      );
      expect(matchHealRule(rule.probe)?.id).toBe(rule.id);
    }
  }, 180_000);

  it("refuses a heal when the regression test does not flip", async () => {
    const api = await startFixture();
    const finding = await makeFinding("auth_required", api, tempDir("dirgha-heal-out-"));
    const repo = makeTempRepo();

    const alwaysPass = [
      'import { test } from "node:test";',
      'import assert from "node:assert/strict";',
      'test("always passes", () => { assert.ok(true); });',
      "",
    ].join("\n");
    const passResult = await proposeHeal(
      syntheticFinding(finding, alwaysPass, writeTestFile(alwaysPass)),
      { repoPath: repo, worktreeRoot: tempDir("dirgha-heal-wt-"), signer, issuance },
    );
    expect(passResult.kind).toBe("refused");
    if (passResult.kind !== "refused") throw new Error("expected refusal");
    expect(passResult.reason).toBe("verification_failed");
    expect(passResult.detail).toContain("passed before the patch");

    const alwaysFail = [
      'import { test } from "node:test";',
      'import assert from "node:assert/strict";',
      'test("always fails", () => { assert.equal(1, 2); });',
      "",
    ].join("\n");
    const failResult = await proposeHeal(
      syntheticFinding(finding, alwaysFail, writeTestFile(alwaysFail)),
      { repoPath: repo, worktreeRoot: tempDir("dirgha-heal-wt-"), signer, issuance },
    );
    expect(failResult.kind).toBe("refused");
    if (failResult.kind !== "refused") throw new Error("expected refusal");
    expect(failResult.reason).toBe("verification_failed");
    expect(failResult.detail).toContain("still fails after the patch");
  }, 120_000);

  it("fails closed on git, rule, test-hash, and receipt errors", async () => {
    const api = await startFixture();
    const finding = await makeFinding("auth_required", api, tempDir("dirgha-heal-out-"));
    const worktreeRoot = tempDir("dirgha-heal-wt-");

    const notGit = await proposeHeal(finding, {
      repoPath: tempDir("dirgha-heal-norepo-"),
      worktreeRoot,
      signer,
      issuance,
    });
    expect(notGit).toMatchObject({ kind: "refused", reason: "git_error" });

    const driftedSource = readFileSync(FIXTURE_SOURCE, "utf8").replace(
      'seeded("missing_auth") && ',
      "",
    );
    const driftedRepo = makeTempRepo(driftedSource);
    const noPattern = await proposeHeal(finding, {
      repoPath: driftedRepo,
      worktreeRoot,
      signer,
      issuance,
    });
    expect(noPattern).toMatchObject({ kind: "refused", reason: "rule_pattern_mismatch" });

    const realTest = readFileSync(finding.regressionTestPath, "utf8");
    const changedTest = writeTestFile(`${realTest}\n// changed\n`);
    const mismatch = await proposeHeal(
      { ...finding, regressionTestPath: changedTest },
      { repoPath: makeTempRepo(), worktreeRoot, signer, issuance },
    );
    expect(mismatch).toMatchObject({ kind: "refused", reason: "regression_test_mismatch" });

    const receiptFailure = await proposeHeal(finding, {
      repoPath: makeTempRepo(),
      worktreeRoot,
      signer: { keyId: "bad", privateKey: "not-a-key" },
      issuance,
    });
    expect(receiptFailure).toMatchObject({ kind: "refused", reason: "receipt_failed" });
  }, 180_000);

  it("emits deterministic heal receipts that verify offline", () => {
    const proposal = fakeProposal();
    const payload = buildHealProposedReceiptPayload(proposal);
    expect(buildHealProposedReceiptPayload(fakeProposal())).toEqual(payload);

    const first = emitHealReceipt(payload, signer, HEAL_PROPOSED_RECEIPT_KIND, issuance);
    const second = emitHealReceipt(payload, signer, HEAL_PROPOSED_RECEIPT_KIND, issuance);
    expect(first).toEqual(second);
    expect(first.kind).toBe(HEAL_PROPOSED_RECEIPT_KIND);
    expect(verifyHealReceipt(first, { publicKey, proposal })).toMatchObject({
      ok: true,
      state: "verified",
    });
    expect(verifyHealReceipt(first, { publicKey })).toMatchObject({ ok: true });
    expect(verifyHealReceipt(first, { publicKey: otherKeys.publicKey }).ok).toBe(false);

    const wrongKind = emitHealReceipt(payload, signer, "other.kind", issuance);
    expect(verifyHealReceipt(wrongKind, { publicKey }).ok).toBe(false);
  });
});
