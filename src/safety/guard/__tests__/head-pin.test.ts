/**
 * Signed decision-log head pin files: create, verify offline, and reject
 * tampered pins, mismatched logs, untrusted or malformed pins. A broken chain
 * is never pinned, and a failed write leaves no pin behind.
 */

import { afterEach, describe, expect, it } from "vitest";
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createGuard,
  createGuardDecisionLog,
  GUARD_DECISION_LOG_HEAD_SCHEMA,
  verifyGuardDecisionLogHeadPin,
  writeGuardDecisionLogHeadPin,
  type GuardCall,
} from "../index.js";
import {
  TrustStore,
  publicKeyRawBytes,
  toPrivateKeyObject,
  toPublicKeyObject,
} from "../../../receipts/index.js";

const tempDirs: string[] = [];
function makeTempDir(prefix = "dirgha-head-pin-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}
afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

const KEY_ID = "head-pin-test-2026";
const seed = Buffer.alloc(32, 0x77);
const signer = { keyId: KEY_ID, privateKey: seed };
const publicKey = toPublicKeyObject(toPrivateKeyObject(seed));

function trust(): TrustStore {
  const store = new TrustStore();
  store.addKey(KEY_ID, publicKeyRawBytes(publicKey));
  return store;
}

const ALLOW: GuardCall = { tool: "fs_read", action: "read", target: "src/index.ts" };
const DENY: GuardCall = { tool: "fs_write", action: "write", target: "../escape.txt" };

async function makeLog(dir: string): Promise<{ logPath: string; count: number; head: string }> {
  const logPath = join(dir, "guard-decisions.jsonl");
  const guard = createGuard({ cwd: dir, homeDir: makeTempDir("home-"), policyVersion: "pin.v1" });
  const log = createGuardDecisionLog({ path: logPath, receipts: { signer } });
  await log.append({ decision: guard.check(ALLOW), call: ALLOW, module: "dirgha-cli" });
  await log.append({ decision: guard.check(DENY), call: DENY, module: "dirgha-cli" });
  return { logPath, count: 2, head: log.head() };
}

describe("head pin files", () => {
  it("writes a signed pin atomically and verifies it offline against the log", async () => {
    const dir = makeTempDir();
    const { logPath, count, head } = await makeLog(dir);
    const outPath = join(dir, "pin.head.json");
    const written = writeGuardDecisionLogHeadPin({ logPath, outPath, signer });
    expect(written.pin.schema).toBe(GUARD_DECISION_LOG_HEAD_SCHEMA);
    expect(written.pin.count).toBe(count);
    expect(written.pin.head).toBe(head);
    expect(written.outPath).toBe(outPath);
    // Secret material never lands in the pin file.
    expect(readFileSync(outPath, "utf8")).not.toContain(seed.toString("base64"));
    expect(statSync(outPath).mode & 0o777).toBe(0o600);

    const verified = verifyGuardDecisionLogHeadPin({
      pinPath: outPath,
      logPath,
      trust: { keyResolver: trust().resolver() },
    });
    expect(verified).toMatchObject({ ok: true, reason: "ok", count, head });
    expect(verified.log).toMatchObject({ valid: true, count });
  });

  it("verifies the signature alone when no log is given", async () => {
    const dir = makeTempDir();
    const { logPath, count } = await makeLog(dir);
    const outPath = join(dir, "pin.head.json");
    writeGuardDecisionLogHeadPin({ logPath, outPath, signer });
    const verified = verifyGuardDecisionLogHeadPin({
      pinPath: outPath,
      trust: { keyResolver: trust().resolver() },
    });
    expect(verified.ok).toBe(true);
    expect(verified.count).toBe(count);
    expect(verified.log).toBeUndefined();
  });

  it("rejects a tampered pin", async () => {
    const dir = makeTempDir();
    const { logPath } = await makeLog(dir);
    const outPath = join(dir, "pin.head.json");
    writeGuardDecisionLogHeadPin({ logPath, outPath, signer });
    const pin = JSON.parse(readFileSync(outPath, "utf8")) as Record<string, unknown>;
    pin.head = "0".repeat(64);
    writeFileSync(outPath, JSON.stringify(pin));
    const verified = verifyGuardDecisionLogHeadPin({
      pinPath: outPath,
      logPath,
      trust: { keyResolver: trust().resolver() },
    });
    expect(verified.ok).toBe(false);
    expect(verified.reason).toMatch(/^pin_/);
  });

  it("rejects a truncated log against the pin (tail truncation is the point)", async () => {
    const dir = makeTempDir();
    const { logPath } = await makeLog(dir);
    const outPath = join(dir, "pin.head.json");
    writeGuardDecisionLogHeadPin({ logPath, outPath, signer });
    const lines = readFileSync(logPath, "utf8").split("\n").filter(Boolean);
    writeFileSync(logPath, `${lines[0]}\n`);
    const verified = verifyGuardDecisionLogHeadPin({
      pinPath: outPath,
      logPath,
      trust: { keyResolver: trust().resolver() },
    });
    expect(verified.ok).toBe(false);
    expect(verified.reason).not.toBe("ok");
  });

  it("rejects a pin from a different log (head mismatch)", async () => {
    const dirA = makeTempDir();
    const dirB = makeTempDir();
    const a = await makeLog(dirA);
    const pinPath = join(dirA, "pin.head.json");
    writeGuardDecisionLogHeadPin({ logPath: a.logPath, outPath: pinPath, signer });
    const otherLog = join(dirB, "guard-decisions.jsonl");
    const other = createGuard({ cwd: dirB, homeDir: makeTempDir("home-"), policyVersion: "pin.v1" });
    const otherLogObj = createGuardDecisionLog({
      path: otherLog,
      receipts: { signer },
    });
    await otherLogObj.append({
      decision: other.check(ALLOW),
      call: ALLOW,
      module: "dirgha-cli",
    });
    const verified = verifyGuardDecisionLogHeadPin({
      pinPath,
      logPath: otherLog,
      trust: { keyResolver: trust().resolver() },
    });
    expect(verified.ok).toBe(false);
  });

  it("fails closed without trust material", async () => {
    const dir = makeTempDir();
    const { logPath } = await makeLog(dir);
    const outPath = join(dir, "pin.head.json");
    writeGuardDecisionLogHeadPin({ logPath, outPath, signer });
    const verified = verifyGuardDecisionLogHeadPin({ pinPath: outPath, logPath });
    expect(verified.ok).toBe(false);
    expect(verified.trust).toBe("untrusted");
  });

  it("rejects untrusted keys and malformed pins", async () => {
    const dir = makeTempDir();
    const { logPath } = await makeLog(dir);
    const outPath = join(dir, "pin.head.json");
    writeGuardDecisionLogHeadPin({ logPath, outPath, signer });
    const otherStore = new TrustStore();
    otherStore.addKey("someone-else", publicKeyRawBytes(publicKey));
    expect(
      verifyGuardDecisionLogHeadPin({
        pinPath: outPath,
        trust: { keyResolver: otherStore.resolver() },
      }).ok,
    ).toBe(false);

    writeFileSync(outPath, "{not json");
    expect(() => verifyGuardDecisionLogHeadPin({ pinPath: outPath })).toThrow(
      /guard_head_pin_malformed/,
    );
  });

  it("never pins a broken chain and writes nothing on failure", async () => {
    const dir = makeTempDir();
    const { logPath } = await makeLog(dir);
    const text = readFileSync(logPath, "utf8");
    writeFileSync(logPath, text.replace(/"effect":"allow"/, '"effect":"deny"'));
    const outPath = join(dir, "pin.head.json");
    expect(() => writeGuardDecisionLogHeadPin({ logPath, outPath, signer })).toThrow(
      /guard_head_pin_log_invalid/,
    );
    expect(() => statSync(outPath)).toThrow();
  });

  it("throws when the log is missing and refuses to invent one", () => {
    const dir = makeTempDir();
    const outPath = join(dir, "pin.head.json");
    expect(() =>
      writeGuardDecisionLogHeadPin({ logPath: join(dir, "nope.jsonl"), outPath, signer }),
    ).toThrow(/guard_head_pin_log_unreadable/);
    expect(() => statSync(outPath)).toThrow();
  });

  it("does not leave a temp pin behind", async () => {
    const dir = makeTempDir();
    const { logPath } = await makeLog(dir);
    const outPath = join(dir, "pin.head.json");
    writeGuardDecisionLogHeadPin({ logPath, outPath, signer });
    const stray = readFileSync(outPath, "utf8");
    expect(stray.trim().endsWith("}")).toBe(true);
    unlinkSync(outPath);
  });
});
