/**
 * Tests for the test-time receipt recorder and its CI verifier: schema,
 * payload digest, Ed25519 signature and chain linkage for every emitted
 * `dirgha.receipt/v1`. Licensed under the Apache License, Version 2.0.
 */

import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as receipts from "../index.js";
import {
  RECEIPT_RECORD_DIR_ENV,
  RECEIPT_RECORD_SCHEMA,
  createReceiptChain,
  publicKeyRawBytes,
  resetReceiptRecorder,
  signReceipt,
  toPrivateKeyObject,
  toPublicKeyObject,
  type CanonicalReceipt,
} from "../index.js";
import {
  validateAgainstSchema,
  verifyRecordDirectory,
  verifyRecordText,
} from "../../../scripts/verify-test-receipts.mjs";

const SCHEMA = JSON.parse(
  readFileSync(resolve(process.cwd(), "src/receipts/schema/dirgha.receipt.v1.schema.json"), "utf8"),
) as Record<string, unknown>;
const ORIGINAL_DIR = process.env[RECEIPT_RECORD_DIR_ENV];
const PRIVATE_KEY = toPrivateKeyObject(Buffer.alloc(32, 0x5a));
const PUBLIC_KEY = toPublicKeyObject(PRIVATE_KEY);
const PUBLIC_KEY_B64 = publicKeyRawBytes(PUBLIC_KEY).toString("base64");
const DIST_INDEX = resolve(process.cwd(), "dist", "receipts", "index.js");
const VERIFY_SCRIPT = resolve(process.cwd(), "scripts", "verify-test-receipts.mjs");

const createdDirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "dirgha-receipt-record-"));
  createdDirs.push(dir);
  return dir;
}

function emit(count: number): CanonicalReceipt[] {
  return Array.from({ length: count }, (_, index) =>
    signReceipt(
      { action_id: `act-${index}`, decision: "ALLOW" },
      PRIVATE_KEY,
      {
        keyId: "record-key-1",
        kind: "decision",
        nonce: `nonce-${String(index).padStart(12, "0")}`,
        issuedAt: "2026-12-30T00:00:00Z",
      },
    ),
  );
}

interface RecordedLine {
  schema: string;
  public_key: string;
  entry: {
    schema: string;
    seq: number;
    prev_hash: string | null;
    entry_hash: string;
    receipt: CanonicalReceipt;
  };
}

function recordLines(dir: string): RecordedLine[] {
  const files = readdirSync(dir).filter((name) => name.endsWith(".jsonl"));
  expect(files).toHaveLength(1);
  return readFileSync(join(dir, files[0]!), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as RecordedLine);
}

function writeLog(lines: unknown[]): string {
  const dir = tempDir();
  writeFileSync(join(dir, "receipts-test.jsonl"), `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`);
  return dir;
}

beforeEach(() => {
  process.env[RECEIPT_RECORD_DIR_ENV] = tempDir();
  resetReceiptRecorder();
});

afterEach(() => {
  if (ORIGINAL_DIR === undefined) delete process.env[RECEIPT_RECORD_DIR_ENV];
  else process.env[RECEIPT_RECORD_DIR_ENV] = ORIGINAL_DIR;
  resetReceiptRecorder();
  for (const dir of createdDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("canonical receipt recorder", () => {
  it("records every emitted receipt as a chained entry with the signer public key", () => {
    const dir = process.env[RECEIPT_RECORD_DIR_ENV]!;
    const emitted = emit(3);
    const lines = recordLines(dir);
    expect(lines).toHaveLength(3);
    expect(lines.map((line) => line.schema)).toEqual([
      RECEIPT_RECORD_SCHEMA,
      RECEIPT_RECORD_SCHEMA,
      RECEIPT_RECORD_SCHEMA,
    ]);
    expect(lines.map((line) => line.public_key)).toEqual([PUBLIC_KEY_B64, PUBLIC_KEY_B64, PUBLIC_KEY_B64]);
    expect(lines.map((line) => line.entry.receipt)).toEqual(emitted);
    expect(lines.map((line) => line.entry.seq)).toEqual([0, 1, 2]);
    expect(lines[0]!.entry.prev_hash).toBeNull();
    expect(lines[1]!.entry.prev_hash).toBe(lines[0]!.entry.entry_hash);
    expect(lines[2]!.entry.prev_hash).toBe(lines[1]!.entry.entry_hash);
    expect(lines.map((line) => line.entry)).toEqual(createReceiptChain(emitted));
  });

  it("does no I/O when the record directory is unset", () => {
    const dir = join(tempDir(), "unused");
    delete process.env[RECEIPT_RECORD_DIR_ENV];
    resetReceiptRecorder();
    expect(emit(1)[0]!.schema).toBe("dirgha.receipt/v1");
    expect(existsSync(dir)).toBe(false);
  });

  it("starts a fresh chain when the record directory changes", () => {
    const first = process.env[RECEIPT_RECORD_DIR_ENV]!;
    emit(1);
    const second = tempDir();
    process.env[RECEIPT_RECORD_DIR_ENV] = second;
    emit(2);
    expect(recordLines(first).map((line) => line.entry.seq)).toEqual([0]);
    expect(recordLines(second).map((line) => line.entry.seq)).toEqual([0, 1]);
  });
});

describe("verify-test-receipts", () => {
  it("verifies a recorded directory end to end", () => {
    emit(3);
    const dir = process.env[RECEIPT_RECORD_DIR_ENV]!;
    const result = verifyRecordDirectory(dir, { schema: SCHEMA, R: receipts });
    expect(result).toMatchObject({ ok: true, files: 1, receipts: 3, verified: 3, errors: [] });
  });

  it("validates the receipt against the published JSON Schema", () => {
    const [receipt] = emit(1);
    const base = receipt as unknown as Record<string, unknown>;
    expect(validateAgainstSchema(base, SCHEMA)).toEqual([]);
    expect(validateAgainstSchema({ ...base, extra: true }, SCHEMA).join(" ")).toContain(
      'unexpected field "extra"',
    );
    expect(validateAgainstSchema({ ...base, nonce: "short" }, SCHEMA).join(" ")).toContain(
      "shorter than 16",
    );
    expect(validateAgainstSchema({ ...base, schema: "other/v1" }, SCHEMA).join(" ")).toContain(
      "must equal",
    );
    expect(validateAgainstSchema({ ...base, signature: "abc" }, SCHEMA).join(" ")).toContain(
      "does not match",
    );
    expect(validateAgainstSchema("x", { type: "string", enum: ["x"] }, "value")).toEqual([
      'value: unsupported schema keyword "enum"',
    ]);
  });

  it("fails closed on a tampered payload, signature, key, entry hash or order", () => {
    emit(3);
    const lines = recordLines(process.env[RECEIPT_RECORD_DIR_ENV]!);
    const verify = (records: unknown[]) =>
      verifyRecordDirectory(writeLog(records), { schema: SCHEMA, R: receipts });

    const tamperedPayload = structuredClone(lines);
    tamperedPayload[1]!.entry.receipt.payload.action_id = "tampered";
    const payloadResult = verify(tamperedPayload);
    expect(payloadResult.ok).toBe(false);
    expect(payloadResult.errors.join(" ")).toContain("payload_hash_mismatch");
    expect(payloadResult.errors.join(" ")).toContain("entry_hash mismatch");

    const tamperedSignature = structuredClone(lines);
    const signature = tamperedSignature[2]!.entry.receipt.signature;
    tamperedSignature[2]!.entry.receipt.signature =
      (signature[0] === "A" ? "B" : "A") + signature.slice(1);
    const signatureResult = verify(tamperedSignature);
    expect(signatureResult.ok).toBe(false);
    expect(signatureResult.errors.join(" ")).toContain("Ed25519 signature does not verify");

    const wrongKey = structuredClone(lines);
    wrongKey[0]!.public_key = publicKeyRawBytes(
      toPublicKeyObject(toPrivateKeyObject(Buffer.alloc(32, 0x6b))),
    ).toString("base64");
    expect(verify(wrongKey).errors.join(" ")).toContain("Ed25519 signature does not verify");

    const tamperedEntryHash = structuredClone(lines);
    tamperedEntryHash[1]!.entry.entry_hash = "0".repeat(64);
    const entryResult = verify(tamperedEntryHash);
    expect(entryResult.ok).toBe(false);
    expect(entryResult.errors.join(" ")).toContain("entry_hash mismatch");
    expect(entryResult.errors.join(" ")).toContain("prev_hash mismatch");

    const reordered = [lines[0]!, lines[2]!, lines[1]!];
    const orderResult = verify(reordered);
    expect(orderResult.ok).toBe(false);
    expect(orderResult.errors.join(" ")).toContain("sequence mismatch");
    expect(orderResult.errors.join(" ")).toContain("prev_hash mismatch");

    const malformed = verifyRecordText("{not json}\n", { schema: SCHEMA, R: receipts, label: "log" });
    expect(malformed.errors.join(" ")).toContain("log:1: invalid JSON");
  });

  it("fails closed when no receipts were recorded", () => {
    const empty = tempDir();
    expect(verifyRecordDirectory(empty, { schema: SCHEMA, R: receipts })).toMatchObject({
      ok: false,
      receipts: 0,
      errors: ["no recorded receipt logs (*.jsonl) in " + empty],
    });
    expect(
      verifyRecordDirectory(join(empty, "missing"), { schema: SCHEMA, R: receipts }).ok,
    ).toBe(false);
  });

  it("is wired into ci-fast and ci-heavy in the same job as the tests", () => {
    const fast = readFileSync(resolve(process.cwd(), ".github/workflows/ci-fast.yml"), "utf8");
    const heavy = readFileSync(resolve(process.cwd(), ".github/workflows/ci-heavy.yml"), "utf8");
    expect(fast).toContain("DIRGHA_RECEIPT_RECORD_DIR: ${{ runner.temp }}/dirgha-receipts");
    expect(fast).toContain(
      'node scripts/verify-test-receipts.mjs --dir "$RUNNER_TEMP/dirgha-receipts" --json',
    );
    expect(heavy).toContain("DIRGHA_RECEIPT_RECORD_DIR:");
    expect(heavy).toContain(
      'node scripts/verify-test-receipts.mjs --dir "$RUNNER_TEMP/dirgha-receipts" --json',
    );
  });

  it.skipIf(!existsSync(DIST_INDEX))("CLI exits 0 on a valid log, 1 on a tampered log and 2 on usage errors", () => {
    emit(2);
    const dir = process.env[RECEIPT_RECORD_DIR_ENV]!;
    const ok = spawnSync(process.execPath, [VERIFY_SCRIPT, "--dir", dir, "--json"], {
      encoding: "utf8",
    });
    expect(ok.status, ok.stderr).toBe(0);
    expect(JSON.parse(ok.stdout)).toMatchObject({ ok: true, receipts: 2, verified: 2, errors: [] });

    const lines = recordLines(dir);
    lines[0]!.entry.entry_hash = "0".repeat(64);
    const bad = spawnSync(process.execPath, [VERIFY_SCRIPT, "--dir", writeLog(lines), "--json"], {
      encoding: "utf8",
    });
    expect(bad.status).toBe(1);
    expect(JSON.parse(bad.stdout).ok).toBe(false);

    const usage = spawnSync(process.execPath, [VERIFY_SCRIPT, "--json"], {
      encoding: "utf8",
      env: { ...process.env, [RECEIPT_RECORD_DIR_ENV]: "" },
    });
    expect(usage.status).toBe(2);
    expect(usage.stderr).toContain("missing --dir");
  });
});
