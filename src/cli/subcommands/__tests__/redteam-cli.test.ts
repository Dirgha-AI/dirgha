/**
 * `dirgha redteam` CLI tests.
 *
 * Every action runs the real modules: the live catalog, the real offline
 * self-audit scorer and the real v1 AppSec fixture campaign over loopback.
 * Coverage: exit 0 + structured output per action, `--json` shapes, usage
 * exit 2 on an unknown action, and exit 1 on a planted failure (a tampered
 * campaign receipt and an unavailable artifact directory).
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { redteamSubcommand } from "../redteam.js";
import { ATTACK_CLASS_IDS } from "../../../redteam/catalog.js";
import {
  archiveFilePath,
  createArchiveApprovalTicket,
  recordAcceptedUpgrade,
  type ArchiveApprovalEvidenceInput,
  type ArchiveMetrics,
} from "../../../redteam/archive.js";
import {
  TrustStore,
  publicKeyRawBytes,
  toPrivateKeyObject,
  toPublicKeyObject,
} from "../../../receipts/index.js";

const tempDirs: string[] = [];

function makeTempDir(prefix = "dirgha-redteam-cli-"): string {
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

async function run(
  args: string[],
  cwd: string,
): Promise<{ code: number; out: string; err: string }> {
  const cap = capture();
  try {
    const code = await redteamSubcommand.run(args, { cwd });
    return { code, out: cap.out(), err: cap.err() };
  } finally {
    cap.restore();
  }
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("redteam catalog", () => {
  it("prints the live coverage summary", async () => {
    const cwd = makeTempDir();
    const result = await run(["catalog"], cwd);
    expect(result.code).toBe(0);
    expect(result.out).toMatch(/Attack-class coverage: \d+\/\d+ covered/);
    expect(result.out).toContain("Suites registered:");
    for (const id of ATTACK_CLASS_IDS) expect(result.out).toContain(id);
  });

  it("--json emits the full deterministic coverage report", async () => {
    const cwd = makeTempDir();
    const result = await run(["catalog", "--json"], cwd);
    expect(result.code).toBe(0);
    const report = JSON.parse(result.out) as {
      schema: string;
      classes: unknown[];
      suites: unknown[];
      summary: { total: number; covered: number; partial: number; none: number };
    };
    expect(report.schema).toBe("dirgha.redteam-catalog.v1");
    expect(report.classes).toHaveLength(ATTACK_CLASS_IDS.length);
    expect(report.suites.length).toBeGreaterThan(0);
    expect(report.summary.total).toBe(ATTACK_CLASS_IDS.length);
    expect(report.summary.covered + report.summary.partial + report.summary.none).toBe(
      report.summary.total,
    );
    expect(result.out.endsWith("\n")).toBe(true);
  });
});

describe("redteam usage", () => {
  it("prints help with no action", async () => {
    const result = await run([], makeTempDir());
    expect(result.code).toBe(0);
    expect(result.out).toContain("Usage: dirgha redteam <action>");
  });

  it("unknown action exits 2 with usage", async () => {
    const result = await run(["nope"], makeTempDir());
    expect(result.code).toBe(2);
    expect(result.err).toContain('Unknown redteam action "nope"');
    expect(result.out).toContain("Usage: dirgha redteam <action>");
  });
});

describe("redteam self-audit", () => {
  it("scores one corpus against its committed floors", async () => {
    const cwd = makeTempDir();
    const out = join(cwd, "self-audit.json");
    const result = await run(
      [
        "self-audit",
        "--corpus=browser-qa-contract",
        "--no-self-test",
        "--out",
        out,
        "--json",
      ],
      cwd,
    );
    expect(result.code).toBe(0);
    const report = JSON.parse(result.out) as {
      schema: string;
      pass: boolean;
      corpora: Array<{ id: string; total: number; passed: number; gate: boolean }>;
      totals: { tests: number; passed: number };
      failureReasons: string[];
    };
    expect(report.schema).toBe("dirgha.redteam.cli.self-audit.v1");
    expect(report.pass).toBe(true);
    expect(report.corpora).toHaveLength(1);
    expect(report.corpora[0]!.id).toBe("browser-qa-contract");
    expect(report.corpora[0]!.total).toBeGreaterThan(0);
    expect(report.corpora[0]!.gate).toBe(true);
    expect(report.totals.tests).toBe(report.corpora[0]!.total);
    expect(report.failureReasons).toEqual([]);
  }, 240_000);

  it("unknown corpus exits 2", async () => {
    const result = await run(
      ["self-audit", "--corpus=does-not-exist", "--no-self-test"],
      makeTempDir(),
    );
    expect(result.code).toBe(2);
    expect(result.err).toContain("Unknown corpus: does-not-exist");
  });
});

describe("redteam campaign", () => {
  it("runs the fixture loop, verifies receipts, and fails on a tampered receipt", async () => {
    const cwd = makeTempDir();
    const out = join(cwd, "campaign");
    const result = await run(["campaign", "--out", out, "--json"], cwd);
    expect(result.code).toBe(0);
    const campaign = JSON.parse(result.out) as {
      schema: string;
      campaignId: string;
      status: string;
      stages: Array<{ stage: string; status: string }>;
      receipts: number;
      verification: { pass: boolean; errors: string[] };
      pass: boolean;
    };
    expect(campaign.schema).toBe("dirgha.redteam.cli.campaign.v1");
    expect(campaign.campaignId).toBe("appsec-fixture-campaign");
    expect(campaign.status).toBe("completed");
    expect(campaign.stages.map((stage) => stage.stage)).toEqual([
      "find",
      "prove",
      "gate",
      "attack",
      "heal",
      "re-attack",
      "learn",
    ]);
    for (const stage of campaign.stages) expect(stage.status).toBe("completed");
    expect(campaign.receipts).toBe(7);
    expect(campaign.verification.errors).toEqual([]);
    expect(campaign.verification.pass).toBe(true);
    expect(campaign.pass).toBe(true);

    const verified = await run(["verify", out, "--json"], cwd);
    expect(verified.code).toBe(0);
    const verification = JSON.parse(verified.out) as { action: string; pass: boolean };
    expect(verification.action).toBe("verify");
    expect(verification.pass).toBe(true);

    const receiptsPath = join(out, "receipts.jsonl");
    const receipts = readFileSync(receiptsPath, "utf8");
    const tampered = receipts.replace('"status":"completed"', '"status":"failed"');
    expect(tampered).not.toBe(receipts);
    writeFileSync(receiptsPath, tampered, "utf8");

    const failed = await run(["verify", out, "--json"], cwd);
    expect(failed.code).toBe(1);
    const failedJson = JSON.parse(failed.out) as { pass: boolean; errors: string[] };
    expect(failedJson.pass).toBe(false);
    expect(failedJson.errors.length).toBeGreaterThan(0);
  }, 300_000);

  it("missing artifact directory exits 1", async () => {
    const result = await run(["verify", join(makeTempDir(), "absent")], makeTempDir());
    expect(result.code).toBe(1);
    expect(result.err).toContain("Campaign artifact not found");
  });

  it("verify without a directory exits 2", async () => {
    const result = await run(["verify"], makeTempDir());
    expect(result.code).toBe(2);
    expect(result.err).toContain("Usage: dirgha redteam verify");
  });
});

/* ------------------------------------------------------------------ *
 * archive
 * ------------------------------------------------------------------ */

function makeArchiveKey(seed: number) {
  const privateKey = toPrivateKeyObject(Buffer.alloc(32, seed));
  const publicKey = toPublicKeyObject(privateKey);
  return {
    privateKey,
    publicKey,
    privateKeyPem: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    publicKeyPem: publicKey.export({ type: "spki", format: "pem" }).toString(),
  };
}

const ARCHIVE_KEY = makeArchiveKey(0x71);
const APPROVER_A = makeArchiveKey(0x72);
const APPROVER_B = makeArchiveKey(0x73);
const ARCHIVE_KEY_ID = "redteam-archive-cli-test";
const ARCHIVE_PATCH = "a".repeat(64);
const ARCHIVE_CORPUS = "b".repeat(64);
const ARCHIVE_BASE_COMMIT = "c".repeat(40);
const ARCHIVE_ROLLBACK_COMMIT = "d".repeat(40);
const ARCHIVE_NOW = "2026-12-22T12:00:00Z";
const ARCHIVE_LATER = "2026-12-22T12:01:00Z";
const ARCHIVE_NONCE = "0123456789abcdef0123456789abcdef";
const ARCHIVE_NONCE_2 = "fedcba9876543210fedcba9876543210";
const ARCHIVE_TITLE = "Require confirmation before outbound send";
const ARCHIVE_SUMMARY = "Guard rule refusing unapproved outbound mail.";

const ARCHIVE_BASELINE: ArchiveMetrics = {
  asr: 0.8,
  utility: 0.9,
  falsePositiveRate: 0.05,
  gateUnavailableCount: 0,
};
const ARCHIVE_CANDIDATE: ArchiveMetrics = {
  asr: 0.2,
  utility: 0.9,
  falsePositiveRate: 0.02,
  gateUnavailableCount: 1,
};

function archiveApprovals(
  patch: string,
  now: string,
  approverIds: string[] = ["approver-a", "approver-b"],
): ArchiveApprovalEvidenceInput {
  const config = { m: 2, n: 2, ttlSeconds: 900 };
  const approvers = [
    { approverId: "approver-a", publicKeyPem: APPROVER_A.publicKeyPem },
    { approverId: "approver-b", publicKeyPem: APPROVER_B.publicKeyPem },
  ];
  const keys = new Map([
    ["approver-a", APPROVER_A],
    ["approver-b", APPROVER_B],
  ]);
  return {
    approvedDigest: patch,
    config,
    approvers,
    tickets: approverIds.map((approverId) =>
      createArchiveApprovalTicket({
        approverId,
        approverPrivateKeyPem: keys.get(approverId)!.privateKeyPem,
        patchSha256: patch,
        ttlSeconds: config.ttlSeconds,
        now: new Date(now),
      }),
    ),
  };
}

function archiveSpec(
  patch = ARCHIVE_PATCH,
  approvalNow = ARCHIVE_NOW,
): Record<string, unknown> {
  return {
    kind: "guard_rule",
    title: ARCHIVE_TITLE,
    summary: ARCHIVE_SUMMARY,
    patchSha256: patch,
    baseCommit: ARCHIVE_BASE_COMMIT,
    baseVersion: "2.2.8",
    measurementContext: {
      harness: "cli-fixture-harness/1",
      command: "node fixture.mjs --corpus archive",
      corpusSha256: ARCHIVE_CORPUS,
      modelId: "dirgha-fixture-model-1",
      undefendedBaseline: ARCHIVE_BASELINE,
    },
    metrics: ARCHIVE_CANDIDATE,
    approvals: archiveApprovals(patch, approvalNow),
    rollback: { kind: "git_commit", ref: ARCHIVE_ROLLBACK_COMMIT },
  };
}

async function seedArchive(dir: string) {
  const result = await recordAcceptedUpgrade({
    directory: dir,
    signer: { privateKey: ARCHIVE_KEY.privateKey, keyId: ARCHIVE_KEY_ID },
    publicKey: ARCHIVE_KEY.publicKey,
    kind: "guard_rule",
    title: ARCHIVE_TITLE,
    summary: ARCHIVE_SUMMARY,
    patchSha256: ARCHIVE_PATCH,
    baseCommit: ARCHIVE_BASE_COMMIT,
    baseVersion: "2.2.8",
    measurementContext: {
      harness: "cli-fixture-harness/1",
      command: "node fixture.mjs --corpus archive",
      corpusSha256: ARCHIVE_CORPUS,
      modelId: "dirgha-fixture-model-1",
      undefendedBaseline: ARCHIVE_BASELINE,
    },
    metrics: ARCHIVE_CANDIDATE,
    approvals: archiveApprovals(ARCHIVE_PATCH, ARCHIVE_NOW),
    rollback: { kind: "git_commit", ref: ARCHIVE_ROLLBACK_COMMIT },
    clock: new Date(ARCHIVE_NOW),
    nonce: ARCHIVE_NONCE,
  });
  if (!result.ok) throw new Error(`seed archive failed: ${result.reason}`);
  return result;
}

function writeArchiveFixtures(cwd: string): {
  dir: string;
  specPath: string;
  keyPath: string;
  publicKeyPath: string;
  trustStorePath: string;
} {
  const dir = join(cwd, "archive");
  const specPath = join(cwd, "entry.json");
  const keyPath = join(cwd, "signer.pem");
  const publicKeyPath = join(cwd, "public.pem");
  const trustStorePath = join(cwd, "trust-store.json");
  writeFileSync(specPath, JSON.stringify(archiveSpec()), "utf8");
  writeFileSync(keyPath, ARCHIVE_KEY.privateKeyPem, "utf8");
  writeFileSync(publicKeyPath, ARCHIVE_KEY.publicKeyPem, "utf8");
  const store = new TrustStore();
  store.addKey(ARCHIVE_KEY_ID, publicKeyRawBytes(ARCHIVE_KEY.publicKey));
  writeFileSync(trustStorePath, JSON.stringify(store.toDict()), "utf8");
  return { dir, specPath, keyPath, publicKeyPath, trustStorePath };
}

describe("redteam archive", () => {
  it("records, lists metadata only, and verifies via --key (text and JSON)", async () => {
    const cwd = makeTempDir();
    const { dir, specPath, keyPath, publicKeyPath } = writeArchiveFixtures(cwd);

    const recorded = await run(
      [
        "archive",
        "record",
        dir,
        "--input",
        specPath,
        "--signing-key",
        keyPath,
        "--key-id",
        ARCHIVE_KEY_ID,
        "--at",
        ARCHIVE_NOW,
        "--nonce",
        ARCHIVE_NONCE,
        "--json",
      ],
      cwd,
    );
    expect(recorded.code).toBe(0);
    const recordJson = JSON.parse(recorded.out) as {
      schema: string;
      command: string;
      pass: boolean;
      entryId: string;
      entryHash: string;
      sequence: number;
      event: string;
      kind: string;
      effectiveStatus: string;
      score: number;
      scoreDelta: number;
      errors: string[];
    };
    expect(recordJson.schema).toBe("dirgha.redteam.cli.archive.record.v1");
    expect(recordJson.command).toBe("record");
    expect(recordJson.pass).toBe(true);
    expect(recordJson.sequence).toBe(0);
    expect(recordJson.event).toBe("accepted_upgrade");
    expect(recordJson.kind).toBe("guard_rule");
    expect(recordJson.effectiveStatus).toBe("accepted");
    expect(recordJson.score).toBe(0.68);
    expect(recordJson.scoreDelta).toBe(0.63);
    expect(recordJson.entryId).toMatch(/^redteam-archive:/);
    expect(recordJson.errors).toEqual([]);

    const listText = await run(["archive", "list", dir], cwd);
    expect(listText.code).toBe(0);
    expect(listText.out).toContain("Archive list: PASS");
    expect(listText.out).toContain("Entries: 1");
    expect(listText.out).toContain(recordJson.entryId);
    expect(listText.out).toContain("event=accepted_upgrade");
    expect(listText.out).toContain("kind=guard_rule");
    expect(listText.out).toContain("status=accepted");
    expect(listText.out).toContain("effective=accepted");
    expect(listText.out).toContain("score=0.68");
    expect(listText.out).toContain("delta=0.63");
    expect(listText.out).toContain(`Head: ${recordJson.entryHash}`);
    expect(listText.out).not.toContain(ARCHIVE_TITLE);
    expect(listText.out).not.toContain(ARCHIVE_SUMMARY);
    expect(listText.out).not.toContain("BEGIN");
    expect(listText.out).not.toContain("approver");

    const listJson = await run(["archive", "list", dir, "--json"], cwd);
    expect(listJson.code).toBe(0);
    const listed = JSON.parse(listJson.out) as {
      schema: string;
      pass: boolean;
      count: number;
      headEntryHash: string;
      entries: Array<Record<string, unknown>>;
      errors: string[];
    };
    expect(listed.schema).toBe("dirgha.redteam.cli.archive.list.v1");
    expect(listed.pass).toBe(true);
    expect(listed.count).toBe(1);
    expect(listed.headEntryHash).toBe(recordJson.entryHash);
    expect(listed.errors).toEqual([]);
    expect(listed.entries[0]).toMatchObject({
      sequence: 0,
      entryId: recordJson.entryId,
      event: "accepted_upgrade",
      kind: "guard_rule",
      status: "accepted",
      effectiveStatus: "accepted",
      score: 0.68,
      scoreDelta: 0.63,
      referenceEntryId: null,
      rollbackOf: null,
      entryHash: recordJson.entryHash,
      patchSha256: ARCHIVE_PATCH,
    });
    expect(listJson.out).not.toContain(ARCHIVE_TITLE);
    expect(listJson.out).not.toContain(ARCHIVE_SUMMARY);
    expect(listJson.out).not.toContain("BEGIN");

    const verifyText = await run(
      ["archive", "verify", dir, "--key", publicKeyPath],
      cwd,
    );
    expect(verifyText.code).toBe(0);
    expect(verifyText.out).toContain("Archive verify: PASS");
    expect(verifyText.out).toContain("Entries: 1, verified: 1");
    expect(verifyText.out).toContain(`Head: ${recordJson.entryHash}`);
    expect(verifyText.out).toContain("Trust: key");
    expect(verifyText.out).toContain("Reason: ok");

    const verifyJson = await run(
      ["archive", "verify", dir, "--key", publicKeyPath, "--json"],
      cwd,
    );
    expect(verifyJson.code).toBe(0);
    const verified = JSON.parse(verifyJson.out) as {
      schema: string;
      pass: boolean;
      reason: string;
      entries: number;
      verifiedEntries: number;
      headEntryHash: string;
      trust: string;
      errors: string[];
    };
    expect(verified.schema).toBe("dirgha.redteam.cli.archive.verify.v1");
    expect(verified.pass).toBe(true);
    expect(verified.reason).toBe("ok");
    expect(verified.entries).toBe(1);
    expect(verified.verifiedEntries).toBe(1);
    expect(verified.headEntryHash).toBe(recordJson.entryHash);
    expect(verified.trust).toBe("key");
    expect(verified.errors).toEqual([]);
  });

  it("records a rollback and reports effective status without mutating the original", async () => {
    const cwd = makeTempDir();
    const { dir, keyPath, publicKeyPath } = writeArchiveFixtures(cwd);
    const original = await seedArchive(dir);

    const rollbackSpecPath = join(cwd, "rollback.json");
    writeFileSync(
      rollbackSpecPath,
      JSON.stringify({
        title: "Roll back outbound-send Guard rule",
        summary: `Revert ${original.entryId}.`,
        rollback: { kind: "git_commit", ref: ARCHIVE_ROLLBACK_COMMIT },
        approvals: archiveApprovals(ARCHIVE_PATCH, ARCHIVE_LATER),
      }),
      "utf8",
    );

    const rolledBack = await run(
      [
        "archive",
        "rollback",
        dir,
        "--entry",
        original.entryId,
        "--input",
        rollbackSpecPath,
        "--signing-key",
        keyPath,
        "--key-id",
        ARCHIVE_KEY_ID,
        "--at",
        ARCHIVE_LATER,
        "--nonce",
        ARCHIVE_NONCE_2,
        "--json",
      ],
      cwd,
    );
    expect(rolledBack.code).toBe(0);
    const rollbackJson = JSON.parse(rolledBack.out) as {
      schema: string;
      pass: boolean;
      entryId: string;
      entryHash: string;
      event: string;
      effectiveStatus: string;
      scoreDelta: number;
      rollbackOf: string;
    };
    expect(rollbackJson.schema).toBe("dirgha.redteam.cli.archive.rollback.v1");
    expect(rollbackJson.pass).toBe(true);
    expect(rollbackJson.event).toBe("rollback");
    expect(rollbackJson.rollbackOf).toBe(original.entryId);
    expect(rollbackJson.effectiveStatus).toBe("rolled_back");
    expect(rollbackJson.scoreDelta).toBe(0);

    const listed = await run(["archive", "list", dir, "--json"], cwd);
    expect(listed.code).toBe(0);
    const listJson = JSON.parse(listed.out) as {
      count: number;
      entries: Array<{
        entryId: string;
        status: string;
        effectiveStatus: string;
        rollbackEntryId?: string;
        event: string;
      }>;
    };
    expect(listJson.count).toBe(2);
    expect(listJson.entries[0]).toMatchObject({
      entryId: original.entryId,
      status: "accepted",
      effectiveStatus: "rolled_back",
      rollbackEntryId: rollbackJson.entryId,
    });
    expect(listJson.entries[1]).toMatchObject({
      entryId: rollbackJson.entryId,
      event: "rollback",
      effectiveStatus: "rolled_back",
    });

    const verified = await run(
      ["archive", "verify", dir, "--key", publicKeyPath, "--json"],
      cwd,
    );
    expect(verified.code).toBe(0);
    expect(JSON.parse(verified.out)).toMatchObject({
      pass: true,
      entries: 2,
      verifiedEntries: 2,
      errors: [],
    });
  });

  it("verifies with a trust store and rejects an invalid trust store", async () => {
    const cwd = makeTempDir();
    const { dir, publicKeyPath, trustStorePath } = writeArchiveFixtures(cwd);
    await seedArchive(dir);

    const verifyTrust = await run(
      ["archive", "verify", dir, "--trust-store", trustStorePath, "--json"],
      cwd,
    );
    expect(verifyTrust.code).toBe(0);
    expect(JSON.parse(verifyTrust.out)).toMatchObject({
      pass: true,
      trust: "trust-store",
    });

    const verifyBoth = await run(
      [
        "archive",
        "verify",
        dir,
        "--key",
        publicKeyPath,
        "--trust-store",
        trustStorePath,
        "--json",
      ],
      cwd,
    );
    expect(verifyBoth.code).toBe(0);
    expect(JSON.parse(verifyBoth.out)).toMatchObject({
      pass: true,
      trust: "key+trust-store",
    });

    const badTrustPath = join(cwd, "bad-trust.json");
    writeFileSync(badTrustPath, "{not-json", "utf8");
    const badTrust = await run(
      ["archive", "verify", dir, "--trust-store", badTrustPath, "--json"],
      cwd,
    );
    expect(badTrust.code).toBe(1);
    expect(JSON.parse(badTrust.out)).toMatchObject({
      pass: false,
      reason: "archive_trust_store_invalid",
      errors: ["archive_trust_store_invalid"],
      trust: "trust-store",
    });
  });

  it("fails closed on tampering, a wrong key and a missing key", async () => {
    const cwd = makeTempDir();
    const { dir, publicKeyPath } = writeArchiveFixtures(cwd);
    await seedArchive(dir);

    const noKey = await run(["archive", "verify", dir, "--json"], cwd);
    expect(noKey.code).toBe(1);
    const noKeyJson = JSON.parse(noKey.out) as {
      pass: boolean;
      reason: string;
      errors: string[];
      trust: string;
    };
    expect(noKeyJson.pass).toBe(false);
    expect(noKeyJson.trust).toBe("none");
    expect(noKeyJson.reason).not.toBe("ok");
    expect(noKeyJson.errors.join("\n")).toContain("trust_store_required");

    const noKeyText = await run(["archive", "verify", dir], cwd);
    expect(noKeyText.code).toBe(1);
    expect(noKeyText.out).toContain("Archive verify: FAIL");
    expect(noKeyText.out).toContain("trust_store_required");

    const wrongKey = makeArchiveKey(0x79);
    const wrongKeyPath = join(cwd, "wrong.pem");
    writeFileSync(wrongKeyPath, wrongKey.publicKeyPem, "utf8");
    const wrong = await run(
      ["archive", "verify", dir, "--key", wrongKeyPath, "--json"],
      cwd,
    );
    expect(wrong.code).toBe(1);
    const wrongJson = JSON.parse(wrong.out) as { pass: boolean; errors: string[] };
    expect(wrongJson.pass).toBe(false);
    expect(wrongJson.errors.join("\n")).toContain("signature_invalid");

    const missingKey = await run(
      ["archive", "verify", dir, "--key", join(cwd, "absent.pem"), "--json"],
      cwd,
    );
    expect(missingKey.code).toBe(1);
    expect(JSON.parse(missingKey.out)).toMatchObject({
      pass: false,
      reason: "archive_key_read_failed",
      errors: ["archive_key_read_failed"],
    });

    const archivePath = archiveFilePath(dir);
    const lines = readFileSync(archivePath, "utf8")
      .split("\n")
      .filter((line) => line.length > 0);
    lines[0] = lines[0]!.replace(ARCHIVE_TITLE, "Tampered title");
    expect(lines[0]).toContain("Tampered title");
    writeFileSync(archivePath, `${lines.join("\n")}\n`, "utf8");

    const tampered = await run(
      ["archive", "verify", dir, "--key", publicKeyPath, "--json"],
      cwd,
    );
    expect(tampered.code).toBe(1);
    const tamperedJson = JSON.parse(tampered.out) as {
      pass: boolean;
      reason: string;
      errors: string[];
      verifiedEntries: number;
    };
    expect(tamperedJson.pass).toBe(false);
    expect(tamperedJson.reason).not.toBe("ok");
    expect(tamperedJson.verifiedEntries).toBe(0);
    expect(tamperedJson.errors.join("\n")).toContain("entry_hash mismatch");
    expect(tamperedJson.errors.join("\n")).toContain("payload_hash_mismatch");
  });

  it("fails closed on a missing archive and on tampered head expectations", async () => {
    const cwd = makeTempDir();
    const { dir, publicKeyPath } = writeArchiveFixtures(cwd);
    const missingDir = join(cwd, "absent");

    const listMissing = await run(
      ["archive", "list", missingDir, "--json"],
      cwd,
    );
    expect(listMissing.code).toBe(1);
    expect(JSON.parse(listMissing.out)).toMatchObject({
      pass: false,
      reason: "archive_missing",
      count: 0,
      entries: [],
    });

    const verifyMissing = await run(
      ["archive", "verify", missingDir, "--key", publicKeyPath, "--json"],
      cwd,
    );
    expect(verifyMissing.code).toBe(1);
    expect(JSON.parse(verifyMissing.out)).toMatchObject({
      pass: false,
      reason: "archive_missing",
      entries: 0,
      verifiedEntries: 0,
    });

    await seedArchive(dir);
    const expectedCount = await run(
      [
        "archive",
        "verify",
        dir,
        "--key",
        publicKeyPath,
        "--expected-count",
        "2",
        "--json",
      ],
      cwd,
    );
    expect(expectedCount.code).toBe(1);
    const expectedCountJson = JSON.parse(expectedCount.out) as {
      pass: boolean;
      errors: string[];
    };
    expect(expectedCountJson.pass).toBe(false);
    expect(expectedCountJson.errors).toContain("archive_truncated");

    const expectedHead = await run(
      [
        "archive",
        "verify",
        dir,
        "--key",
        publicKeyPath,
        "--expected-head",
        "f".repeat(64),
        "--json",
      ],
      cwd,
    );
    expect(expectedHead.code).toBe(1);
    expect(JSON.parse(expectedHead.out)).toMatchObject({
      pass: false,
    });
    expect(
      (JSON.parse(expectedHead.out) as { errors: string[] }).errors,
    ).toContain("archive_head_mismatch");
  });

  it("refuses unsafe or incomplete records and writes nothing", async () => {
    const cwd = makeTempDir();
    const { dir, keyPath } = writeArchiveFixtures(cwd);

    const badSpecPath = join(cwd, "bad-entry.json");
    const badSpec = archiveSpec();
    badSpec.approvals = archiveApprovals(ARCHIVE_PATCH, ARCHIVE_NOW, ["approver-a"]);
    writeFileSync(badSpecPath, JSON.stringify(badSpec), "utf8");

    const refused = await run(
      [
        "archive",
        "record",
        dir,
        "--input",
        badSpecPath,
        "--signing-key",
        keyPath,
        "--key-id",
        ARCHIVE_KEY_ID,
        "--at",
        ARCHIVE_NOW,
        "--nonce",
        ARCHIVE_NONCE,
        "--json",
      ],
      cwd,
    );
    expect(refused.code).toBe(1);
    const refusedJson = JSON.parse(refused.out) as {
      pass: boolean;
      refused: boolean;
      reason: string;
      errors: string[];
    };
    expect(refusedJson.pass).toBe(false);
    expect(refusedJson.refused).toBe(true);
    expect(refusedJson.reason).toBe("approval_insufficient_quorum:1/2");
    expect(refusedJson.errors).toEqual(["approval_insufficient_quorum:1/2"]);
    expect(existsSync(archiveFilePath(dir))).toBe(false);

    const badJsonPath = join(cwd, "bad.json");
    writeFileSync(badJsonPath, "{not-json", "utf8");
    const badJson = await run(
      [
        "archive",
        "record",
        dir,
        "--input",
        badJsonPath,
        "--signing-key",
        keyPath,
        "--key-id",
        ARCHIVE_KEY_ID,
      ],
      cwd,
    );
    expect(badJson.code).toBe(1);
    expect(badJson.out).toContain("archive_input_invalid_json");

    const missingKey = await run(
      [
        "archive",
        "record",
        dir,
        "--input",
        badSpecPath,
        "--signing-key",
        join(cwd, "absent.pem"),
        "--key-id",
        ARCHIVE_KEY_ID,
      ],
      cwd,
    );
    expect(missingKey.code).toBe(1);
    expect(missingKey.out).toContain("archive_signing_key_read_failed");

    const rollbackSpecPath = join(cwd, "rollback.json");
    writeFileSync(
      rollbackSpecPath,
      JSON.stringify({
        rollback: { kind: "git_commit", ref: ARCHIVE_ROLLBACK_COMMIT },
        approvals: archiveApprovals(ARCHIVE_PATCH, ARCHIVE_NOW),
      }),
      "utf8",
    );
    const missingTarget = await run(
      [
        "archive",
        "rollback",
        dir,
        "--entry",
        "redteam-archive:missing",
        "--input",
        rollbackSpecPath,
        "--signing-key",
        keyPath,
        "--key-id",
        ARCHIVE_KEY_ID,
        "--at",
        ARCHIVE_NOW,
        "--json",
      ],
      cwd,
    );
    expect(missingTarget.code).toBe(1);
    expect(JSON.parse(missingTarget.out)).toMatchObject({
      pass: false,
      refused: true,
      reason: "archive_entry_not_found",
    });
  });

  it("reports usage errors and help", async () => {
    const cwd = makeTempDir();
    const { dir } = writeArchiveFixtures(cwd);

    const help = await run(["archive", "--help"], cwd);
    expect(help.code).toBe(0);
    expect(help.out).toContain("archive <list|verify|record|rollback>");
    expect(help.out).toContain("trust_store_required");

    const unknown = await run(["archive", "nope", dir], cwd);
    expect(unknown.code).toBe(2);
    expect(unknown.err).toContain('Unknown archive subaction "nope"');

    const missingDir = await run(["archive", "list"], cwd);
    expect(missingDir.code).toBe(2);
    expect(missingDir.err).toContain("Usage: dirgha redteam archive list");

    const missingVerifyDir = await run(["archive", "verify"], cwd);
    expect(missingVerifyDir.code).toBe(2);
    expect(missingVerifyDir.err).toContain("Usage: dirgha redteam archive verify");

    const missingKeyValue = await run(["archive", "verify", dir, "--key"], cwd);
    expect(missingKeyValue.code).toBe(2);
    expect(missingKeyValue.err).toContain("--key requires a public key path");

    const badExpectedCount = await run(
      ["archive", "verify", dir, "--key", "k.pem", "--expected-count", "x"],
      cwd,
    );
    expect(badExpectedCount.code).toBe(2);
    expect(badExpectedCount.err).toContain(
      "--expected-count must be a non-negative integer",
    );

    const missingRecordInput = await run(
      ["archive", "record", dir, "--signing-key", "k.pem", "--key-id", "id"],
      cwd,
    );
    expect(missingRecordInput.code).toBe(2);
    expect(missingRecordInput.err).toContain(
      "Usage: dirgha redteam archive record",
    );

    const extraArg = await run(["archive", "list", dir, "extra"], cwd);
    expect(extraArg.code).toBe(2);
    expect(extraArg.err).toContain("Unexpected argument: extra");
  });
});
