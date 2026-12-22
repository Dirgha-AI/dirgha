/**
 * `dirgha scan propose` / `dirgha scan apply` CLI tests.
 *
 * Covers: stable ids/digests for the same input, propose never writing a
 * permissions file, apply failing closed without an approval (missing and
 * pending), an approved apply writing atomically with offline-verifiable
 * receipts, and a tampered proposal being refused.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { scanSubcommand } from "../scan.js";
import { createLocalApprovalStore } from "../../../approvals/store.js";
import { buildRuleProposalApprovalInput } from "../../../security/findings-to-rule.js";
import type { ApprovalRecord } from "../../../approvals/model.js";
import {
  TrustStore,
  publicKeyRawBytes,
  toPrivateKeyObject,
  toPublicKeyObject,
} from "../../../receipts/index.js";
import { verifyGuardRuleReceipt } from "../../../security/findings-to-rule.js";

const tempDirs: string[] = [];

function makeTempDir(prefix = "dirgha-scan-cli-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function capture() {
  const out: string[] = [];
  const err: string[] = [];
  const so = vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
    out.push(String(chunk));
    return true;
  });
  const se = vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
    err.push(String(chunk));
    return true;
  });
  return {
    out: () => out.join(""),
    err: () => err.join(""),
    restore() {
      so.mockRestore();
      se.mockRestore();
    },
  };
}

async function run(args: string[], cwd: string): Promise<{
  code: number;
  out: string;
  err: string;
}> {
  const cap = capture();
  try {
    const code = await scanSubcommand.run(args, { cwd });
    return { code, out: cap.out(), err: cap.err() };
  } finally {
    cap.restore();
  }
}

const SCAN_REPORT = {
  targetDir: "fixture",
  results: [
    {
      scanner: "dirgha-builtin-secrets",
      status: "executed",
      findings: [
        {
          scanner: "dirgha-builtin-secrets",
          ruleId: "builtin-aws-access-key",
          message: "AWS Access Key ID detected (AKIAIO…MPL)",
          severity: "error",
          file: "src/config.ts",
          line: 3,
        },
        {
          scanner: "dirgha-builtin-secrets",
          ruleId: "builtin-slack-token",
          message: "Slack token detected (xoxb-…)",
          severity: "warning",
          file: "src/notify.ts",
          line: 10,
        },
      ],
    },
  ],
};

const APPSEC_RECEIPT = {
  schema: "dirgha.appsec.receipt/1",
  receiptId: "rcpt-1",
  findingId: "appsec-ssrf-metadata",
  probe: "ssrf_metadata",
  target: "https://api.example.test/v1",
  verdict: "finding",
  evidenceSha256: "a".repeat(64),
  testSha256: "b".repeat(64),
  policy: { tool: "appsec", reason: "authorized target" },
  issuedAt: "2026-12-19T12:00:00.000Z",
};

const originalIdentityDir = process.env.DIRGHA_IDENTITY_DIR;

function installIdentityKey(): { trust: TrustStore; seed: Buffer } {
  const dir = makeTempDir("dirgha-scan-identity-");
  process.env.DIRGHA_IDENTITY_DIR = dir;
  const seed = Buffer.alloc(32, 0x44);
  const privateKey = toPrivateKeyObject(seed);
  const publicKey = toPublicKeyObject(privateKey);
  writeFileSync(
    join(dir, "private-keys.json"),
    JSON.stringify({
      schema: "dirgha.identity.private-keys/v1",
      keys: {
        "scan-cli-test": {
          private_key: seed.toString("base64"),
          created_at: "2026-12-19T00:00:00Z",
        },
      },
    }),
    "utf8",
  );
  writeFileSync(
    join(dir, "trust-store.json"),
    JSON.stringify({
      schema: "dirgha.trust-store/v1",
      keys: [
        {
          key_id: "scan-cli-test",
          algorithm: "Ed25519",
          public_key: publicKeyRawBytes(publicKey).toString("base64"),
          status: "active",
        },
      ],
    }),
    "utf8",
  );
  const trust = new TrustStore();
  trust.addKey("scan-cli-test", publicKeyRawBytes(publicKey));
  return { trust, seed };
}

async function approvedRecord(
  proposal: unknown,
  decide = true,
): Promise<ApprovalRecord> {
  const store = createLocalApprovalStore();
  const record = await store.request(
    buildRuleProposalApprovalInput(proposal as never, {
      workspaceId: "ws_scan_cli",
      requester: { id: "tester", kind: "user" },
      ttlSeconds: 3600,
    }),
  );
  if (decide) {
    await store.stepUp({
      operatorId: "tester",
      scope: "action",
      approvalId: record.id,
      confirmation: { source: "flag" },
    });
    const decided = await store.decide(record.id, {
      decision: "approve",
      decidedBy: "tester",
      reason: "reviewed",
    });
    expect(decided.ok).toBe(true);
    return (await store.get(record.id))!;
  }
  return record;
}

beforeEach(() => {
  delete process.env.DIRGHA_IDENTITY_DIR;
});

afterEach(() => {
  vi.restoreAllMocks();
  if (originalIdentityDir === undefined) delete process.env.DIRGHA_IDENTITY_DIR;
  else process.env.DIRGHA_IDENTITY_DIR = originalIdentityDir;
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("dirgha scan propose", () => {
  it("emits stable ids and digests for the same input, sorted deterministically", async () => {
    const cwd = makeTempDir();
    const input = join(cwd, "scan.json");
    writeFileSync(input, JSON.stringify(SCAN_REPORT), "utf8");

    const first = await run(["propose", input, "--json"], cwd);
    const second = await run(["propose", input, "--json"], cwd);
    expect(first.code).toBe(0);
    expect(second.code).toBe(0);

    const a = JSON.parse(first.out);
    const b = JSON.parse(second.out);
    expect(a.schema).toBe("dirgha.guard.rule-proposals.v1");
    expect(a.proposals).toHaveLength(2);
    expect(a.proposals.map((p: { proposalId: string }) => p.proposalId)).toEqual(
      [...a.proposals.map((p: { proposalId: string }) => p.proposalId)].sort(),
    );
    expect(b.proposals).toEqual(a.proposals);
    expect(b.applyCommands).toEqual(a.applyCommands);
    for (const proposal of a.proposals) {
      expect(proposal.proposalId).toMatch(/^scan\./);
      expect(proposal.proposalDigest).toMatch(/^[0-9a-f]{64}$/);
      expect(proposal.findingDigest).toMatch(/^[0-9a-f]{64}$/);
      expect(proposal.ruleDigest).toMatch(/^[0-9a-f]{64}$/);
      expect(["deny", "ask"]).toContain(proposal.effect);
      expect(a.applyCommands[proposal.proposalId]).toContain(
        `--proposal=${proposal.proposalId}`,
      );
    }
    // A credential finding is always deny, whatever the severity.
    expect(a.proposals.every((p: { effect: string }) => p.effect === "deny")).toBe(true);
  });

  it("accepts AppSec receipts and refuses below-threshold findings honestly", async () => {
    const cwd = makeTempDir();
    const input = join(cwd, "mixed.json");
    writeFileSync(
      input,
      JSON.stringify([
        APPSEC_RECEIPT,
        {
          scanner: "semgrep",
          ruleId: "note-only",
          message: "informational",
          severity: "note",
          file: "src/notes.ts",
        },
      ]),
      "utf8",
    );
    const result = await run(["propose", input, "--json"], cwd);
    expect(result.code).toBe(1);
    const body = JSON.parse(result.out);
    expect(body.proposals).toHaveLength(1);
    expect(body.proposals[0].rule.action).toBe("network");
    expect(body.proposals[0].rule.resource).toBe("api.example.test");
    expect(body.refusals[0].reason).toContain("below_threshold");
  });

  it("writes a proposals file but never a permissions file", async () => {
    const cwd = makeTempDir();
    const input = join(cwd, "scan.json");
    const out = join(cwd, "proposals.json");
    writeFileSync(input, JSON.stringify(SCAN_REPORT), "utf8");

    const result = await run(["propose", input, "--out=" + out], cwd);
    expect(result.code).toBe(0);
    expect(existsSync(out)).toBe(true);

    const body = JSON.parse(readFileSync(out, "utf8"));
    expect(body.schema).toBe("dirgha.guard.rule-proposals.v1");
    expect(body.proposals).toHaveLength(2);

    // No permissions file anywhere a default loader would look.
    expect(existsSync(join(homedir(), ".dirgha", "permissions.json"))).toBe(false);
    expect(existsSync(join(cwd, ".dirgha", "permissions.json"))).toBe(false);
    expect(result.out).toContain("No permissions file was modified.");
  });

  it("uses exit 2 for unreadable or empty input", async () => {
    const cwd = makeTempDir();
    expect((await run(["propose", "missing.json"], cwd)).code).toBe(2);
    const empty = join(cwd, "empty.json");
    writeFileSync(empty, "", "utf8");
    expect((await run(["propose", empty], cwd)).code).toBe(2);
  });
});

describe("dirgha scan apply", () => {
  it("fails closed without an approval and writes nothing", async () => {
    const cwd = makeTempDir();
    const input = join(cwd, "scan.json");
    const out = join(cwd, "proposals.json");
    const rulesFile = join(cwd, "permissions.json");
    writeFileSync(input, JSON.stringify(SCAN_REPORT), "utf8");
    await run(["propose", input, "--out=" + out], cwd);
    const proposalId = JSON.parse(readFileSync(out, "utf8")).proposals[0].proposalId;

    const missing = await run(
      ["apply", out, `--proposal=${proposalId}`, "--approval=appr_missing", "--rules-file=" + rulesFile, "--json"],
      cwd,
    );
    expect(missing.code).toBe(1);
    expect(JSON.parse(missing.out).error.code).toBe("approval_not_found");
    expect(existsSync(rulesFile)).toBe(false);

    const pending = await approvedRecord(
      JSON.parse(readFileSync(out, "utf8")).proposals[0],
      false,
    );
    const pendingRun = await run(
      ["apply", out, `--proposal=${proposalId}`, `--approval=${pending.id}`, "--rules-file=" + rulesFile, "--json"],
      cwd,
    );
    expect(pendingRun.code).toBe(1);
    expect(JSON.parse(pendingRun.out).error.code).toBe("approval_pending");
    expect(existsSync(rulesFile)).toBe(false);
  });

  it("applies an approved proposal atomically and emits receipts that verify offline", async () => {
    const cwd = makeTempDir();
    const input = join(cwd, "scan.json");
    const out = join(cwd, "proposals.json");
    const rulesFile = join(cwd, "permissions.json");
    writeFileSync(input, JSON.stringify(SCAN_REPORT), "utf8");
    await run(["propose", input, "--out=" + out], cwd);
    const proposal = JSON.parse(readFileSync(out, "utf8")).proposals[0];
    const { trust } = installIdentityKey();
    const approval = await approvedRecord(proposal);

    const result = await run(
      [
        "apply",
        out,
        `--proposal=${proposal.proposalId}`,
        `--approval=${approval.id}`,
        "--rules-file=" + rulesFile,
        "--json",
      ],
      cwd,
    );
    expect(result.code).toBe(0);
    const body = JSON.parse(result.out);
    expect(body.ok).toBe(true);
    expect(body.applied).toBe(true);
    expect(body.receipts.approval.kind).toBe("guard.rule-approved");
    expect(body.receipts.applied.kind).toBe("guard.rule-applied");

    // File written once, valid JSON, exactly the proposed rule, no temp files.
    const rules = JSON.parse(readFileSync(rulesFile, "utf8"));
    expect(rules).toHaveLength(1);
    expect(rules[0].id).toBe(proposal.rule.id);
    expect(rules[0].effect).toBe("deny");
    expect(readdirSync(cwd).filter((name) => name.endsWith(".tmp"))).toEqual([]);

    // Both receipts verify offline and are bound to the proposal/approval.
    expect(
      verifyGuardRuleReceipt(body.receipts.approval, {
        keyResolver: trust.resolver(),
        proposal,
        approval,
      }),
    ).toMatchObject({ ok: true, trust: "ed25519-verified" });
    expect(
      verifyGuardRuleReceipt(body.receipts.applied, {
        keyResolver: trust.resolver(),
        proposal,
        approval,
        applied: body.appliedDetails,
      }),
    ).toMatchObject({ ok: true, trust: "ed25519-verified" });

    // Replaying the same apply is an idempotent no-op.
    const replay = await run(
      [
        "apply",
        out,
        `--proposal=${proposal.proposalId}`,
        `--approval=${approval.id}`,
        "--rules-file=" + rulesFile,
        "--json",
      ],
      cwd,
    );
    expect(replay.code).toBe(0);
    expect(JSON.parse(replay.out)).toMatchObject({
      ok: true,
      applied: false,
      idempotent: true,
    });
    expect(JSON.parse(readFileSync(rulesFile, "utf8"))).toHaveLength(1);
  });

  it("refuses a tampered proposal even with a valid approval", async () => {
    const cwd = makeTempDir();
    const input = join(cwd, "scan.json");
    const out = join(cwd, "proposals.json");
    const rulesFile = join(cwd, "permissions.json");
    writeFileSync(input, JSON.stringify(SCAN_REPORT), "utf8");
    await run(["propose", input, "--out=" + out], cwd);
    const original = JSON.parse(readFileSync(out, "utf8")).proposals[0];
    const approval = await approvedRecord(original);

    const tampered = JSON.parse(JSON.stringify(original));
    tampered.rule.effect = "ask";
    tampered.effect = "ask";
    writeFileSync(
      out,
      JSON.stringify({ schema: "dirgha.guard.rule-proposals.v1", proposals: [tampered] }),
      "utf8",
    );

    const result = await run(
      ["apply", out, `--proposal=${tampered.proposalId}`, `--approval=${approval.id}`, "--rules-file=" + rulesFile, "--json"],
      cwd,
    );
    expect(result.code).toBe(1);
    expect(JSON.parse(result.out).error.code).toBe("proposal_tampered");
    expect(existsSync(rulesFile)).toBe(false);
  });

  it("refuses an approval bound to different proposal bytes", async () => {
    const cwd = makeTempDir();
    const input = join(cwd, "scan.json");
    const out = join(cwd, "proposals.json");
    const rulesFile = join(cwd, "permissions.json");
    writeFileSync(input, JSON.stringify(SCAN_REPORT), "utf8");
    await run(["propose", input, "--out=" + out], cwd);
    const proposals = JSON.parse(readFileSync(out, "utf8")).proposals;
    // Approval for the second proposal, apply the first.
    const approval = await approvedRecord(proposals[1]);

    const result = await run(
      [
        "apply",
        out,
        `--proposal=${proposals[0].proposalId}`,
        `--approval=${approval.id}`,
        "--rules-file=" + rulesFile,
        "--json",
      ],
      cwd,
    );
    expect(result.code).toBe(1);
    expect(JSON.parse(result.out).error.code).toBe("approval_target_mismatch");
    expect(existsSync(rulesFile)).toBe(false);
  });
});
