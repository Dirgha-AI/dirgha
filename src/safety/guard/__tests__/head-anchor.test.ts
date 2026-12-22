/**
 * Append-only local anchor registry for Guard head pins: chain integrity,
 * rollback detection when log + pin are restored together, tampered/malformed
 * entries, idempotent re-anchoring and explicit refusal of older counts.
 */

import { afterEach, describe, expect, it } from "vitest";
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  appendGuardHeadAnchor,
  computeGuardHeadAnchorDigest,
  createGuard,
  createGuardDecisionLog,
  createGuardDecisionLogHead,
  GUARD_HEAD_ANCHOR_GENESIS,
  GUARD_HEAD_ANCHOR_SCHEMA,
  parseGuardHeadAnchorText,
  verifyGuardHeadAnchor,
  verifyGuardHeadAnchorText,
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
function makeTempDir(prefix = "dirgha-head-anchor-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}
afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

const KEY_ID = "head-anchor-test-2026";
const seed = Buffer.alloc(32, 0x5a);
const signer = { keyId: KEY_ID, privateKey: seed };
const publicKey = toPublicKeyObject(toPrivateKeyObject(seed));

function trust(): TrustStore {
  const store = new TrustStore();
  store.addKey(KEY_ID, publicKeyRawBytes(publicKey));
  return store;
}

const ALLOW: GuardCall = { tool: "fs_read", action: "read", target: "src/index.ts" };
const DENY: GuardCall = { tool: "fs_write", action: "write", target: "../escape.txt" };

interface LogFixture {
  logPath: string;
  pin: ReturnType<typeof createGuardDecisionLogHead>;
  records: ReturnType<typeof createGuardDecisionLog>["records"];
}

async function makeLog(dir: string, calls: GuardCall[]): Promise<LogFixture> {
  const logPath = join(dir, `guard-decisions-${Math.random().toString(16).slice(2)}.jsonl`);
  const guard = createGuard({ cwd: dir, homeDir: makeTempDir("home-"), policyVersion: "anchor.v1" });
  const log = createGuardDecisionLog({ path: logPath, receipts: { signer } });
  for (const call of calls) {
    await log.append({ decision: guard.check(call), call, module: "dirgha-cli" });
  }
  return { logPath, pin: log.headPin()!, records: log.records() };
}

function readEntries(anchorPath: string): Record<string, unknown>[] {
  return readFileSync(anchorPath, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

describe("anchor registry append", () => {
  it("appends a signed entry with GENESIS prev and verifies the chain", async () => {
    const dir = makeTempDir();
    const { logPath, pin } = await makeLog(dir, [ALLOW]);
    const anchorPath = join(dir, "anchors.jsonl");
    const result = appendGuardHeadAnchor({
      logPath,
      pin,
      anchorPath,
      signer,
      issuedAt: "2026-12-22T00:00:00.000Z",
    });
    expect(result.appended).toBe(true);
    expect(result.entries).toBe(1);
    expect(result.entry.schema).toBe(GUARD_HEAD_ANCHOR_SCHEMA);
    expect(result.entry.prev).toBe(GUARD_HEAD_ANCHOR_GENESIS);
    expect(result.entry.count).toBe(1);
    expect(result.entry.head).toBe(pin.head);
    expect(result.entry.pin_digest).toMatch(/^[0-9a-f]{64}$/);
    expect(result.entry.digest).toBe(computeGuardHeadAnchorDigest(result.entry));
    expect(statSync(anchorPath).mode & 0o777).toBe(0o600);
    expect(readFileSync(anchorPath, "utf8")).not.toContain(seed.toString("base64"));

    const chain = verifyGuardHeadAnchorText(readFileSync(anchorPath, "utf8"), {
      keyResolver: trust().resolver(),
    });
    expect(chain).toMatchObject({ ok: true, reason: "ok", entries: 1 });
  });

  it("chains a second entry to the first digest and extends the log", async () => {
    const dir = makeTempDir();
    const first = await makeLog(dir, [ALLOW]);
    const anchorPath = join(dir, "anchors.jsonl");
    const one = appendGuardHeadAnchor({ logPath: first.logPath, pin: first.pin, anchorPath, signer });

    const guard = createGuard({ cwd: dir, homeDir: makeTempDir("home-"), policyVersion: "anchor.v1" });
    const log = createGuardDecisionLog({
      path: first.logPath,
      receipts: { signer },
    });
    await log.append({ decision: guard.check(DENY), call: DENY, module: "dirgha-cli" });
    const two = appendGuardHeadAnchor({
      logPath: first.logPath,
      pin: log.headPin()!,
      anchorPath,
      signer,
    });
    expect(two.entries).toBe(2);
    expect(two.entry.prev).toBe(one.entry.digest);
    expect(two.entry.seq).toBe(1);

    const entries = readEntries(anchorPath);
    expect(entries).toHaveLength(2);
    const chain = verifyGuardHeadAnchorText(readFileSync(anchorPath, "utf8"), {
      keyResolver: trust().resolver(),
    });
    expect(chain.ok).toBe(true);
    expect(chain.latest?.count).toBe(2);
  });

  it("treats re-anchoring the same count + head as an idempotent no-op", async () => {
    const dir = makeTempDir();
    const { logPath, pin } = await makeLog(dir, [ALLOW]);
    const anchorPath = join(dir, "anchors.jsonl");
    const first = appendGuardHeadAnchor({ logPath, pin, anchorPath, signer });
    const before = readFileSync(anchorPath, "utf8");
    const second = appendGuardHeadAnchor({ logPath, pin, anchorPath, signer });
    expect(second.appended).toBe(false);
    expect(second.entries).toBe(1);
    expect(second.entry.digest).toBe(first.entry.digest);
    expect(readFileSync(anchorPath, "utf8")).toBe(before);
  });

  it("refuses an older count as a rollback and writes nothing", async () => {
    const dir = makeTempDir();
    const first = await makeLog(dir, [ALLOW]);
    const anchorPath = join(dir, "anchors.jsonl");
    appendGuardHeadAnchor({ logPath: first.logPath, pin: first.pin, anchorPath, signer });
    const oldLog = readFileSync(first.logPath, "utf8");

    const guard = createGuard({ cwd: dir, homeDir: makeTempDir("home-"), policyVersion: "anchor.v1" });
    const log = createGuardDecisionLog({ path: first.logPath, receipts: { signer } });
    await log.append({ decision: guard.check(DENY), call: DENY, module: "dirgha-cli" });
    appendGuardHeadAnchor({ logPath: first.logPath, pin: log.headPin()!, anchorPath, signer });
    const before = readFileSync(anchorPath, "utf8");

    // Roll the log back first so the old pin still binds to it: the refusal
    // then comes from the newer anchor, not from a pin binding mismatch.
    writeFileSync(first.logPath, oldLog);
    expect(() =>
      appendGuardHeadAnchor({ logPath: first.logPath, pin: first.pin, anchorPath, signer }),
    ).toThrow(/guard_head_anchor_rollback/);
    expect(readFileSync(anchorPath, "utf8")).toBe(before);
  });

  it("refuses a different head at the same count", async () => {
    const dirA = makeTempDir();
    const dirB = makeTempDir();
    const a = await makeLog(dirA, [ALLOW, DENY]);
    const b = await makeLog(dirB, [DENY, DENY]);
    expect(b.pin.count).toBe(a.pin.count);
    expect(b.pin.head).not.toBe(a.pin.head);
    const anchorPath = join(dirA, "anchors.jsonl");
    appendGuardHeadAnchor({ logPath: a.logPath, pin: a.pin, anchorPath, signer });
    expect(() =>
      appendGuardHeadAnchor({ logPath: b.logPath, pin: b.pin, anchorPath, signer }),
    ).toThrow(/guard_head_anchor_conflict/);
  });

  it("refuses a pin that does not bind to the given log", async () => {
    const dirA = makeTempDir();
    const dirB = makeTempDir();
    const a = await makeLog(dirA, [ALLOW]);
    const b = await makeLog(dirB, [ALLOW, DENY]);
    const anchorPath = join(dirA, "anchors.jsonl");
    expect(() =>
      appendGuardHeadAnchor({ logPath: a.logPath, pin: b.pin, anchorPath, signer }),
    ).toThrow(/guard_head_anchor_pin_invalid/);
  });

  it("refuses to extend a registry it cannot verify", async () => {
    const dir = makeTempDir();
    const { logPath, pin } = await makeLog(dir, [ALLOW]);
    const anchorPath = join(dir, "anchors.jsonl");
    appendGuardHeadAnchor({ logPath, pin, anchorPath, signer });
    const entries = readEntries(anchorPath);
    entries[0]!.count = 9;
    writeFileSync(anchorPath, `${entries.map((e) => JSON.stringify(e)).join("\n")}\n`);
    expect(() =>
      appendGuardHeadAnchor({ logPath, pin, anchorPath, signer }),
    ).toThrow(/guard_head_anchor_invalid/);
  });
});

describe("anchor verification", () => {
  it("passes for a log that extends the latest anchor", async () => {
    const dir = makeTempDir();
    const first = await makeLog(dir, [ALLOW]);
    const anchorPath = join(dir, "anchors.jsonl");
    const pinPath = join(dir, "pin.head.json");
    writeGuardDecisionLogHeadPin({ logPath: first.logPath, outPath: pinPath, signer });
    appendGuardHeadAnchor({ logPath: first.logPath, pin: first.pin, anchorPath, signer });

    const guard = createGuard({ cwd: dir, homeDir: makeTempDir("home-"), policyVersion: "anchor.v1" });
    const log = createGuardDecisionLog({ path: first.logPath, receipts: { signer } });
    await log.append({ decision: guard.check(DENY), call: DENY, module: "dirgha-cli" });
    writeGuardDecisionLogHeadPin({ logPath: first.logPath, outPath: pinPath, signer });

    const result = verifyGuardHeadAnchor({
      logPath: first.logPath,
      pinPath,
      anchorPath,
      trust: { keyResolver: trust().resolver() },
    });
    expect(result.ok).toBe(true);
    expect(result.reason).toBe("ok");
    expect(result.latest_anchor?.count).toBe(1);
    expect(result.log_count).toBe(2);
  });

  it("detects a log and pin rolled back together while the anchor remains", async () => {
    const dir = makeTempDir();
    const first = await makeLog(dir, [ALLOW]);
    const anchorPath = join(dir, "anchors.jsonl");
    const pinPath = join(dir, "pin.head.json");
    writeGuardDecisionLogHeadPin({ logPath: first.logPath, outPath: pinPath, signer });
    appendGuardHeadAnchor({ logPath: first.logPath, pin: first.pin, anchorPath, signer });
    const oldLog = readFileSync(first.logPath, "utf8");
    const oldPin = readFileSync(pinPath, "utf8");

    const guard = createGuard({ cwd: dir, homeDir: makeTempDir("home-"), policyVersion: "anchor.v1" });
    const log = createGuardDecisionLog({ path: first.logPath, receipts: { signer } });
    await log.append({ decision: guard.check(DENY), call: DENY, module: "dirgha-cli" });
    const newerPin = log.headPin()!;
    writeGuardDecisionLogHeadPin({ logPath: first.logPath, outPath: pinPath, signer });
    appendGuardHeadAnchor({ logPath: first.logPath, pin: newerPin, anchorPath, signer });

    // Restore both the old log and the old (validly signed) pin.
    writeFileSync(first.logPath, oldLog);
    writeFileSync(pinPath, oldPin);

    const result = verifyGuardHeadAnchor({
      logPath: first.logPath,
      pinPath,
      anchorPath,
      trust: { keyResolver: trust().resolver() },
    });
    expect(result.ok).toBe(false);
    expect(result.rollback_detected).toBe(true);
    expect(result.reason).toBe("anchor_rollback_log_shorter");
  });

  it("fails on a tampered entry (digest) and on a re-signed but stale digest", async () => {
    const dir = makeTempDir();
    const { logPath, pin } = await makeLog(dir, [ALLOW]);
    const anchorPath = join(dir, "anchors.jsonl");
    appendGuardHeadAnchor({ logPath, pin, anchorPath, signer });

    const tampered = readEntries(anchorPath);
    tampered[0]!.count = 7;
    writeFileSync(anchorPath, `${JSON.stringify(tampered[0])}\n`);
    expect(
      verifyGuardHeadAnchorText(readFileSync(anchorPath, "utf8"), {
        keyResolver: trust().resolver(),
      }),
    ).toMatchObject({ ok: false, reason: "digest_mismatch_at_seq_0" });

    // Recompute the digest over a changed head: the digest chain is repaired
    // but the Ed25519 signature no longer matches.
    const resignedDigest = readEntries(anchorPath);
    resignedDigest[0]!.count = 1;
    resignedDigest[0]!.head = "0".repeat(64);
    resignedDigest[0]!.digest = computeGuardHeadAnchorDigest(
      resignedDigest[0] as never,
    );
    writeFileSync(anchorPath, `${JSON.stringify(resignedDigest[0])}\n`);
    const chain = verifyGuardHeadAnchorText(readFileSync(anchorPath, "utf8"), {
      keyResolver: trust().resolver(),
    });
    expect(chain.ok).toBe(false);
    expect(chain.reason).toMatch(/^signature_/);
  });

  it("fails closed on a malformed line and on a removed middle entry", async () => {
    const dir = makeTempDir();
    const first = await makeLog(dir, [ALLOW]);
    const anchorPath = join(dir, "anchors.jsonl");
    appendGuardHeadAnchor({ logPath: first.logPath, pin: first.pin, anchorPath, signer });

    const good = readFileSync(anchorPath, "utf8");
    writeFileSync(anchorPath, `${good}{not json\n`);
    const malformed = parseGuardHeadAnchorText(readFileSync(anchorPath, "utf8"));
    expect(malformed.error).toMatch(/malformed_json_at_line_2/);
    expect(
      verifyGuardHeadAnchorText(readFileSync(anchorPath, "utf8"), {
        keyResolver: trust().resolver(),
      }).ok,
    ).toBe(false);

    // Three valid entries, then drop the middle one: prev links break.
    writeFileSync(anchorPath, good);
    const guard = createGuard({ cwd: dir, homeDir: makeTempDir("home-"), policyVersion: "anchor.v1" });
    const log = createGuardDecisionLog({ path: first.logPath, receipts: { signer } });
    await log.append({ decision: guard.check(DENY), call: DENY, module: "dirgha-cli" });
    appendGuardHeadAnchor({ logPath: first.logPath, pin: log.headPin()!, anchorPath, signer });
    await log.append({ decision: guard.check(ALLOW), call: ALLOW, module: "dirgha-cli" });
    appendGuardHeadAnchor({ logPath: first.logPath, pin: log.headPin()!, anchorPath, signer });
    const three = readEntries(anchorPath);
    expect(three).toHaveLength(3);
    writeFileSync(
      anchorPath,
      `${[three[0], three[2]].map((e) => JSON.stringify(e)).join("\n")}\n`,
    );
    const removed = verifyGuardHeadAnchorText(readFileSync(anchorPath, "utf8"), {
      keyResolver: trust().resolver(),
    });
    expect(removed.ok).toBe(false);
    expect(removed.reason).toBe("seq_gap_at_seq_1");
  });

  it("fails closed without trust material", async () => {
    const dir = makeTempDir();
    const { logPath, pin } = await makeLog(dir, [ALLOW]);
    const anchorPath = join(dir, "anchors.jsonl");
    appendGuardHeadAnchor({ logPath, pin, anchorPath, signer });
    const chain = verifyGuardHeadAnchorText(readFileSync(anchorPath, "utf8"));
    expect(chain.ok).toBe(false);
    expect(chain.trust).toBe("untrusted");
  });
});
