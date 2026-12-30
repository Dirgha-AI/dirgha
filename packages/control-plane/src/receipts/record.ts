/**
 * Test-time canonical receipt recorder for the control plane.
 *
 * Mirrors `src/receipts/record.ts`: when `DIRGHA_RECEIPT_RECORD_DIR` is set,
 * every `dirgha.receipt/v1` signed by `signCanonicalReceipt` is appended to a
 * per-process hash-chained JSONL log (`dirgha.receipt-record/v1`) carrying
 * the signer's raw Ed25519 public key, so `scripts/verify-test-receipts.mjs`
 * verifies the receipts the control-plane tests emitted in the same CI run.
 * When the variable is unset, recording is a no-op.
 */

import { appendFileSync, mkdirSync } from "node:fs";
import { createPrivateKey, createPublicKey, randomBytes } from "node:crypto";
import { join } from "node:path";
import { canonicalizeJcs, sha256Hex } from "../lib/crypto.ts";
import type { CanonicalReceipt } from "./canonical.ts";

export const RECEIPT_RECORD_DIR_ENV = "DIRGHA_RECEIPT_RECORD_DIR";
export const RECEIPT_RECORD_SCHEMA = "dirgha.receipt-record/v1";
const CHAIN_ENTRY_SCHEMA = "dirgha.receipt-chain-entry/v1";

let state: { dir: string; file: string; seq: number; prevHash: string | null } | null = null;

function publicKeyRawBase64(privateKeyPem: string): string {
  const jwk = createPublicKey(createPrivateKey(privateKeyPem)).export({ format: "jwk" }) as { x?: string };
  if (typeof jwk.x !== "string") throw new Error("key is not an Ed25519 public key");
  const raw = Buffer.from(jwk.x, "base64url");
  if (raw.length !== 32) throw new Error("key is not an Ed25519 public key");
  return raw.toString("base64");
}

/** Append one emitted canonical receipt when `DIRGHA_RECEIPT_RECORD_DIR` is set. */
export function recordCanonicalReceipt(receipt: CanonicalReceipt, privateKeyPem: string): void {
  const dir = process.env[RECEIPT_RECORD_DIR_ENV];
  if (!dir) return;
  if (state === null || state.dir !== dir) {
    mkdirSync(dir, { recursive: true });
    state = {
      dir,
      file: join(dir, `receipts-${process.pid}-${randomBytes(6).toString("hex")}.jsonl`),
      seq: 0,
      prevHash: null,
    };
  }
  const entryHash = sha256Hex(
    canonicalizeJcs({ schema: CHAIN_ENTRY_SCHEMA, seq: state.seq, prev_hash: state.prevHash, receipt }),
  );
  const record = {
    schema: RECEIPT_RECORD_SCHEMA,
    entry: { schema: CHAIN_ENTRY_SCHEMA, seq: state.seq, prev_hash: state.prevHash, receipt, entry_hash: entryHash },
    public_key: publicKeyRawBase64(privateKeyPem),
  };
  appendFileSync(state.file, `${JSON.stringify(record)}\n`, "utf8");
  state.seq += 1;
  state.prevHash = entryHash;
}

/** Clear the per-process chain state (tests that switch record directories). */
export function resetReceiptRecorder(): void {
  state = null;
}
