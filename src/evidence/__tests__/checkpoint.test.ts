/**
 * Signed-checkpoint tests: appends cover the ledger prefix, and deleting
 * the last N records (prefix truncation) fails verification with
 * `truncated` even though every remaining receipt still verifies.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateEd25519Keypair } from "../../safety/lokahi-crypto.js";
import { EvidenceLedger, evidenceCheckpointPath } from "../ledger.js";
import {
  createEvidenceCheckpoint,
  signEvidenceCheckpoint,
  verifyBundle,
  verifyEvidenceCheckpoint,
  type DecisionReceiptInput,
} from "../index.js";

const DIGEST = `sha256:${"a".repeat(64)}`;
const directories: string[] = [];
const signer = generateEd25519Keypair();

function input(receiptId: string, actionId: string): DecisionReceiptInput {
  return {
    receiptId,
    actionId,
    actionDigest: DIGEST,
    decision: "ALLOW",
    reasonCode: "POLICY_ALLOW",
    policy: { id: "test-policy/1", digest: DIGEST },
    approvals: [],
    obligations: [],
    evidenceRefs: [],
    outcomeRef: null,
    issuedAt: "2026-12-10T00:00:00Z",
  };
}

async function tempLedger(): Promise<{ ledger: EvidenceLedger; directory: string }> {
  const directory = await mkdtemp(join(tmpdir(), "dirgha-evidence-checkpoint-"));
  directories.push(directory);
  return {
    ledger: new EvidenceLedger(join(directory, "ledger", "evidence.jsonl"), {
      checkpointPath: join(directory, "checkpoint", "evidence.checkpoint.json"),
    }),
    directory,
  };
}

async function seededLedger(count = 3): Promise<EvidenceLedger> {
  const { ledger } = await tempLedger();
  for (let index = 1; index <= count; index += 1) {
    await ledger.append(input(`dr_${index}`, `act_${index}`), signer.privateKeyPem, "test-key-1");
  }
  return ledger;
}

/** Rewrite the ledger file keeping only the first `keep` lines. */
async function truncateLedger(ledger: EvidenceLedger, keep: number): Promise<void> {
  const lines = (await readFile(ledger.path, "utf8")).trim().split("\n");
  await writeFile(ledger.path, `${lines.slice(0, keep).join("\n")}\n`, "utf8");
}

afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

describe("evidence ledger checkpoints", () => {
  it("writes a signed checkpoint outside the ledger directory on append", async () => {
    const ledger = await seededLedger(3);

    expect(ledger.checkpointPath).not.toContain(join("ledger", "evidence.checkpoint.json"));
    const checkpoint = await ledger.readCheckpoint();
    expect(checkpoint).toMatchObject({
      schema: "dirgha.evidence-checkpoint/1",
      count: 3,
      issuer: expect.stringMatching(/^key:sha256:[a-f0-9]{64}$/),
      signature: { alg: "Ed25519", kid: "test-key-1" },
    });
    expect(checkpoint?.headDigest).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(checkpoint?.chainDigest).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(verifyEvidenceCheckpoint(checkpoint, signer.publicKeyPem)).toEqual({
      ok: true,
      errors: [],
    });
    expect(await ledger.verify(signer.publicKeyPem)).toEqual({
      ok: true,
      errors: [],
      verified: 3,
    });
  });

  it.each([
    [2, 2],
    [1, 1],
    [0, 0],
  ])("fails with truncated when the last records are deleted (keep %i)", async (keep, verified) => {
    const ledger = await seededLedger(3);
    await truncateLedger(ledger, keep);

    const result = await ledger.verify(signer.publicKeyPem);
    expect(result.ok).toBe(false);
    expect(result.verified).toBe(verified);
    expect(JSON.stringify(result.errors)).toContain("truncated");
    expect(JSON.stringify(result.errors)).toContain("covers 3 receipts");
  });

  it("detects truncation in an exported JSON bundle", async () => {
    const ledger = await seededLedger(3);
    const bundle = await ledger.export();
    expect(bundle.checkpoint?.count).toBe(3);

    const truncated = { ...bundle, receipts: bundle.receipts.slice(0, 2) };
    const result = verifyBundle(truncated, signer.publicKeyPem);
    expect(result.ok).toBe(false);
    expect(JSON.stringify(result.errors)).toContain("truncated");

    // The untruncated bundle round-trips through JSON and verifies.
    const restored = JSON.parse(JSON.stringify(bundle)) as typeof bundle;
    expect(verifyBundle(restored, signer.publicKeyPem)).toEqual({
      ok: true,
      errors: [],
      verified: 3,
    });
  });

  it("rejects a checkpoint whose count was edited after signing", async () => {
    const ledger = await seededLedger(3);
    const checkpoint = (await ledger.readCheckpoint())!;
    const edited = { ...checkpoint, count: 1 };
    await writeFile(ledger.checkpointPath, `${JSON.stringify(edited)}\n`, "utf8");
    await truncateLedger(ledger, 1);

    const result = await ledger.verify(signer.publicKeyPem);
    expect(result.ok).toBe(false);
    expect(JSON.stringify(result.errors)).toContain("checkpoint signature verification failed");
  });

  it("rejects a checkpoint under the wrong public key", async () => {
    const ledger = await seededLedger(1);
    const other = generateEd25519Keypair();
    const result = await ledger.verify(other.publicKeyPem);
    expect(result.ok).toBe(false);
    expect(JSON.stringify(result.errors)).toContain("checkpoint issuer does not match");
  });

  it("keeps verifying a legacy ledger with no checkpoint file", async () => {
    const ledger = await seededLedger(2);
    await rm(ledger.checkpointPath, { force: true });
    await truncateLedger(ledger, 1);

    // No checkpoint: the remaining prefix verifies (legacy behaviour,
    // documented limitation). New ledgers always write one on append.
    expect(await ledger.verify(signer.publicKeyPem)).toEqual({
      ok: true,
      errors: [],
      verified: 1,
    });

    // writeCheckpoint is the explicit close/flush path for legacy ledgers.
    await ledger.writeCheckpoint(signer.privateKeyPem, "test-key-1");
    const result = await ledger.verify(signer.publicKeyPem);
    expect(result).toEqual({ ok: true, errors: [], verified: 1 });
  });

  it("derives the default checkpoint path outside the ledger directory", () => {
    const ledgerPath = join("home", ".dirgha", "evidence", "abc123.jsonl");
    const checkpointPath = evidenceCheckpointPath(ledgerPath);
    expect(checkpointPath).toContain(join(".dirgha", "evidence-checkpoints"));
    expect(checkpointPath).toContain("abc123.checkpoint.json");
    expect(checkpointPath).not.toContain(join("evidence", "abc123"));
  });

  it("signs and verifies a standalone checkpoint over receipts", async () => {
    const ledger = await seededLedger(2);
    const receipts = await ledger.read();
    const checkpoint = signEvidenceCheckpoint(
      createEvidenceCheckpoint(receipts, "2026-12-10T00:00:00Z"),
      signer.privateKeyPem,
      "test-key-1",
    );
    expect(verifyEvidenceCheckpoint(checkpoint, signer.publicKeyPem).ok).toBe(true);
    expect(
      verifyEvidenceCheckpoint(checkpoint, generateEd25519Keypair().publicKeyPem).ok,
    ).toBe(false);
  });
});
