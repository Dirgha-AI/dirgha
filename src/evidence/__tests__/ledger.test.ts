/**
 * Offline tests for the local canonical evidence ledger.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateEd25519Keypair } from "../../safety/lokahi-crypto.js";
import { EvidenceLedger } from "../ledger.js";

const DIGEST = `sha256:${"a".repeat(64)}`;
const directories: string[] = [];
const signer = generateEd25519Keypair();

async function tempLedger(): Promise<{ ledger: EvidenceLedger; directory: string }> {
  const directory = await mkdtemp(join(tmpdir(), "dirgha-evidence-ledger-"));
  directories.push(directory);
  // Ledger and checkpoint live in different directories under one temp
  // container, so cleanup removes both and the checkpoint is never inside
  // the ledger directory.
  return {
    ledger: new EvidenceLedger(join(directory, "ledger", "evidence.jsonl"), {
      checkpointPath: join(directory, "checkpoint", "evidence.checkpoint.json"),
    }),
    directory,
  };
}

function input(receiptId = "dr_1", actionId = "act_1") {
  return {
    receiptId,
    actionId,
    actionDigest: DIGEST,
    decision: "ALLOW" as const,
    reasonCode: "POLICY_ALLOW",
    policy: { id: "test-policy/1", digest: DIGEST },
    approvals: [],
    obligations: [],
    evidenceRefs: [],
    outcomeRef: null,
    issuedAt: "2026-12-08T00:00:00Z",
  };
}

afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

describe("EvidenceLedger", () => {
  it("returns an empty bundle when no ledger exists", async () => {
    const { ledger } = await tempLedger();
    expect(await ledger.read()).toEqual([]);
    expect((await ledger.export()).receipts).toEqual([]);
  });

  it("appends signed canonical JSONL and verifies offline", async () => {
    const { ledger } = await tempLedger();
    const receipt = await ledger.append(input(), signer.privateKeyPem, "test-key-1");

    expect(receipt.signature?.alg).toBe("Ed25519");
    const raw = await readFile(ledger.path, "utf8");
    expect(raw.trim().split("\n")).toHaveLength(1);
    expect(JSON.parse(raw).receiptId).toBe("dr_1");
    expect(await ledger.verify(signer.publicKeyPem)).toEqual({ ok: true, errors: [], verified: 1 });
  });

  it("refuses duplicate receipt ids", async () => {
    const { ledger } = await tempLedger();
    await ledger.append(input(), signer.privateKeyPem, "test-key-1");
    await expect(ledger.append(input(), signer.privateKeyPem, "test-key-1")).rejects.toThrow(/already exists/);
  });

  it("detects tampering after the signature is written", async () => {
    const { ledger } = await tempLedger();
    await ledger.append(input(), signer.privateKeyPem, "test-key-1");
    const raw = await readFile(ledger.path, "utf8");
    const document = JSON.parse(raw);
    document.decision = "DENY";
    await writeFile(ledger.path, `${JSON.stringify(document)}\n`, "utf8");

    const result = await ledger.verify(signer.publicKeyPem);
    expect(result.ok).toBe(false);
    expect(result.verified).toBe(0);
    expect(JSON.stringify(result.errors)).toContain("tampered field: decision");
  });

  it("fails verification with the wrong public key", async () => {
    const { ledger } = await tempLedger();
    await ledger.append(input(), signer.privateKeyPem, "test-key-1");
    const other = generateEd25519Keypair();
    expect((await ledger.verify(other.publicKeyPem)).ok).toBe(false);
  });
});
