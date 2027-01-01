import * as crypto from "node:crypto";
import * as path from "node:path";
import { mkdtemp, rm } from "node:fs/promises";
import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it } from "vitest";
import {
  GENESIS_HASH,
  LEDGER_FIELDS,
  auditAppendIntentPath,
  auditTipsEqual,
  commitAuditTip,
  computeLedgerHash,
  createAuditTip,
  inspectAuditLedgerBytes,
  ledgerEndsAt,
  parseAuditTip,
  readAuditHighwater,
  readAuditTip,
  validateAuditTip,
} from "../audit/audit-chain.js";
import { getOrCreateAuditKeyPair } from "../audit/audit-keypair.js";

import { assertHermeticHome } from "./hermetic-home.js";

assertHermeticHome();

const dirs: string[] = [];

async function tempWorkspace(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "dirgha-audit-chain-"));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (dirs.length > 0) await rm(dirs.pop()!, { recursive: true, force: true });
});

const HASH = "a".repeat(64);

describe("ledger hashing", () => {
  it("pins the genesis hash and the record field order", () => {
    expect(GENESIS_HASH).toBe("0".repeat(64));
    expect(LEDGER_FIELDS).toEqual([
      "hashVersion", "index", "timestamp", "tool", "action", "target", "verdict",
      "reason", "prevHash", "hash", "ed25519_pubkey_hex", "ed25519_sig_hex",
    ]);
  });

  it("hashes ledger fields deterministically and changes with any field", () => {
    const base = {
      index: 1,
      timestamp: "2026-12-27T10:00:00Z",
      tool: "shell",
      action: "exec",
      target: "ls",
      verdict: "ALLOW",
      reason: "allowed",
      prevHash: GENESIS_HASH,
    };
    const hash = computeLedgerHash(base);
    expect(hash).toMatch(/^[a-f0-9]{64}$/);
    expect(computeLedgerHash({ ...base })).toBe(hash);
    expect(computeLedgerHash({ ...base, verdict: "REFUSE" })).not.toBe(hash);
    expect(computeLedgerHash({ ...base, prevHash: HASH })).not.toBe(hash);
  });
});

describe("signed audit tips", () => {
  it("creates, validates, parses and rejects a tampered tip", async () => {
    const cwd = await tempWorkspace();
    const keyPair = getOrCreateAuditKeyPair(cwd);
    const tip = createAuditTip(3, HASH, keyPair);

    expect(tip).toMatchObject({ hashVersion: 2, index: 3, hash: HASH });
    expect(tip.ed25519_sig_hex).toMatch(/^[a-f0-9]{128}$/);
    expect(validateAuditTip(tip, keyPair.pubKeyHex, "Audit tip")).toEqual(tip);

    const raw = JSON.stringify(tip);
    expect(parseAuditTip(raw, keyPair.pubKeyHex, "Audit tip")).toEqual(tip);

    expect(() => validateAuditTip({ ...tip, index: 4 }, keyPair.pubKeyHex, "Audit tip")).toThrow(
      /signature is invalid/,
    );
    expect(() => validateAuditTip(null, keyPair.pubKeyHex, "Audit tip")).toThrow(/must be an object/);
    expect(() => validateAuditTip({ ...tip, hash: "not-a-hash" }, keyPair.pubKeyHex, "Audit tip")).toThrow(
      /is invalid/,
    );
    expect(() => parseAuditTip("{not json", keyPair.pubKeyHex, "Audit tip")).toThrow(/is invalid/);
    // Whitespace makes the JSON non-canonical.
    expect(() => parseAuditTip(`${JSON.stringify(tip, null, 2)}`, keyPair.pubKeyHex, "Audit tip")).toThrow(
      /not canonical JSON/,
    );
  });

  it("persists the tip and high-water mark for a workspace", async () => {
    const cwd = await tempWorkspace();
    const keyPair = getOrCreateAuditKeyPair(cwd);
    expect(readAuditTip(cwd, keyPair.pubKeyHex)).toBeUndefined();
    expect(readAuditHighwater(cwd, keyPair.pubKeyHex)).toBeUndefined();

    const tip = createAuditTip(1, HASH, keyPair);
    commitAuditTip(cwd, tip);
    expect(readAuditTip(cwd, keyPair.pubKeyHex)).toEqual(tip);
    expect(readAuditHighwater(cwd, keyPair.pubKeyHex)).toEqual(tip);
    expect(auditTipsEqual(readAuditTip(cwd, keyPair.pubKeyHex), tip)).toBe(true);
    expect(auditTipsEqual(undefined, null)).toBe(true);
    expect(auditTipsEqual(undefined, tip)).toBe(false);
  });

  it("locates the append-intent file inside the workspace data directory", async () => {
    const cwd = await tempWorkspace();
    expect(auditAppendIntentPath(cwd)).toBe(path.join(realpathSync(cwd), "data", "gateway_audit.intent"));
  });
});

describe("inspectAuditLedgerBytes", () => {
  it("accepts an empty ledger at genesis", () => {
    const inspection = inspectAuditLedgerBytes(Buffer.alloc(0));
    expect(inspection.valid).toBe(true);
    expect(inspection.entriesVerified).toBe(0);
    expect(inspection.state).toEqual({ index: 0, lastBlockHash: GENESIS_HASH });
    expect(ledgerEndsAt(inspection, 0, GENESIS_HASH)).toBe(true);
  });

  it("rejects a ledger missing a trailing newline or trusted key", () => {
    const noNewline = inspectAuditLedgerBytes(Buffer.from("{}", "utf8"));
    expect(noNewline.valid).toBe(false);
    expect(noNewline.error).toContain("must end with a newline");

    const noKey = inspectAuditLedgerBytes(Buffer.from("{}\n", "utf8"));
    expect(noKey.valid).toBe(false);
    expect(noKey.error).toContain("trusted Ed25519 public key is required");
  });

  it("rejects a record that is not a valid chained entry", () => {
    const pubKeyHex = crypto.randomBytes(32).toString("hex");
    const inspection = inspectAuditLedgerBytes(
      Buffer.from('{"hashVersion":2}\n', "utf8"),
      pubKeyHex,
    );
    expect(inspection.valid).toBe(false);
    expect(inspection.error).toContain("Invalid audit ledger record at line 1");
  });
});
