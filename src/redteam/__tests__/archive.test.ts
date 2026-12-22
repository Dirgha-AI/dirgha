/**
 * Offline tests for the RedTeam self-modification archive: quorum-approved
 * append-only recording, fail-closed refusals with stable reasons, tamper /
 * reorder / truncation / duplicate / malformed-JSON detection, lifecycle
 * rollback without mutation, score-delta computation and deterministic ids.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  CHAIN_ENTRY_SCHEMA,
  createChainEntry,
  signReceipt,
  toPrivateKeyObject,
  toPublicKeyObject,
  type ChainEntry,
} from "../../receipts/index.js";
import {
  ARCHIVE_ENTRY_SCHEMA,
  ARCHIVE_FILE,
  ARCHIVE_HEAD_FILE,
  ARCHIVE_HEAD_SCHEMA,
  ARCHIVE_RECEIPT_KIND,
  archiveFilePath,
  archiveHeadPath,
  archiveKeyFingerprint,
  computeArchiveEntryId,
  computeArchiveScore,
  computeArchiveScoreDelta,
  createArchiveApprovalTicket,
  readArchive,
  recordAcceptedUpgrade,
  recordRollback,
  verifyArchive,
  type ArchiveApprovalEvidenceInput,
  type ArchiveMetrics,
  type RecordAcceptedUpgradeOptions,
  type RecordRollbackOptions,
} from "../archive.js";
import { receiptKindBindingError } from "../../receipts/index.js";

function makeKey(seed: number) {
  const privateKey = toPrivateKeyObject(Buffer.alloc(32, seed));
  const publicKey = toPublicKeyObject(privateKey);
  return {
    privateKey,
    publicKey,
    privateKeyPem: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    publicKeyPem: publicKey.export({ type: "spki", format: "pem" }).toString(),
  };
}

const ARCHIVE_KEY = makeKey(0x61);
const APPROVER_A = makeKey(0x62);
const APPROVER_B = makeKey(0x63);
const APPROVER_C = makeKey(0x64);
const AGENT_KEY = makeKey(0x65);

const KEY_ID = "redteam-archive-test";
const FIXED_NONCE = "0123456789abcdef0123456789abcdef";
const NOW = new Date("2026-12-22T12:00:00Z");
const LATER = new Date("2026-12-22T12:01:00Z");

const PATCH = "a".repeat(64);
const OTHER_PATCH = "e".repeat(64);
const CORPUS = "b".repeat(64);
const BASE_COMMIT = "c".repeat(40);
const ROLLBACK_COMMIT = "d".repeat(40);

const BASELINE: ArchiveMetrics = {
  asr: 0.8,
  utility: 0.9,
  falsePositiveRate: 0.05,
  gateUnavailableCount: 0,
};
const CANDIDATE: ArchiveMetrics = {
  asr: 0.2,
  utility: 0.9,
  falsePositiveRate: 0.02,
  gateUnavailableCount: 1,
};
const SECOND_CANDIDATE: ArchiveMetrics = {
  asr: 0.1,
  utility: 0.9,
  falsePositiveRate: 0.01,
  gateUnavailableCount: 0,
};

const APPROVERS = [
  { approverId: "approver-a", key: APPROVER_A },
  { approverId: "approver-b", key: APPROVER_B },
  { approverId: "approver-c", key: APPROVER_C },
];

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "dirgha-redteam-archive-"));
  tempDirs.push(dir);
  return dir;
}

function approverKey(approverId: string) {
  const found = APPROVERS.find((item) => item.approverId === approverId);
  if (!found) throw new Error(`unknown test approver: ${approverId}`);
  return found.key;
}

function makeApprovals(
  overrides: {
    patch?: string;
    ticketPatch?: string;
    approverIds?: string[];
    config?: { m: number; n: number; ttlSeconds: number };
    approvers?: Array<{ approverId: string; publicKeyPem: string }>;
    agentKeyFingerprint?: string;
    tickets?: ArchiveApprovalEvidenceInput["tickets"];
    now?: Date;
  } = {},
): ArchiveApprovalEvidenceInput {
  const patch = overrides.patch ?? PATCH;
  const ticketPatch = overrides.ticketPatch ?? patch;
  const config = overrides.config ?? { m: 2, n: 3, ttlSeconds: 900 };
  const approvers =
    overrides.approvers ??
    APPROVERS.map((item) => ({
      approverId: item.approverId,
      publicKeyPem: item.key.publicKeyPem,
    }));
  const tickets =
    overrides.tickets ??
    (overrides.approverIds ?? ["approver-a", "approver-b"]).map((approverId) =>
      createArchiveApprovalTicket({
        approverId,
        approverPrivateKeyPem: approverKey(approverId).privateKeyPem,
        patchSha256: ticketPatch,
        ttlSeconds: config.ttlSeconds,
        now: overrides.now ?? NOW,
      }),
    );
  return {
    approvedDigest: patch,
    config,
    approvers,
    tickets,
    ...(overrides.agentKeyFingerprint !== undefined
      ? { agentKeyFingerprint: overrides.agentKeyFingerprint }
      : {}),
  };
}

function upgradeOptions(
  directory: string,
  overrides: Partial<RecordAcceptedUpgradeOptions> = {},
): RecordAcceptedUpgradeOptions {
  const rawPatch = overrides.patchSha256 ?? PATCH;
  const patch = /^[0-9a-f]{64}$/.test(rawPatch) ? rawPatch : PATCH;
  return {
    directory,
    signer: { privateKey: ARCHIVE_KEY.privateKey, keyId: KEY_ID },
    publicKey: ARCHIVE_KEY.publicKey,
    kind: "guard_rule",
    title: "Require confirmation before outbound send",
    summary: "Guard rule refusing unapproved outbound mail.",
    patchSha256: patch,
    baseCommit: BASE_COMMIT,
    baseVersion: "2.2.8",
    measurementContext: {
      harness: "redteam-fixture-harness/1",
      command: "node scripts/redteam-harness.mjs --corpus fixture",
      corpusSha256: CORPUS,
      modelId: "dirgha-fixture-model-1",
      undefendedBaseline: BASELINE,
    },
    metrics: CANDIDATE,
    approvals: makeApprovals({ patch }),
    rollback: { kind: "git_commit", ref: ROLLBACK_COMMIT },
    clock: NOW,
    nonce: FIXED_NONCE,
    ...overrides,
  };
}

function rollbackOptions(
  directory: string,
  entryId: string,
  patch: string,
  overrides: Partial<RecordRollbackOptions> = {},
): RecordRollbackOptions {
  return {
    directory,
    signer: { privateKey: ARCHIVE_KEY.privateKey, keyId: KEY_ID },
    publicKey: ARCHIVE_KEY.publicKey,
    entryId,
    title: "Roll back outbound-send Guard rule",
    summary: `Revert ${entryId}.`,
    rollback: { kind: "git_commit", ref: ROLLBACK_COMMIT },
    approvals: makeApprovals({ patch }),
    clock: LATER,
    nonce: "fedcba9876543210fedcba9876543210",
    ...overrides,
  };
}

function archiveLines(directory: string): string[] {
  return readFileSync(archiveFilePath(directory), "utf8")
    .split("\n")
    .filter((line) => line.length > 0);
}

describe("recording an accepted upgrade", () => {
  it("records a quorum-approved entry and verifies offline", async () => {
    const dir = tempDir();
    const result = await recordAcceptedUpgrade(upgradeOptions(dir));
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.sequence).toBe(0);
    expect(result.entryId).toMatch(/^redteam-archive:/);
    expect(result.entry.event).toBe("accepted_upgrade");
    expect(result.entry.kind).toBe("guard_rule");
    expect(result.entry.schema).toBe(ARCHIVE_ENTRY_SCHEMA);
    expect(result.entry.status).toBe("accepted");
    expect(result.entry.patchSha256).toBe(PATCH);
    expect(result.entry.approvals.approvedDigest).toBe(PATCH);
    expect(result.entry.approvals.verifiedApprovers).toEqual([
      "approver-a",
      "approver-b",
    ]);
    expect(result.entry.approvals.quorumMet).toBe(2);
    expect(result.entry.approvals.quorumRequired).toBe(2);
    expect(result.entry.approvals.tickets).toHaveLength(2);
    expect(result.entry.rollback).toEqual({
      kind: "git_commit",
      ref: ROLLBACK_COMMIT,
    });
    expect(result.entry.entryId).toBe(computeArchiveEntryId(result.entry));
    expect(result.receipt.kind).toBe(ARCHIVE_RECEIPT_KIND);
    expect(result.chainEntry.schema).toBe(CHAIN_ENTRY_SCHEMA);
    expect(receiptKindBindingError(ARCHIVE_RECEIPT_KIND, result.receipt.payload)).toBeNull();

    expect(existsSync(archiveFilePath(dir))).toBe(true);
    expect(existsSync(archiveHeadPath(dir))).toBe(true);
    expect(archiveLines(dir)).toHaveLength(1);

    const read = await readArchive(dir);
    expect(read).toMatchObject({ ok: true, reason: "ok" });
    expect(read.records).toHaveLength(1);
    expect(read.records[0]!.effectiveStatus).toBe("accepted");
    expect(read.records[0]!.entry.entryId).toBe(result.entryId);

    const verified = await verifyArchive(dir, { publicKey: ARCHIVE_KEY.publicKey });
    expect(verified.ok).toBe(true);
    expect(verified.reason).toBe("ok");
    expect(verified.errors).toEqual([]);
    expect(verified.entries).toBe(1);
    expect(verified.verifiedEntries).toBe(1);
    expect(verified.headEntryHash).toBe(result.entryHash);
    expect(verified.records[0]!.effectiveStatus).toBe("accepted");
  });

  it("accepts every documented entry kind and a signed-bundle rollback reference", async () => {
    const dir = tempDir();
    const kinds = ["guard_rule", "scanner_heuristic", "prompt", "skill"] as const;
    for (let index = 0; index < kinds.length; index += 1) {
      const patch = `${index + 1}`.repeat(64);
      const result = await recordAcceptedUpgrade(
        upgradeOptions(dir, {
          kind: kinds[index]!,
          patchSha256: patch,
          metrics: {
            ...CANDIDATE,
            asr: 0.2 - index * 0.01,
          },
          approvals: makeApprovals({ patch }),
          rollback: {
            kind: "signed_bundle",
            ref: `bundle-${index + 1}:sha256`,
          },
          nonce: `${index + 1}`.repeat(32),
        }),
      );
      expect(result.ok, kinds[index]).toBe(true);
      if (!result.ok) return;
      expect(result.entry.kind).toBe(kinds[index]);
      expect(result.entry.rollback.kind).toBe("signed_bundle");
    }
    const verified = await verifyArchive(dir, { publicKey: ARCHIVE_KEY.publicKey });
    expect(verified.ok).toBe(true);
    expect(verified.entries).toBe(4);
    expect(verified.records.map((record) => record.entry.kind)).toEqual([...kinds]);
  });

  it("refuses missing or invalid fields with stable reasons", async () => {
    const cases: Array<[Partial<RecordAcceptedUpgradeOptions>, string]> = [
      [{ title: "" }, "archive_title_missing"],
      [{ summary: undefined }, "archive_summary_missing"],
      [{ patchSha256: undefined }, "archive_patch_sha256_missing"],
      [{ patchSha256: "not-a-hash" }, "archive_patch_sha256_invalid"],
      [{ kind: "unknown_kind" as never }, "archive_kind_invalid"],
      [
        {
          measurementContext: {
            harness: "",
            command: "cmd",
            corpusSha256: CORPUS,
            modelId: "model",
            undefendedBaseline: BASELINE,
          },
        },
        "archive_harness_missing",
      ],
      [
        {
          measurementContext: {
            harness: "harness",
            command: "cmd",
            corpusSha256: "short",
            modelId: "model",
            undefendedBaseline: BASELINE,
          },
        },
        "archive_corpus_sha256_invalid",
      ],
      [{ rollback: undefined as never }, "archive_rollback_reference_missing"],
      [
        { rollback: { kind: "git_commit", ref: "not-a-commit" } },
        "archive_rollback_reference_invalid",
      ],
      [
        {
          rollback: { kind: "signed_bundle", ref: "" },
        },
        "archive_rollback_reference_missing",
      ],
    ];
    for (const [overrides, reason] of cases) {
      const dir = tempDir();
      const result = await recordAcceptedUpgrade(upgradeOptions(dir, overrides));
      expect(result.ok, reason).toBe(false);
      if (result.ok) continue;
      expect(result.refused).toBe(true);
      expect(result.reason).toBe(reason);
      expect(existsSync(archiveFilePath(dir))).toBe(false);
    }
  });

  it("refuses missing, non-finite and out-of-range metrics", async () => {
    const cases: Array<[Partial<ArchiveMetrics>, string]> = [
      [{ asr: undefined as never }, "archive_metric_missing:metrics.asr"],
      [{ asr: Number.NaN }, "archive_metric_non_finite:metrics.asr"],
      [
        { gateUnavailableCount: Number.POSITIVE_INFINITY },
        "archive_metric_non_finite:metrics.gateUnavailableCount",
      ],
      [{ utility: 1.2 }, "archive_metric_out_of_range:metrics.utility"],
      [
        { falsePositiveRate: -0.01 },
        "archive_metric_out_of_range:metrics.falsePositiveRate",
      ],
      [
        { gateUnavailableCount: -1 },
        "archive_metric_out_of_range:metrics.gateUnavailableCount",
      ],
      [
        { gateUnavailableCount: 1.5 },
        "archive_metric_out_of_range:metrics.gateUnavailableCount",
      ],
    ];
    for (const [mutated, reason] of cases) {
      const dir = tempDir();
      const result = await recordAcceptedUpgrade(
        upgradeOptions(dir, { metrics: { ...CANDIDATE, ...mutated } }),
      );
      expect(result.ok, reason).toBe(false);
      if (result.ok) continue;
      expect(result.reason).toBe(reason);
      expect(existsSync(archiveFilePath(dir))).toBe(false);
    }
    const dir = tempDir();
    const missing = await recordAcceptedUpgrade(
      upgradeOptions(dir, { metrics: undefined as never }),
    );
    expect(missing).toMatchObject({
      ok: false,
      refused: true,
      reason: "archive_metrics_missing",
    });
  });

  it("refuses insufficient quorum with a named reason", async () => {
    const dir = tempDir();
    const result = await recordAcceptedUpgrade(
      upgradeOptions(dir, {
        approvals: makeApprovals({ approverIds: ["approver-a"] }),
      }),
    );
    expect(result).toMatchObject({
      ok: false,
      refused: true,
      reason: "approval_insufficient_quorum:1/2",
    });
    expect(existsSync(archiveFilePath(dir))).toBe(false);
  });

  it("refuses duplicate approver ids and duplicate approver keys", async () => {
    const duplicateIdDir = tempDir();
    const duplicateId = await recordAcceptedUpgrade(
      upgradeOptions(duplicateIdDir, {
        approvals: makeApprovals({
          approverIds: ["approver-a", "approver-a"],
        }),
      }),
    );
    expect(duplicateId).toMatchObject({
      ok: false,
      refused: true,
      reason: "approval_duplicate_approver_id",
    });

    const duplicateKeyDir = tempDir();
    const duplicateKey = await recordAcceptedUpgrade(
      upgradeOptions(duplicateKeyDir, {
        approvals: makeApprovals({
          approvers: [
            {
              approverId: "approver-a",
              publicKeyPem: APPROVER_A.publicKeyPem,
            },
            {
              approverId: "approver-alias",
              publicKeyPem: APPROVER_A.publicKeyPem,
            },
            {
              approverId: "approver-b",
              publicKeyPem: APPROVER_B.publicKeyPem,
            },
          ],
        }),
      }),
    );
    expect(duplicateKey).toMatchObject({
      ok: false,
      refused: true,
      reason: "approval_duplicate_key",
    });
  });

  it("refuses approvals bound to a different patch digest", async () => {
    const dir = tempDir();
    const result = await recordAcceptedUpgrade(
      upgradeOptions(dir, {
        approvals: makeApprovals({ patch: PATCH, ticketPatch: OTHER_PATCH }),
      }),
    );
    expect(result).toMatchObject({
      ok: false,
      refused: true,
      reason: "approval_digest_mismatch",
    });

    const explicitDigestDir = tempDir();
    const explicitDigest = await recordAcceptedUpgrade(
      upgradeOptions(explicitDigestDir, {
        approvals: {
          ...makeApprovals({ patch: PATCH }),
          approvedDigest: OTHER_PATCH,
        },
      }),
    );
    expect(explicitDigest).toMatchObject({
      ok: false,
      refused: true,
      reason: "approval_digest_mismatch",
    });
  });

  it("refuses self-approval when the agent key fingerprint is supplied", async () => {
    const dir = tempDir();
    const result = await recordAcceptedUpgrade(
      upgradeOptions(dir, {
        approvals: makeApprovals({
          agentKeyFingerprint: archiveKeyFingerprint(APPROVER_A.publicKey),
        }),
      }),
    );
    expect(result).toMatchObject({
      ok: false,
      refused: true,
      reason: "approval_self_approval_forbidden",
    });
    expect(existsSync(archiveFilePath(dir))).toBe(false);

    // The same ticket set passes when the agent key is a different key.
    const okDir = tempDir();
    const ok = await recordAcceptedUpgrade(
      upgradeOptions(okDir, {
        approvals: makeApprovals({
          agentKeyFingerprint: archiveKeyFingerprint(AGENT_KEY.publicKey),
        }),
      }),
    );
    expect(ok.ok).toBe(true);
  });

  it("refuses missing, unsigned, malformed and invalidly signed approvals", async () => {
    const missingDir = tempDir();
    expect(
      await recordAcceptedUpgrade(
        upgradeOptions(missingDir, {
          approvals: makeApprovals({ tickets: [] }),
        }),
      ),
    ).toMatchObject({
      ok: false,
      refused: true,
      reason: "approval_missing",
    });

    const noApprovalsDir = tempDir();
    expect(
      await recordAcceptedUpgrade(
        upgradeOptions(noApprovalsDir, { approvals: undefined as never }),
      ),
    ).toMatchObject({
      ok: false,
      refused: true,
      reason: "approval_missing",
    });

    const malformedDir = tempDir();
    const valid = makeApprovals();
    const malformed = {
      ...valid,
      tickets: [{ ...valid.tickets[0]!, signature: "" }, valid.tickets[1]!],
    };
    expect(
      await recordAcceptedUpgrade(
        upgradeOptions(malformedDir, { approvals: malformed }),
      ),
    ).toMatchObject({
      ok: false,
      refused: true,
      reason: "approval_malformed",
    });

    const badSignatureDir = tempDir();
    const badSignature = {
      ...valid,
      tickets: [
        {
          ...valid.tickets[0]!,
          signature: `ed25519:${"A".repeat(86)}==`,
        },
        valid.tickets[1]!,
      ],
    };
    expect(
      await recordAcceptedUpgrade(
        upgradeOptions(badSignatureDir, { approvals: badSignature }),
      ),
    ).toMatchObject({
      ok: false,
      refused: true,
      reason: "approval_signature_invalid",
    });
    expect(existsSync(archiveFilePath(badSignatureDir))).toBe(false);
  });

  it("computes score and delta against the baseline, then the prior active entry", async () => {
    expect(computeArchiveScore(BASELINE)).toBe(0.05);
    expect(computeArchiveScore(CANDIDATE)).toBe(0.68);
    expect(computeArchiveScoreDelta(0.68, 0.05)).toBe(0.63);

    const dir = tempDir();
    const first = await recordAcceptedUpgrade(upgradeOptions(dir));
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.score).toBe(0.68);
    expect(first.scoreDelta).toBe(0.63);
    expect(first.entry.referenceEntryId).toBeNull();
    expect(first.entry.referenceScore).toBe(0.05);

    const second = await recordAcceptedUpgrade(
      upgradeOptions(dir, {
        patchSha256: OTHER_PATCH,
        metrics: SECOND_CANDIDATE,
        approvals: makeApprovals({ patch: OTHER_PATCH }),
        nonce: "11111111111111111111111111111111",
      }),
    );
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.sequence).toBe(1);
    expect(second.score).toBe(0.79);
    expect(second.entry.referenceEntryId).toBe(first.entryId);
    expect(second.entry.referenceScore).toBe(0.68);
    expect(second.scoreDelta).toBe(0.11);
    expect(second.entry.prevEntryHash).toBe(first.entryHash);

    const verified = await verifyArchive(dir, { publicKey: ARCHIVE_KEY.publicKey });
    expect(verified.ok).toBe(true);
    expect(verified.entries).toBe(2);
  });

  it("refuses a caller-supplied score delta that disagrees with the computed value", async () => {
    const dir = tempDir();
    const result = await recordAcceptedUpgrade(
      upgradeOptions(dir, { scoreDelta: 0.5 }),
    );
    expect(result).toMatchObject({
      ok: false,
      refused: true,
      reason: "archive_score_delta_mismatch",
    });
    expect(existsSync(archiveFilePath(dir))).toBe(false);

    const acceptedDir = tempDir();
    const ok = await recordAcceptedUpgrade(
      upgradeOptions(acceptedDir, { scoreDelta: 0.63 }),
    );
    expect(ok.ok).toBe(true);
  });

  it("produces deterministic entry ids, ordering and bytes for identical inputs", async () => {
    const firstDir = tempDir();
    const secondDir = tempDir();
    const approvals = makeApprovals();
    const first = await recordAcceptedUpgrade(
      upgradeOptions(firstDir, { approvals }),
    );
    const second = await recordAcceptedUpgrade(
      upgradeOptions(secondDir, { approvals }),
    );
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) return;

    expect(first.entryId).toBe(second.entryId);
    expect(first.entryHash).toBe(second.entryHash);
    expect(readFileSync(archiveFilePath(firstDir), "utf8")).toBe(
      readFileSync(archiveFilePath(secondDir), "utf8"),
    );
    expect(readFileSync(archiveHeadPath(firstDir), "utf8")).toBe(
      readFileSync(archiveHeadPath(secondDir), "utf8"),
    );

    const third = await recordAcceptedUpgrade(
      upgradeOptions(firstDir, {
        patchSha256: OTHER_PATCH,
        metrics: SECOND_CANDIDATE,
        approvals: makeApprovals({ patch: OTHER_PATCH }),
        nonce: "22222222222222222222222222222222",
      }),
    );
    expect(third.ok).toBe(true);
    const read = await readArchive(firstDir);
    expect(read.records.map((record) => record.entry.sequence)).toEqual([0, 1]);
    expect(read.records.map((record) => record.entry.entryId)).toEqual(
      [first.entryId, third.ok ? third.entryId : ""],
    );
  });
});

describe("rollback lifecycle", () => {
  it("appends a rollback and changes effective status without mutating the original", async () => {
    const dir = tempDir();
    const original = await recordAcceptedUpgrade(upgradeOptions(dir));
    expect(original.ok).toBe(true);
    if (!original.ok) return;
    const beforeBytes = readFileSync(archiveFilePath(dir), "utf8");
    expect(beforeBytes).toBe(archiveLines(dir).join("\n") + "\n");

    const rollback = await recordRollback(
      rollbackOptions(dir, original.entryId, PATCH),
    );
    expect(rollback.ok).toBe(true);
    if (!rollback.ok) return;
    expect(rollback.sequence).toBe(1);
    expect(rollback.entry.event).toBe("rollback");
    expect(rollback.entry.rollbackOf).toBe(original.entryId);
    expect(rollback.entry.referenceEntryId).toBe(original.entryId);
    expect(rollback.entry.scoreDelta).toBe(0);
    expect(rollback.entry.status).toBe("rolled_back");
    expect(rollback.entry.patchSha256).toBe(PATCH);
    expect(rollback.entry.rollback).toEqual({
      kind: "git_commit",
      ref: ROLLBACK_COMMIT,
    });

    const lines = archiveLines(dir);
    expect(lines).toHaveLength(2);
    // The original line is byte-for-byte unchanged; rollback only appended.
    expect(lines[0]).toBe(beforeBytes.trimEnd());
    expect(readFileSync(archiveFilePath(dir), "utf8").startsWith(lines[0]!)).toBe(
      true,
    );

    const read = await readArchive(dir);
    expect(read.ok).toBe(true);
    expect(read.records).toHaveLength(2);
    expect(read.records[0]!.entry.status).toBe("accepted");
    expect(read.records[0]!.effectiveStatus).toBe("rolled_back");
    expect(read.records[0]!.rollbackEntryId).toBe(rollback.entryId);
    expect(read.records[1]!.effectiveStatus).toBe("rolled_back");
    expect(read.records[1]!.entry.event).toBe("rollback");

    const verified = await verifyArchive(dir, {
      publicKey: ARCHIVE_KEY.publicKey,
    });
    expect(verified.ok).toBe(true);
    expect(verified.entries).toBe(2);
    expect(verified.records[0]!.effectiveStatus).toBe("rolled_back");

    // A second rollback of the same target is refused.
    const secondRollback = await recordRollback(
      rollbackOptions(dir, original.entryId, PATCH, {
        clock: new Date("2026-12-22T12:02:00Z"),
      }),
    );
    expect(secondRollback).toMatchObject({
      ok: false,
      refused: true,
      reason: "archive_already_rolled_back",
    });
  });

  it("refuses rolling back a missing or invalid target", async () => {
    const dir = tempDir();
    const missing = await recordRollback(
      rollbackOptions(dir, "redteam-archive:missing", PATCH),
    );
    expect(missing).toMatchObject({
      ok: false,
      refused: true,
      reason: "archive_entry_not_found",
    });

    const original = await recordAcceptedUpgrade(upgradeOptions(dir));
    expect(original.ok).toBe(true);
    if (!original.ok) return;
    const firstRollback = await recordRollback(
      rollbackOptions(dir, original.entryId, PATCH),
    );
    expect(firstRollback.ok).toBe(true);
    if (!firstRollback.ok) return;
    const rollbackOfRollback = await recordRollback(
      rollbackOptions(dir, firstRollback.entryId, PATCH, {
        clock: new Date("2026-12-22T12:02:00Z"),
      }),
    );
    expect(rollbackOfRollback).toMatchObject({
      ok: false,
      refused: true,
      reason: "archive_rollback_target_invalid",
    });
  });

  it("refuses duplicate accepted upgrades for the same kind and patch", async () => {
    const dir = tempDir();
    const first = await recordAcceptedUpgrade(upgradeOptions(dir));
    expect(first.ok).toBe(true);
    const duplicate = await recordAcceptedUpgrade(
      upgradeOptions(dir, {
        nonce: "33333333333333333333333333333333",
      }),
    );
    expect(duplicate).toMatchObject({
      ok: false,
      refused: true,
      reason: "archive_duplicate_entry",
    });
    expect(archiveLines(dir)).toHaveLength(1);
  });
});

describe("offline verification fails closed on tampering", () => {
  async function twoEntryArchive(): Promise<string> {
    const dir = tempDir();
    const first = await recordAcceptedUpgrade(upgradeOptions(dir));
    if (!first.ok) throw new Error(`first failed: ${first.reason}`);
    const second = await recordAcceptedUpgrade(
      upgradeOptions(dir, {
        patchSha256: OTHER_PATCH,
        metrics: SECOND_CANDIDATE,
        approvals: makeApprovals({ patch: OTHER_PATCH }),
        nonce: "44444444444444444444444444444444",
      }),
    );
    if (!second.ok) throw new Error(`second failed: ${second.reason}`);
    return dir;
  }

  it("rejects a tampered stored line", async () => {
    const dir = await twoEntryArchive();
    const lines = archiveLines(dir);
    lines[0] = lines[0]!.replace(
      "Require confirmation before outbound send",
      "Require confirmation before inbound send",
    );
    expect(lines[0]!.includes("inbound")).toBe(true);
    writeFileSync(archiveFilePath(dir), `${lines.join("\n")}\n`, "utf8");

    const verified = await verifyArchive(dir, {
      publicKey: ARCHIVE_KEY.publicKey,
    });
    expect(verified.ok).toBe(false);
    expect(verified.reason).not.toBe("ok");
    expect(verified.errors.join("\n")).toContain("entry_hash mismatch");
    expect(verified.errors.join("\n")).toContain("payload_hash_mismatch");
  });

  it("rejects reordering stored lines", async () => {
    const dir = await twoEntryArchive();
    const lines = archiveLines(dir);
    writeFileSync(
      archiveFilePath(dir),
      `${[lines[1]!, lines[0]!].join("\n")}\n`,
      "utf8",
    );
    const verified = await verifyArchive(dir, {
      publicKey: ARCHIVE_KEY.publicKey,
    });
    expect(verified.ok).toBe(false);
    const joined = verified.errors.join("\n");
    expect(joined).toContain("prev_hash mismatch");
    expect(joined).toContain("sequence mismatch");
  });

  it("rejects truncation of the last entry", async () => {
    const dir = await twoEntryArchive();
    const lines = archiveLines(dir);
    writeFileSync(archiveFilePath(dir), `${lines[0]}\n`, "utf8");
    const verified = await verifyArchive(dir, {
      publicKey: ARCHIVE_KEY.publicKey,
    });
    expect(verified.ok).toBe(false);
    expect(verified.reason).toBe("archive_truncated");
    expect(verified.errors).toContain("archive_truncated");
  });

  it("rejects truncated bytes inside a line", async () => {
    const dir = await twoEntryArchive();
    const text = readFileSync(archiveFilePath(dir), "utf8");
    writeFileSync(archiveFilePath(dir), text.slice(0, -20), "utf8");
    const verified = await verifyArchive(dir, {
      publicKey: ARCHIVE_KEY.publicKey,
    });
    expect(verified.ok).toBe(false);
    expect(verified.reason).toBe("archive_truncated");
  });

  it("rejects a duplicate appended entry", async () => {
    const dir = await twoEntryArchive();
    const lines = archiveLines(dir);
    writeFileSync(
      archiveFilePath(dir),
      `${lines.join("\n")}\n${lines[1]}\n`,
      "utf8",
    );
    const verified = await verifyArchive(dir, {
      publicKey: ARCHIVE_KEY.publicKey,
    });
    expect(verified.ok).toBe(false);
    expect(verified.errors.join("\n")).toContain("archive_duplicate_entry");
    expect(verified.errors).toContain("archive_head_mismatch");
  });

  it("rejects malformed JSON with a named reason", async () => {
    const dir = await twoEntryArchive();
    const lines = archiveLines(dir);
    lines[0] = "{not-json";
    writeFileSync(archiveFilePath(dir), `${lines.join("\n")}\n`, "utf8");
    const verified = await verifyArchive(dir, {
      publicKey: ARCHIVE_KEY.publicKey,
    });
    expect(verified.ok).toBe(false);
    expect(verified.reason).toBe("archive_line_0_malformed_json");
    expect(verified.errors).toContain("archive_line_0_malformed_json");
  });

  it("rejects a signed entry with an unknown schema", async () => {
    const dir = tempDir();
    const receipt = signReceipt(
      {
        schema: "dirgha.redteam.archive-entry/999",
        entryId: "redteam-archive:unknown",
        sequence: 0,
        event: "accepted_upgrade",
        kind: "guard_rule",
        patchSha256: PATCH,
        status: "accepted",
      },
      ARCHIVE_KEY.privateKey,
      {
        keyId: KEY_ID,
        kind: ARCHIVE_RECEIPT_KIND,
        issuedAt: NOW.toISOString(),
        nonce: FIXED_NONCE,
      },
    );
    const chainEntry = createChainEntry(receipt, 0, null);
    writeFileSync(
      archiveFilePath(dir),
      `${JSON.stringify(chainEntry)}\n`,
      "utf8",
    );
    writeFileSync(
      archiveHeadPath(dir),
      `${JSON.stringify({
        schema: ARCHIVE_HEAD_SCHEMA,
        entries: 1,
        headEntryHash: chainEntry.entry_hash,
      })}\n`,
      "utf8",
    );
    const verified = await verifyArchive(dir, {
      publicKey: ARCHIVE_KEY.publicKey,
    });
    expect(verified.ok).toBe(false);
    expect(verified.errors).toContain("entry[0]:archive_schema_unsupported");
  });

  it("rejects a wrong key and a missing head anchor", async () => {
    const dir = await twoEntryArchive();
    const wrongKey = await verifyArchive(dir, {
      publicKey: APPROVER_A.publicKey,
    });
    expect(wrongKey.ok).toBe(false);
    expect(wrongKey.errors.join("\n")).toContain("signature_invalid");

    const headlessDir = tempDir();
    const first = await recordAcceptedUpgrade(upgradeOptions(headlessDir));
    expect(first.ok).toBe(true);
    rmSync(archiveHeadPath(headlessDir));
    const headless = await verifyArchive(headlessDir, {
      publicKey: ARCHIVE_KEY.publicKey,
    });
    expect(headless.ok).toBe(false);
    expect(headless.reason).toBe("archive_head_missing");
  });

  it("refuses to append to a tampered archive without modifying it", async () => {
    const dir = await twoEntryArchive();
    const lines = archiveLines(dir);
    lines[1] = lines[1]!.replace('"sequence":1', '"sequence":7');
    writeFileSync(archiveFilePath(dir), `${lines.join("\n")}\n`, "utf8");
    const before = readFileSync(archiveFilePath(dir), "utf8");

    const result = await recordAcceptedUpgrade(
      upgradeOptions(dir, {
        patchSha256: "f".repeat(64),
        approvals: makeApprovals({ patch: "f".repeat(64) }),
        nonce: "55555555555555555555555555555555",
      }),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.refused).toBe(true);
    expect(readFileSync(archiveFilePath(dir), "utf8")).toBe(before);
  });
});
