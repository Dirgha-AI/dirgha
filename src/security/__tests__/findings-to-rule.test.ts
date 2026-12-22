/**
 * Findings → Guard rule proposals: deterministic mapping, stable ids,
 * deny-wins preservation, and the approval-gated, receipted apply path.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { afterEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalApprovalStore } from "../../approvals/store.js";
import type { ApprovalRecord } from "../../approvals/model.js";
import { createGuard } from "../../safety/guard/index.js";
import { BUILTIN_PERMISSION_RULES, loadPermissionRules } from "../../safety/permission-rules.js";
import {
  TrustStore,
  publicKeyRawBytes,
  sha256Hex,
  toPrivateKeyObject,
  toPublicKeyObject,
} from "../../receipts/index.js";
import { scanTextForSecrets } from "../builtin-secret-scanner.js";
import {
  GUARD_RULE_APPLIED_RECEIPT_KIND,
  GUARD_RULE_APPROVED_RECEIPT_KIND,
  applyApprovedRule,
  buildRuleProposalApprovalInput,
  emitRuleReceipt,
  fromAppSecReceipt,
  fromArnikoFinding,
  fromBuiltinSecretFinding,
  isReservedRuleId,
  normalizeFindingHost,
  normalizeFindingPath,
  proposeGuardRule,
  ruleWeakensBuiltinPolicy,
  verifyGuardRuleReceipt,
  type GuardRuleProposal,
  type NormalizedScanFinding,
} from "../findings-to-rule.js";

const T0 = new Date("2026-12-19T12:00:00.000Z");
const KEY_ID = "scan-guard-test-2026";
const seed = Buffer.alloc(32, 0x3c);
const privateKey = toPrivateKeyObject(seed);
const publicKey = toPublicKeyObject(privateKey);

const tempDirs: string[] = [];

function makeTempDir(prefix = "dirgha-scan-guard-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function trust(): TrustStore {
  const store = new TrustStore();
  store.addKey(KEY_ID, publicKeyRawBytes(publicKey));
  return store;
}

const SECRET_FINDING: NormalizedScanFinding = {
  scanner: "dirgha-builtin-secrets",
  ruleId: "builtin-aws-access-key",
  message: "AWS Access Key ID detected (AKIAIO…MPL)",
  severity: "error",
  file: "src/config.ts",
  line: 3,
  state: "present",
};

function proposalFor(finding: NormalizedScanFinding): GuardRuleProposal {
  const result = proposeGuardRule(finding);
  if (!result.ok) throw new Error(`expected a proposal, refused: ${result.reason}`);
  return result.proposal;
}

function makeStore(now: () => Date = () => T0): LocalApprovalStore {
  return new LocalApprovalStore({
    dir: makeTempDir("dirgha-scan-guard-approvals-"),
    now,
    auditWriter: async () => {},
  });
}

async function requestAndApprove(
  store: LocalApprovalStore,
  proposal: GuardRuleProposal,
  opts: { ttlSeconds?: number; now?: Date } = {},
): Promise<ApprovalRecord> {
  const now = opts.now ?? T0;
  const request = buildRuleProposalApprovalInput(proposal, {
    workspaceId: "wsp_test",
    requester: { id: "scan-worker", kind: "agent", label: "Scan worker" },
    ...(opts.ttlSeconds !== undefined ? { ttlSeconds: opts.ttlSeconds } : {}),
  });
  const record = await store.request({ ...request, now });
  await store.stepUp({
    operatorId: "u-approver",
    scope: "action",
    approvalId: record.id,
    confirmation: { source: "flag" },
    now,
  });
  const decided = await store.decide(record.id, {
    decision: "approve",
    decidedBy: "u-approver",
    idempotencyKey: `dec-${record.id}`,
    reason: "reviewed the finding and the scoped rule",
    now,
  });
  if (!decided.ok) throw new Error(`approval failed: ${decided.message}`);
  return decided.record;
}

describe("finding → Guard rule mapping", () => {
  it("is deterministic and independent of object key order", () => {
    const reordered: NormalizedScanFinding = {
      state: "present",
      line: 3,
      file: "src/config.ts",
      severity: "error",
      message: SECRET_FINDING.message,
      ruleId: SECRET_FINDING.ruleId,
      scanner: SECRET_FINDING.scanner,
    };
    const first = proposalFor(SECRET_FINDING);
    const second = proposalFor(reordered);
    expect(second.proposalId).toBe(first.proposalId);
    expect(second.findingDigest).toBe(first.findingDigest);
    expect(second.ruleDigest).toBe(first.ruleDigest);
    expect(second.proposalDigest).toBe(first.proposalDigest);
    expect(second.rule).toEqual(first.rule);
    expect(second.explain).toEqual(first.explain);
    expect(first.proposalId).toMatch(/^scan\.dirgha-builtin-secrets\.builtin-aws-access-key\.[0-9a-f]{12}$/);
  });

  it("keeps the id stable across line moves but not across files", () => {
    const moved = proposalFor({ ...SECRET_FINDING, line: 99 });
    const original = proposalFor(SECRET_FINDING);
    expect(moved.proposalId).toBe(original.proposalId);
    expect(moved.findingDigest).toBe(original.findingDigest);

    const otherFile = proposalFor({ ...SECRET_FINDING, file: "src/other.ts" });
    expect(otherFile.proposalId).not.toBe(original.proposalId);
  });

  it("maps severity to deny/ask and always denies credentials", () => {
    const cases: Array<[NormalizedScanFinding, string]> = [
      [{ ...SECRET_FINDING, severity: "critical" }, "deny"],
      [{ ...SECRET_FINDING, severity: "error" }, "deny"],
      [
        { scanner: "semgrep", ruleId: "CWE-89", message: "SQL injection", severity: "warning", file: "src/db.ts" },
        "ask",
      ],
      // A warning-level credential finding is still a hard deny.
      [
        {
          scanner: "dirgha-builtin-secrets",
          ruleId: "builtin-generic-secret-assignment",
          message: "Hardcoded secret/token assignment detected",
          severity: "warning",
          file: "src/env.ts",
        },
        "deny",
      ],
    ];
    for (const [finding, effect] of cases) {
      const result = proposeGuardRule(finding);
      expect(result.ok).toBe(true);
      if (!result.ok) continue;
      expect(result.proposal.effect).toBe(effect);
      expect(result.proposal.rule.effect).toBe(effect);
    }

    const note = proposeGuardRule({
      scanner: "semgrep",
      ruleId: "CWE-79",
      message: "informational note",
      severity: "note",
      file: "src/view.ts",
    });
    expect(note).toMatchObject({ ok: false, code: "below_threshold" });
  });

  it("refuses non-actionable and unscoped findings instead of widening", () => {
    expect(
      proposeGuardRule({ ...SECRET_FINDING, state: "unreachable" }),
    ).toMatchObject({ ok: false, code: "not_actionable" });
    expect(
      proposeGuardRule({ ...SECRET_FINDING, state: "not_applicable" }),
    ).toMatchObject({ ok: false, code: "not_actionable" });
    expect(
      proposeGuardRule({ scanner: "semgrep", ruleId: "CWE-79", message: "xss", severity: "error" }),
    ).toMatchObject({ ok: false, code: "unscoped_finding" });
    expect(
      proposeGuardRule({ scanner: "", ruleId: "x", message: "", severity: "error", file: "a.ts" }),
    ).toMatchObject({ ok: false, code: "invalid_finding" });
  });

  it("scopes file findings to the exact escaped path with a write action", () => {
    const proposal = proposalFor(SECRET_FINDING);
    expect(proposal.rule.action).toBe("write");
    expect(proposal.rule.resource).toBe("src/config.ts");
    expect(proposal.explain.targetKind).toBe("file");

    expect(normalizeFindingPath("./src\\config.ts")).toEqual({
      ok: true,
      kind: "file",
      value: "src/config.ts",
    });
    // Glob metacharacters that can be expressed literally are escaped.
    expect(normalizeFindingPath("src/a*b?.ts")).toEqual({
      ok: true,
      kind: "file",
      value: "src/a[*]b[?].ts",
    });
    // Metacharacters that cannot are refused, never over-matched.
    for (const unsafe of ["../outside.ts", "/etc/passwd", "C:/Windows/x.ts", "src/[x].ts", "src/{a,b}.ts", ""]) {
      expect(normalizeFindingPath(unsafe).ok).toBe(false);
    }
  });

  it("scopes non-file findings to the exact network host", () => {
    expect(normalizeFindingHost("https://API.example.com:8443/login?q=1")).toEqual({
      ok: true,
      kind: "network",
      value: "api.example.com",
    });
    expect(normalizeFindingHost("*.example.com").ok).toBe(false);
    expect(normalizeFindingHost("[::1]").ok).toBe(false);

    const proposal = proposalFor({
      scanner: "appsec",
      ruleId: "auth_required",
      message: "admin route answered unauthenticated",
      severity: "error",
      target: "http://127.0.0.1:4319",
    });
    expect(proposal.rule.action).toBe("network");
    expect(proposal.rule.resource).toBe("127.0.0.1");
  });

  it("adapts the in-repo finding shapes", () => {
    const secret = scanTextForSecrets(
      `const key = "${["AKIA", "ABCDEFGHIJKLMNOP"].join("")}";`,
      "src/config.ts",
    )[0]!;
    const fromSecret = proposalFor(fromBuiltinSecretFinding(secret));
    expect(fromSecret.effect).toBe("deny");
    expect(fromSecret.rule.resource).toBe("src/config.ts");

    const fromArniko = proposalFor(
      fromArnikoFinding({
        scanner: "semgrep",
        ruleId: "CWE-89",
        message: "SQL injection",
        severity: "error",
        file: "src/db.ts",
        line: 10,
        state: "present",
        stateSupport: { kind: "scanner_output", ref: "semgrep" },
        path: null,
      }),
    );
    expect(fromArniko.effect).toBe("deny");

    const fromAppSec = proposalFor(
      fromAppSecReceipt({
        schema: "dirgha.appsec.receipt/1",
        receiptId: "appsec-receipt:1",
        findingId: "appsec-auth-required",
        probe: "auth_required",
        target: "http://127.0.0.1:4319",
        verdict: "finding",
        evidenceSha256: "sha256:0",
        testSha256: "sha256:1",
        policy: { tool: "appsec_probe", reason: "loopback" },
        issuedAt: T0.toISOString(),
      }),
    );
    expect(fromAppSec.rule.action).toBe("network");
    expect(fromAppSec.rule.resource).toBe("127.0.0.1");
  });

  it("never proposes allow rules or reserved rule ids", () => {
    const proposals = [
      proposalFor(SECRET_FINDING),
      proposalFor({
        scanner: "semgrep",
        ruleId: "CWE-89",
        message: "SQL injection",
        severity: "warning",
        file: "src/db.ts",
      }),
    ];
    for (const proposal of proposals) {
      expect(["deny", "ask"]).toContain(proposal.effect);
      expect(ruleWeakensBuiltinPolicy(proposal.rule)).toBe(false);
      expect(isReservedRuleId(proposal.rule.id)).toBe(false);
    }
    expect(isReservedRuleId("exec-default")).toBe(true);
    expect(isReservedRuleId("guard.default_deny")).toBe(true);
    expect(isReservedRuleId("scan.semgrep.cwe-89.abcdefabcdef")).toBe(false);
  });
});

describe("deny-wins is preserved", () => {
  it("a proposal can never turn a built-in deny into an allow", () => {
    const guard = createGuard({
      cwd: makeTempDir("dirgha-scan-guard-cwd-"),
      homeDir: makeTempDir("dirgha-scan-guard-home-"),
      rules: [proposalFor(SECRET_FINDING).rule],
    });
    // The gateway signing-key deny is absolute, whatever a scan rule says.
    const keys = guard.check({
      tool: "fs_read",
      action: "read",
      target: "data/keys/lokahi_ed25519.key",
    });
    expect(keys.effect).toBe("deny");
    expect(keys.ruleIds).toContain("audit-credential-protected");

    // And the proposal does deny the file it was scoped to.
    const scoped = guard.check({
      tool: "fs_write",
      action: "write",
      target: "src/config.ts",
    });
    expect(scoped.effect).toBe("deny");
  });

  it("loading the applied rules file keeps every built-in rule", () => {
    const home = makeTempDir("dirgha-scan-guard-home-");
    const cwd = makeTempDir("dirgha-scan-guard-cwd-");
    const proposal = proposalFor(SECRET_FINDING);
    mkdirSync(join(home, ".dirgha"), { recursive: true });
    writeFileSync(
      join(home, ".dirgha", "permissions.json"),
      `${JSON.stringify([toRawRule(proposal)], null, 2)}\n`,
      "utf8",
    );
    const loaded = loadPermissionRules({ cwd, homeDir: home });
    expect(loaded.failClosed).toBe(false);
    expect(loaded.counts.builtin).toBe(BUILTIN_PERMISSION_RULES.length);
    expect(loaded.rules.map((rule) => rule.id)).toContain(proposal.rule.id);
  });
});

function toRawRule(proposal: GuardRuleProposal): Record<string, unknown> {
  return {
    id: proposal.rule.id,
    action: proposal.rule.action,
    resource: proposal.rule.resource,
    effect: proposal.rule.effect,
    reason: proposal.rule.reason,
  };
}

describe("approval-gated apply", () => {
  it("cannot apply without an approval", async () => {
    const store = makeStore();
    const proposal = proposalFor(SECRET_FINDING);
    const rulesFile = join(makeTempDir("dirgha-scan-guard-rules-"), "permissions.json");
    const request = buildRuleProposalApprovalInput(proposal, {
      workspaceId: "wsp_test",
      requester: { id: "scan-worker", kind: "agent" },
    });
    const pending = await store.request({ ...request, now: T0 });

    const result = await applyApprovedRule({
      proposal,
      approvalId: pending.id,
      store,
      rulesFile,
      now: T0,
    });
    expect(result).toMatchObject({ ok: false, code: "approval_pending" });
    expect(() => readFileSync(rulesFile, "utf8")).toThrow();
  });

  it("cannot apply a denied approval", async () => {
    const store = makeStore();
    const proposal = proposalFor(SECRET_FINDING);
    const request = buildRuleProposalApprovalInput(proposal, {
      workspaceId: "wsp_test",
      requester: { id: "scan-worker", kind: "agent" },
    });
    const pending = await store.request({ ...request, now: T0 });
    const denied = await store.decide(pending.id, {
      decision: "deny",
      decidedBy: "u-approver",
      idempotencyKey: "deny-1",
      now: T0,
    });
    expect(denied.ok).toBe(true);

    const result = await applyApprovedRule({
      proposal,
      approvalId: pending.id,
      store,
      rulesFile: join(makeTempDir("dirgha-scan-guard-rules-"), "permissions.json"),
      now: T0,
    });
    expect(result).toMatchObject({ ok: false, code: "approval_denied" });
  });

  it("cannot apply an approval past its TTL", async () => {
    const store = makeStore();
    const proposal = proposalFor(SECRET_FINDING);
    const approval = await requestAndApprove(store, proposal, { ttlSeconds: 60 });
    const later = new Date(T0.getTime() + 120_000);

    const result = await applyApprovedRule({
      proposal,
      approvalId: approval.id,
      store,
      rulesFile: join(makeTempDir("dirgha-scan-guard-rules-"), "permissions.json"),
      now: later,
    });
    expect(result).toMatchObject({ ok: false, code: "approval_expired" });
  });

  it("binds the approval to the exact proposal digest", async () => {
    const store = makeStore();
    const proposal = proposalFor(SECRET_FINDING);
    const other = proposalFor({ ...SECRET_FINDING, file: "src/other.ts" });
    const approval = await requestAndApprove(store, proposal);

    const wrongTarget = await applyApprovedRule({
      proposal: other,
      approvalId: approval.id,
      store,
      rulesFile: join(makeTempDir("dirgha-scan-guard-rules-"), "permissions.json"),
      now: T0,
    });
    expect(wrongTarget).toMatchObject({ ok: false, code: "approval_target_mismatch" });

    const digestOnly = {
      get: async (): Promise<ApprovalRecord | null> => ({
        ...approval,
        action: { ...approval.action, target: other.proposalId, inputDigest: "0".repeat(64) },
      }),
    };
    const wrongDigest = await applyApprovedRule({
      proposal: other,
      approvalId: approval.id,
      store: digestOnly,
      rulesFile: join(makeTempDir("dirgha-scan-guard-rules-"), "permissions.json"),
      now: T0,
    });
    expect(wrongDigest).toMatchObject({ ok: false, code: "approval_digest_mismatch" });
  });

  it("rejects a tampered proposal even with a valid approval", async () => {
    const store = makeStore();
    const proposal = proposalFor(SECRET_FINDING);
    const approval = await requestAndApprove(store, proposal);
    const tampered: GuardRuleProposal = {
      ...proposal,
      effect: "ask",
      rule: { ...proposal.rule, effect: "ask" },
    };

    const result = await applyApprovedRule({
      proposal: tampered,
      approvalId: approval.id,
      store,
      rulesFile: join(makeTempDir("dirgha-scan-guard-rules-"), "permissions.json"),
      now: T0,
    });
    expect(result).toMatchObject({ ok: false, code: "proposal_tampered" });
  });

  it("applies an approved rule, receipts it and is idempotent", async () => {
    const store = makeStore();
    const proposal = proposalFor(SECRET_FINDING);
    const approval = await requestAndApprove(store, proposal);
    const rulesFile = join(makeTempDir("dirgha-scan-guard-rules-"), "permissions.json");

    const result = await applyApprovedRule({
      proposal,
      approvalId: approval.id,
      store,
      rulesFile,
      signer: { keyId: KEY_ID, privateKey },
      issuance: { issuedAt: T0.toISOString() },
      now: T0,
    });
    expect(result).toMatchObject({ ok: true, applied: true, idempotent: false });
    if (!result.ok || !result.receipts) throw new Error("expected receipts");
    expect(result.receipts.approval.kind).toBe(GUARD_RULE_APPROVED_RECEIPT_KIND);
    expect(result.receipts.applied.kind).toBe(GUARD_RULE_APPLIED_RECEIPT_KIND);

    const stored = JSON.parse(readFileSync(rulesFile, "utf8")) as unknown[];
    expect(stored).toEqual([toRawRule(proposal)]);

    const applied = {
      applied: true,
      rulesFileSha256Before: null,
      rulesFileSha256After: result.receipts.applied.payload.rules_file_sha256_after as string,
    };
    expect(
      verifyGuardRuleReceipt(result.receipts.approval, {
        keyResolver: trust().resolver(),
        proposal,
        approval,
      }),
    ).toMatchObject({ ok: true, reason: "ok", trust: "ed25519-verified", state: "verified" });
    expect(
      verifyGuardRuleReceipt(result.receipts.applied, {
        keyResolver: trust().resolver(),
        proposal,
        approval,
        applied,
      }),
    ).toMatchObject({ ok: true, reason: "ok", trust: "ed25519-verified", state: "verified" });

    // The receipt does not verify against a different proposal.
    const other = proposalFor({ ...SECRET_FINDING, file: "src/other.ts" });
    expect(
      verifyGuardRuleReceipt(result.receipts.applied, {
        keyResolver: trust().resolver(),
        proposal: other,
        approval,
        applied,
      }),
    ).toMatchObject({ ok: false, reason: "expected_mismatch" });

    // Idempotent replay: no duplicate rule, no second application receipt.
    const replay = await applyApprovedRule({
      proposal,
      approvalId: approval.id,
      store,
      rulesFile,
      signer: { keyId: KEY_ID, privateKey },
      now: T0,
    });
    expect(replay).toMatchObject({ ok: true, applied: false, idempotent: true, receipts: null });
    expect(JSON.parse(readFileSync(rulesFile, "utf8"))).toEqual(stored);
    expect(await store.verify()).toMatchObject({ valid: true });
  });

  it("fails closed on unreadable, malformed or conflicting rules files", async () => {
    const store = makeStore();
    const proposal = proposalFor(SECRET_FINDING);
    const approval = await requestAndApprove(store, proposal);

    // A directory where the rules file should be: read fails, nothing is written.
    const asDirectory = makeTempDir("dirgha-scan-guard-rules-dir-");
    expect(
      await applyApprovedRule({ proposal, approvalId: approval.id, store, rulesFile: asDirectory, now: T0 }),
    ).toMatchObject({ ok: false, code: "rules_file_invalid" });

    // Malformed JSON fails closed rather than being overwritten.
    const malformed = join(makeTempDir("dirgha-scan-guard-rules-"), "permissions.json");
    writeFileSync(malformed, "{not json", "utf8");
    expect(
      await applyApprovedRule({ proposal, approvalId: approval.id, store, rulesFile: malformed, now: T0 }),
    ).toMatchObject({ ok: false, code: "rules_file_invalid" });
    expect(readFileSync(malformed, "utf8")).toBe("{not json");

    // Same id, different content: a conflict, never a silent replacement.
    const conflicting = join(makeTempDir("dirgha-scan-guard-rules-"), "permissions.json");
    writeFileSync(
      conflicting,
      JSON.stringify([
        {
          id: proposal.rule.id,
          action: "write",
          resource: "**",
          effect: "allow",
          reason: "pre-seeded conflicting rule",
        },
      ]),
      "utf8",
    );
    expect(
      await applyApprovedRule({ proposal, approvalId: approval.id, store, rulesFile: conflicting, now: T0 }),
    ).toMatchObject({ ok: false, code: "rule_id_conflict" });

    // Write failure fails closed: a directory squats on the temp path, so the
    // write throws after the rules file was read and validated.
    const blockedDir = makeTempDir("dirgha-scan-guard-blocked-");
    const blockedRules = join(blockedDir, "permissions.json");
    writeFileSync(blockedRules, "[]\n", "utf8");
    const tmpPath = `${blockedRules}.${process.pid}.${sha256Hex(String(T0.getTime())).slice(0, 8)}.tmp`;
    mkdirSync(tmpPath);
    expect(
      await applyApprovedRule({
        proposal,
        approvalId: approval.id,
        store,
        rulesFile: blockedRules,
        now: T0,
      }),
    ).toMatchObject({ ok: false, code: "apply_failed" });
    expect(readFileSync(blockedRules, "utf8")).toBe("[]\n");
  });

  it("preserves an object-shaped rules file and its extra keys", async () => {
    const store = makeStore();
    const proposal = proposalFor(SECRET_FINDING);
    const approval = await requestAndApprove(store, proposal);
    const rulesFile = join(makeTempDir("dirgha-scan-guard-rules-"), "permissions.json");
    writeFileSync(
      rulesFile,
      `${JSON.stringify({ version: 1, note: "local overrides", rules: [] }, null, 2)}\n`,
      "utf8",
    );

    const result = await applyApprovedRule({
      proposal,
      approvalId: approval.id,
      store,
      rulesFile,
      now: T0,
    });
    expect(result).toMatchObject({ ok: true, applied: true });
    const stored = JSON.parse(readFileSync(rulesFile, "utf8")) as {
      version: number;
      note: string;
      rules: unknown[];
    };
    expect(stored.version).toBe(1);
    expect(stored.note).toBe("local overrides");
    expect(stored.rules).toEqual([toRawRule(proposal)]);
  });

  it("emits deterministic payloads and fails closed when receipts cannot be signed", async () => {
    const proposal = proposalFor(SECRET_FINDING);
    const store = makeStore();
    const approval = await requestAndApprove(store, proposal);
    const payload = {
      proposal_id: proposal.proposalId,
      proposal_digest: proposal.proposalDigest,
    };
    const first = emitRuleReceipt(payload, { keyId: KEY_ID, privateKey }, GUARD_RULE_APPROVED_RECEIPT_KIND, {
      issuedAt: "2026-12-19T12:00:00.000Z",
      nonce: "nonce-deterministic-1",
    });
    const second = emitRuleReceipt(payload, { keyId: KEY_ID, privateKey }, GUARD_RULE_APPROVED_RECEIPT_KIND, {
      issuedAt: "2027-01-01T00:00:00.000Z",
      nonce: "nonce-deterministic-2",
    });
    expect(second.payload).toEqual(first.payload);
    expect(second.payload_sha256).toBe(first.payload_sha256);
    expect(second.signature).not.toBe(first.signature);

    const rulesFile = join(makeTempDir("dirgha-scan-guard-rules-"), "permissions.json");
    const failed = await applyApprovedRule({
      proposal,
      approvalId: approval.id,
      store,
      rulesFile,
      signer: { keyId: KEY_ID, privateKey: "not-a-key" },
      now: T0,
    });
    expect(failed).toMatchObject({ ok: false, code: "receipt_failed" });
    expect(() => readFileSync(rulesFile, "utf8")).toThrow();
  });
});
