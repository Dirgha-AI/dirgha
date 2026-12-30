/**
 * Test-time canonical receipt recorder.
 *
 * When `DIRGHA_RECEIPT_RECORD_DIR` is set, every canonical `dirgha.receipt/v1`
 * emitted by `signReceipt` is appended to a per-process JSONL log as a hash
 * chain: each line carries a `dirgha.receipt-chain-entry/v1` entry plus the
 * raw Ed25519 public key of the signer. The chain binds each emitted receipt
 * to the previous one (`prev_hash` -> `entry_hash`), and the public key lets
 * the verifier check the Ed25519 signature offline without a trust store.
 *
 * CI sets the variable around the test run and verifies the recorded log with
 * `scripts/verify-test-receipts.mjs` in the same run. When the variable is
 * unset, recording is a no-op and `signReceipt` does no I/O.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { createPublicKey, randomBytes } from "node:crypto";
import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import {
  canonicalizeJcs,
  publicKeyRawBytes,
  sha256Hex,
  toPrivateKeyObject,
  type CryptoKeyInput,
} from "./canonical.js";
import {
  CHAIN_ENTRY_SCHEMA,
  type CanonicalReceipt,
  type ChainEntry,
} from "./schema.js";

/** Set to a writable directory to record every emitted canonical receipt. */
export const RECEIPT_RECORD_DIR_ENV = "DIRGHA_RECEIPT_RECORD_DIR";

/** One JSONL line in a recorded receipt log. */
export const RECEIPT_RECORD_SCHEMA = "dirgha.receipt-record/v1" as const;

export interface ReceiptRecord {
  schema: typeof RECEIPT_RECORD_SCHEMA;
  entry: ChainEntry;
  /** Standard base64 of the signer's raw 32-byte Ed25519 public key. */
  public_key: string;
}

interface RecorderState {
  dir: string;
  file: string;
  seq: number;
  prevHash: string | null;
}

let state: RecorderState | null = null;

/**
 * Raw Ed25519 public key (standard base64) derived from a signing key. The
 * key is first coerced as a private key so a raw 32-byte seed is not mistaken
 * for a public key.
 */
export function signerPublicKeyBase64(privateKey: CryptoKeyInput): string {
  const key = toPrivateKeyObject(privateKey);
  return publicKeyRawBytes(createPublicKey(key)).toString("base64");
}

function chainEntryHash(
  seq: number,
  prevHash: string | null,
  receipt: CanonicalReceipt,
): string {
  return sha256Hex(
    canonicalizeJcs({
      schema: CHAIN_ENTRY_SCHEMA,
      seq,
      prev_hash: prevHash,
      receipt,
    }),
  );
}

/**
 * Append one emitted canonical receipt to the record log when
 * `DIRGHA_RECEIPT_RECORD_DIR` is set. Writes fail closed: a recording error
 * throws out of `signReceipt` instead of silently dropping a receipt the CI
 * gate is supposed to verify.
 */
export function recordCanonicalReceipt(
  receipt: CanonicalReceipt,
  privateKey: CryptoKeyInput,
): void {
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
  const entry: ChainEntry = {
    schema: CHAIN_ENTRY_SCHEMA,
    seq: state.seq,
    prev_hash: state.prevHash,
    receipt,
    entry_hash: chainEntryHash(state.seq, state.prevHash, receipt),
  };
  const record: ReceiptRecord = {
    schema: RECEIPT_RECORD_SCHEMA,
    entry,
    public_key: signerPublicKeyBase64(privateKey),
  };
  appendFileSync(state.file, `${JSON.stringify(record)}\n`, "utf8");
  state.seq += 1;
  state.prevHash = entry.entry_hash;
}

/** Clear the per-process chain state (tests that switch record directories). */
export function resetReceiptRecorder(): void {
  state = null;
}
