#!/usr/bin/env node
/**
 * Dirgha crypto-review harness.
 *
 * Independent, offline checks over the receipt / verifier / gate crypto surface:
 *   - Ed25519: RFC 8032 known-answer vectors, sign/verify round-trip, tamper,
 *     wrong key, revoked/unknown key, malleability (S + L), small-order key,
 *     embedded-key rejection, freshness, replay guard, expected binding.
 *   - BLAKE3: official vectors + determinism + avalanche (via the Rust crate).
 *   - RFC 8785 JCS: number/string/key-order vectors, parity fixture, payload digest.
 *   - RFC 6962 log: independent Merkle implementation compared with the repo's
 *     roots, inclusion and consistency proofs for tree sizes 0..33; negative
 *     proofs; checkpoint chain; ledger tamper/truncate/reorder.
 *   - Offline verifier: CLI exit codes and reasons, stdin, ledger+checkpoint,
 *     freshness flags, malformed corpus replay, static no-network check.
 *   - Gate: zero-key demo proof, WASM pin, Rust parity tests.
 *
 * Usage:
 *   node scripts/crypto-review-harness.mjs --repo <dir> [--out <dir>] [--skip-rust] [--skip-cli]
 *
 * Requires the repo to be built (`npm run build`) so `dist/receipts/index.js`
 * exists. Writes `crypto-review-report.json` and `crypto-review-report.md`.
 */

import { createHash, createPrivateKey, createPublicKey, sign as cryptoSign, verify as cryptoVerify } from "node:crypto";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

function parseArgs(argv) {
  const out = { repo: process.cwd(), out: null, skipRust: false, skipCli: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--repo") out.repo = argv[++i];
    else if (arg === "--out") out.out = argv[++i];
    else if (arg === "--skip-rust") out.skipRust = true;
    else if (arg === "--skip-cli") out.skipCli = true;
    else if (arg === "--help" || arg === "-h") {
      console.log("Usage: node crypto-review-harness.mjs --repo <dir> [--out <dir>] [--skip-rust] [--skip-cli]");
      process.exit(0);
    }
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
const repo = resolve(args.repo);
const outDir = resolve(args.out || join(repo, "audit-out"));
mkdirSync(outDir, { recursive: true });

const results = [];
function record(id, category, name, pass, detail = "") {
  results.push({ id, category, name, pass: Boolean(pass), detail: String(detail).slice(0, 2000) });
}
function assert(cond, msg) {
  if (!cond) throw new Error(msg || "assertion failed");
}
function test(id, category, name, fn) {
  try {
    const r = fn();
    if (r === true || r === undefined) record(id, category, name, true);
    else if (r && typeof r === "object") record(id, category, name, Boolean(r.pass), r.detail ?? "");
    else record(id, category, name, false, String(r));
  } catch (err) {
    record(id, category, name, false, `threw: ${err && err.message ? err.message : String(err)}`);
  }
}
function eq(actual, expected, label) {
  if (actual !== expected) throw new Error(`${label || "value"}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}

const sha256 = (buf) => createHash("sha256").update(buf).digest();
const sha256hex = (buf) => sha256(buf).toString("hex");

// ---------------------------------------------------------------------------
// Independent RFC 6962 implementation (does not import repo code).
// ---------------------------------------------------------------------------
const LEAF_PREFIX = Buffer.from([0x00]);
const NODE_PREFIX = Buffer.from([0x01]);
const EMPTY_ROOT = sha256(Buffer.alloc(0));
const iLeaf = (b) => sha256(Buffer.concat([LEAF_PREFIX, Buffer.from(b)]));
const iNode = (l, r) => sha256(Buffer.concat([NODE_PREFIX, Buffer.from(l), Buffer.from(r)]));
function largestPow2Below(n) {
  let k = 1;
  while (k * 2 < n) k *= 2;
  return k;
}
function iSub(leaves, lo, hi) {
  const n = hi - lo;
  if (n === 0) return EMPTY_ROOT;
  if (n === 1) return iLeaf(leaves[lo]);
  const k = largestPow2Below(n);
  return iNode(iSub(leaves, lo, lo + k), iSub(leaves, lo + k, hi));
}
function iRoot(leaves) {
  return leaves.length === 0 ? EMPTY_ROOT : iSub(leaves, 0, leaves.length);
}
function iPath(leaves, lo, hi, index) {
  const n = hi - lo;
  if (n === 1) return [];
  const k = largestPow2Below(n);
  const mid = lo + k;
  if (index < mid) return [...iPath(leaves, lo, mid, index), iSub(leaves, mid, hi)];
  return [...iPath(leaves, mid, hi, index), iSub(leaves, lo, mid)];
}
function iInclusion(leaves, index) {
  return iPath(leaves, 0, leaves.length, index);
}
function iVerifyInclusion(leaf, index, size, proof, root) {
  if (!Number.isInteger(size) || size <= 0 || !Number.isInteger(index) || index < 0 || index >= size) return false;
  const leafHash = iLeaf(leaf);
  let pos = 0;
  function walk(li, ts) {
    if (ts === 1) return leafHash;
    const k = largestPow2Below(ts);
    if (li < k) {
      const left = walk(li, k);
      if (left === null || pos >= proof.length) return null;
      return iNode(left, proof[pos++]);
    }
    const right = walk(li - k, ts - k);
    if (right === null || pos >= proof.length) return null;
    return iNode(proof[pos++], right);
  }
  const computed = walk(index, size);
  return computed !== null && pos === proof.length && computed.equals(root);
}
function iSubproof(m, leaves, lo, hi, b) {
  const n = hi - lo;
  if (m === n) return b ? [] : [iSub(leaves, lo, hi)];
  const k = largestPow2Below(n);
  if (m <= k) return [...iSubproof(m, leaves, lo, lo + k, b), iSub(leaves, lo + k, hi)];
  return [...iSubproof(m - k, leaves, lo + k, hi, false), iSub(leaves, lo, lo + k)];
}
function iConsistency(leaves, m) {
  const n = leaves.length;
  if (m === 0 || m === n) return [];
  return iSubproof(m, leaves, 0, n, true);
}
function iVerifyConsistency(m, n, proof, firstRoot, secondRoot) {
  if (!Number.isInteger(m) || !Number.isInteger(n) || m < 0 || n < 0 || m > n) return false;
  if (m === 0) return proof.length === 0 && firstRoot.equals(EMPTY_ROOT);
  if (m === n) return proof.length === 0 && firstRoot.equals(secondRoot);
  if (proof.length === 0) return false;
  const nodes = [...proof];
  if ((m & (m - 1)) === 0) nodes.unshift(firstRoot);
  let fn = m - 1;
  let sn = n - 1;
  while ((fn & 1) === 1) {
    fn >>>= 1;
    sn >>>= 1;
  }
  let fr = nodes[0];
  let sr = nodes[0];
  for (let i = 1; i < nodes.length; i += 1) {
    const c = nodes[i];
    if (sn === 0) return false;
    if ((fn & 1) === 1 || fn === sn) {
      fr = iNode(c, fr);
      sr = iNode(c, sr);
      while ((fn & 1) === 0 && fn !== 0) {
        fn >>>= 1;
        sn >>>= 1;
      }
    } else {
      sr = iNode(sr, c);
    }
    fn >>>= 1;
    sn >>>= 1;
  }
  return sn === 0 && fr.equals(firstRoot) && sr.equals(secondRoot);
}

// ---------------------------------------------------------------------------
// Load the built receipts module.
// ---------------------------------------------------------------------------
const distIndex = join(repo, "dist", "receipts", "index.js");
if (!existsSync(distIndex)) {
  console.error(`missing ${distIndex}; run "npm run build" in ${repo} first`);
  process.exit(2);
}
const R = await import(pathToFileURL(distIndex).href);

const SEED = Buffer.alloc(32, 0x11);
const OTHER_SEED = Buffer.alloc(32, 0x77);
const privKey = R.toPrivateKeyObject(SEED);
const pubKey = R.toPublicKeyObject(privKey);
const pubRaw = R.publicKeyRawBytes(pubKey);
const otherPriv = R.toPrivateKeyObject(OTHER_SEED);
const otherPubRaw = R.publicKeyRawBytes(R.toPublicKeyObject(otherPriv));
const KEY_ID = "canonical-2026-01";
const ISSUED_AT = "2026-12-19T00:00:00Z";
const NONCE = "00112233445566778899aabbccddeeff";

function makeStore({ revoked = false, notBefore = null, revokedAt = null } = {}) {
  const store = new R.TrustStore();
  store.addKey(KEY_ID, pubRaw, notBefore);
  if (revoked) store.revoke(KEY_ID, { reason: "test", ...(revokedAt ? { at: revokedAt } : {}) });
  return store;
}
function makeReceipt(overrides = {}) {
  return R.signReceipt(
    { action_id: "act-1", decision: "ALLOW", ...(overrides.payload || {}) },
    overrides.privateKey || privKey,
    {
      keyId: overrides.keyId || KEY_ID,
      kind: overrides.kind || "decision",
      nonce: overrides.nonce || NONCE,
      issuedAt: overrides.issuedAt || ISSUED_AT,
    },
  );
}
const baseStore = makeStore();
const baseResolver = baseStore.resolver();

// ===========================================================================
// 1. Ed25519
// ===========================================================================
const RFC8032_V1 = {
  seed: "9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60",
  pub: "d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a",
  msg: "",
  sig: "e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e065224901555fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b",
};
const RFC8032_V2 = {
  seed: "4ccd089b28ff96da9db6c346ec114e0f5b8a319f35aba624da8cf6ed4fb8a6fb",
  pub: "3d4017c3e843895a92b70aa74d1b7ebc9c982ccf2ec4968cc0cd55f12af4660c",
  msg: "72",
  sig: "92a009a9f0d4cab8720e820b5f642540a2b27b5416503f8fb3762223ebdb69da085ac1e43e15996e458f3613d0f11d8c387b2eaeb4302aeeb00d291612bb0c00",
};
function nodeKeyFromSeed(seedHex) {
  const seed = Buffer.from(seedHex, "hex");
  const der = Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), seed]);
  const priv = createPrivateKey({ key: der, format: "der", type: "pkcs8" });
  const pub = createPublicKey(priv);
  return { priv, pub };
}
function rfc8032Check(v, label) {
  const { priv, pub } = nodeKeyFromSeed(v.seed);
  const pubHex = pub.export({ format: "der", type: "spki" }).subarray(-32).toString("hex");
  eq(pubHex, v.pub, `${label} public key`);
  const msg = Buffer.from(v.msg, "hex");
  const sig = cryptoSign(null, msg, priv);
  eq(sig.toString("hex"), v.sig, `${label} signature`);
  assert(cryptoVerify(null, msg, pub, Buffer.from(v.sig, "hex")), `${label} verify`);
  assert(!cryptoVerify(null, Buffer.concat([msg, Buffer.from([0])]), pub, Buffer.from(v.sig, "hex")), `${label} tampered message must fail`);
  return true;
}
test("ED-01", "ed25519", "RFC 8032 test vector 1 (empty message) via independent Node crypto", () => rfc8032Check(RFC8032_V1, "RFC8032-1"));
test("ED-02", "ed25519", "RFC 8032 test vector 2 (message 0x72) via independent Node crypto", () => rfc8032Check(RFC8032_V2, "RFC8032-2"));

test("ED-03", "ed25519", "repo signReceipt/verifyReceipt round-trip verifies offline", () => {
  const r = makeReceipt();
  const res = R.verifyReceipt(r, { keyResolver: baseResolver });
  assert(res.ok === true && res.reason === "ok", `expected ok, got ${res.reason}`);
  eq(r.algorithm, "Ed25519", "algorithm");
  eq(r.payload_sha256, sha256hex(Buffer.from(R.canonicalizeJcs(r.payload), "utf8")), "payload_sha256");
  return true;
});
test("ED-04", "ed25519", "tampered payload fails with payload_hash_mismatch", () => {
  const r = makeReceipt();
  r.payload.decision = "DENY";
  const res = R.verifyReceipt(r, { keyResolver: baseResolver });
  assert(!res.ok && res.reason === "payload_hash_mismatch", `got ${res.reason}`);
  return true;
});
test("ED-05", "ed25519", "tampered signature (bit flip) fails with signature_invalid", () => {
  const r = makeReceipt();
  const sig = Buffer.from(r.signature, "base64");
  sig[0] ^= 0x01;
  r.signature = sig.toString("base64");
  const res = R.verifyReceipt(r, { keyResolver: baseResolver });
  assert(!res.ok && res.reason === "signature_invalid", `got ${res.reason}`);
  return true;
});
test("ED-06", "ed25519", "signature from a different key under the same key_id fails", () => {
  const r = makeReceipt({ privateKey: otherPriv });
  const res = R.verifyReceipt(r, { keyResolver: baseResolver });
  assert(!res.ok && res.reason === "signature_invalid", `got ${res.reason}`);
  return true;
});
test("ED-07", "ed25519", "unknown key_id fails with unknown_key_id", () => {
  const r = makeReceipt({ keyId: "not-in-store" });
  const res = R.verifyReceipt(r, { keyResolver: baseResolver });
  assert(!res.ok && res.reason === "unknown_key_id", `got ${res.reason}`);
  return true;
});
test("ED-08", "ed25519", "revoked key fails with key_revoked", () => {
  const r = makeReceipt();
  const res = R.verifyReceipt(r, { keyResolver: makeStore({ revoked: true }).resolver() });
  assert(!res.ok && res.reason === "key_revoked", `got ${res.reason}`);
  return true;
});
test("ED-09", "ed25519", "non-canonical base64 signature fails closed", () => {
  const r = makeReceipt();
  r.signature = `${r.signature} `;
  const res = R.verifyReceipt(r, { keyResolver: baseResolver });
  assert(!res.ok, "must not verify");
  assert(["signature_invalid", "malformed_receipt"].includes(res.reason), `got ${res.reason}`);
  return true;
});
test("ED-10", "ed25519", "truncated signature (63 bytes) fails closed", () => {
  const r = makeReceipt();
  r.signature = Buffer.from(r.signature, "base64").subarray(0, 63).toString("base64");
  const res = R.verifyReceipt(r, { keyResolver: baseResolver });
  assert(!res.ok && res.reason === "signature_invalid", `got ${res.reason}`);
  return true;
});
test("ED-11", "ed25519", "malleability: S + L (group order) is rejected", () => {
  const r = makeReceipt();
  const sig = Buffer.from(r.signature, "base64");
  const L = (1n << 252n) + 27742317777372353535851937790883648493n;
  let s = 0n;
  for (let i = 31; i >= 0; i -= 1) s = (s << 8n) | BigInt(sig[32 + i]);
  const s2 = s + L;
  assert(s2 < (1n << 256n), "S+L must fit in 32 bytes for this test");
  const out = Buffer.from(sig);
  let v = s2;
  for (let i = 0; i < 32; i += 1) {
    out[32 + i] = Number(v & 0xffn);
    v >>= 8n;
  }
  r.signature = out.toString("base64");
  const res = R.verifyReceipt(r, { keyResolver: baseResolver });
  assert(!res.ok && res.reason === "signature_invalid", `repo verifier: got ${res.reason}`);
  let nodeOk = false;
  try {
    nodeOk = cryptoVerify(null, Buffer.from(R.canonicalizeJcs({ ...r, signature: undefined }), "utf8"), pubKey, out);
  } catch {
    nodeOk = false;
  }
  assert(nodeOk === false, "Node crypto must also reject S+L");
  return true;
});
test("ED-12", "ed25519", "all-zero (small-order) public key does not verify", () => {
  const r = makeReceipt();
  const zeroStore = new R.TrustStore();
  zeroStore.addKey(KEY_ID, Buffer.alloc(32, 0));
  const res = R.verifyReceipt(r, { keyResolver: zeroStore.resolver() });
  assert(!res.ok, "must not verify under an all-zero key");
  return true;
});
test("ED-13", "ed25519", "Ed25519 signing is deterministic for the same record", () => {
  const a = makeReceipt();
  const b = makeReceipt();
  eq(a.signature, b.signature, "signature");
  eq(a.payload_sha256, b.payload_sha256, "payload_sha256");
  return true;
});
test("ED-14", "ed25519", "embedded public_key field is rejected (unknown_format)", () => {
  const r = makeReceipt();
  r.public_key = pubRaw.toString("base64");
  const res = R.verifyReceipt(r, { keyResolver: baseResolver });
  assert(!res.ok, "must not verify");
  assert(["unknown_format", "malformed_receipt"].includes(res.reason), `got ${res.reason}`);
  return true;
});
test("ED-15", "ed25519", "non-Ed25519 algorithm is rejected (unsupported_algorithm)", () => {
  const r = makeReceipt();
  r.algorithm = "ML-DSA-44";
  const res = R.verifyReceipt(r, { keyResolver: baseResolver });
  assert(!res.ok && res.reason === "unsupported_algorithm", `got ${res.reason}`);
  return true;
});
test("ED-16", "ed25519", "extra envelope field is rejected (malformed_receipt)", () => {
  const r = makeReceipt();
  r.extra = "x";
  const res = R.verifyReceipt(r, { keyResolver: baseResolver });
  assert(!res.ok && res.reason === "malformed_receipt", `got ${res.reason}`);
  return true;
});
test("ED-17", "ed25519", "missing envelope field is rejected (malformed_receipt)", () => {
  const r = makeReceipt();
  delete r.nonce;
  const res = R.verifyReceipt(r, { keyResolver: baseResolver });
  assert(!res.ok && res.reason === "malformed_receipt", `got ${res.reason}`);
  return true;
});
test("ED-18", "ed25519", "payload_sha256 mismatch fails with payload_hash_mismatch", () => {
  const r = makeReceipt();
  r.payload_sha256 = sha256hex(Buffer.from("other", "utf8"));
  const res = R.verifyReceipt(r, { keyResolver: baseResolver });
  assert(!res.ok && res.reason === "payload_hash_mismatch", `got ${res.reason}`);
  return true;
});
test("ED-19", "ed25519", "key clock policy: not_before / revoked_at boundaries", () => {
  const r = makeReceipt();
  const future = makeStore({ notBefore: "2026-12-20T00:00:00Z" });
  const a = R.verifyReceipt(r, { keyResolver: future.resolver(), now: "2026-12-19T12:00:00Z" });
  assert(!a.ok && a.reason === "key_not_yet_valid", `not_before: got ${a.reason}`);
  const b = R.verifyReceipt(r, { keyResolver: future.resolver(), now: "2026-12-20T00:00:00Z" });
  assert(b.ok === true, `equality at not_before must be valid, got ${b.reason}`);
  const revoked = makeStore({ revoked: true, revokedAt: "2026-12-19T00:00:00Z" });
  const c = R.verifyReceipt(r, { keyResolver: revoked.resolver(), now: "2026-12-19T00:00:00Z" });
  assert(!c.ok && c.reason === "key_revoked", `revoked_at equality: got ${c.reason}`);
  return true;
});
test("ED-20", "ed25519", "freshness policy: expired / future / fresh boundary", () => {
  const r = makeReceipt();
  const expired = R.verifyReceipt(r, { keyResolver: baseResolver, now: "2026-12-19T00:01:01Z", maxAgeSeconds: 60 });
  assert(!expired.ok && expired.reason === "receipt_expired", `expired: got ${expired.reason}`);
  const fresh = R.verifyReceipt(r, { keyResolver: baseResolver, now: "2026-12-19T00:01:00Z", maxAgeSeconds: 60 });
  assert(fresh.ok === true, `equality must be fresh, got ${fresh.reason}`);
  const future = R.verifyReceipt(r, { keyResolver: baseResolver, now: "2026-12-18T23:59:59Z", maxAgeSeconds: 60 });
  assert(!future.ok && future.reason === "receipt_not_yet_valid", `future: got ${future.reason}`);
  const skew = R.verifyReceipt(r, { keyResolver: baseResolver, now: "2026-12-18T23:59:59Z", maxAgeSeconds: 60, futureSkewSeconds: 1 });
  assert(skew.ok === true, `skew tolerance: got ${skew.reason}`);
  return true;
});
test("ED-21", "ed25519", "replay guard rejects a second sighting of the same receipt", () => {
  const r = makeReceipt();
  const guard = new R.ReplayGuard();
  const first = R.verifyReceipt(r, { keyResolver: baseResolver, replayGuard: guard });
  assert(first.ok === true, `first: ${first.reason}`);
  const second = R.verifyReceipt(r, { keyResolver: baseResolver, replayGuard: guard });
  assert(!second.ok && second.reason === "replay_detected", `second: got ${second.reason}`);
  return true;
});
test("ED-22", "ed25519", "expected payload binding: match ok, mismatch expected_mismatch", () => {
  const r = makeReceipt();
  const ok = R.verifyReceipt(r, { keyResolver: baseResolver, expected: { action_id: "act-1" } });
  assert(ok.ok === true, `match: ${ok.reason}`);
  const bad = R.verifyReceipt(r, { keyResolver: baseResolver, expected: { action_id: "act-2" } });
  assert(!bad.ok && bad.reason === "expected_mismatch", `mismatch: got ${bad.reason}`);
  return true;
});
test("ED-23", "ed25519", "verifyForIngest accepts canonical Ed25519 and rejects legacy HMAC/unsigned", () => {
  const r = makeReceipt();
  const ok = R.verifyForIngest(r, baseResolver);
  assert(ok.ok === true, `canonical ingest: ${ok.reason}`);
  const vectors = JSON.parse(readFileSync(join(repo, "src/receipts/vectors/receipts-v1.json"), "utf8"));
  const hmac = vectors.receipts.core_hmac_ok;
  const unsigned = vectors.receipts.core_unsigned;
  const a = R.verifyForIngest(hmac, baseResolver);
  const b = R.verifyForIngest(unsigned, baseResolver);
  assert(!a.ok, `HMAC must be rejected by ingest, got ${a.reason}`);
  assert(!b.ok, `unsigned must be rejected by ingest, got ${b.reason}`);
  return true;
});
test("ED-24", "ed25519", "malformed corpus: all 82 cases match the frozen expectation", () => {
  const corpus = JSON.parse(readFileSync(join(repo, "src/receipts/vectors/malformed-v1.json"), "utf8"));
  const store = R.TrustStore.fromDict(corpus.trust_store);
  const resolver = store.resolver();
  const mismatches = [];
  for (const entry of corpus.cases) {
    let input;
    if (entry.input_type === "value") input = entry.input;
    else {
      const text = String(entry.input);
      try {
        input = JSON.parse(text);
      } catch {
        input = text;
      }
    }
    let res;
    try {
      res = R.verifyReceipt(input, { keyResolver: resolver });
    } catch (err) {
      mismatches.push(`${entry.id}: threw ${err.message}`);
      continue;
    }
    const exp = entry.expect;
    if (res.ok !== exp.ok || res.reason !== exp.reason || res.format !== exp.format || res.state !== exp.state) {
      mismatches.push(`${entry.id}: expected ${JSON.stringify(exp)} got ${JSON.stringify({ ok: res.ok, reason: res.reason, format: res.format, state: res.state })}`);
    }
  }
  return { pass: mismatches.length === 0, detail: mismatches.length ? mismatches.slice(0, 8).join("; ") : `${corpus.cases.length} cases matched` };
});

// ===========================================================================
// 2. RFC 8785 JCS
// ===========================================================================
const jcs = (v) => R.canonicalizeJcs(v);
test("JCS-01", "jcs", "object keys sorted by UTF-16 code units", () => {
  eq(jcs({ b: 1, a: 2 }), '{"a":2,"b":1}', "basic sort");
  eq(jcs({ "\u20ac": "c", "\r": "a", "1": "b", a: "e", "\ud83d\ude00": "d" }), '{"\\r":"a","1":"b","a":"e","\u20ac":"c","\ud83d\ude00":"d"}', "UTF-16 order");
  return true;
});
test("JCS-02", "jcs", "number serialization follows ECMAScript Number::toString", () => {
  eq(jcs({ x: 1.0 }), '{"x":1}', "1.0");
  eq(jcs({ x: -0 }), '{"x":0}', "-0");
  eq(jcs({ x: 1e30 }), '{"x":1e+30}', "1e30");
  eq(jcs({ x: 1e-7 }), '{"x":1e-7}', "1e-7");
  eq(jcs({ x: 333333333.33333329 }), '{"x":333333333.3333333}', "333333333.33333329");
  eq(jcs({ x: 1e20 }), '{"x":100000000000000000000}', "1e20");
  eq(jcs({ x: 1e21 }), '{"x":1e+21}', "1e21");
  eq(jcs({ x: 0.000001 }), '{"x":0.000001}', "1e-6");
  return true;
});
test("JCS-03", "jcs", "string escaping: C0 controls, short forms, DEL and UTF-8 passthrough", () => {
  eq(jcs({ s: "\u0000\b\t\n\f\r\"\\" }), '{"s":"\\u0000\\b\\t\\n\\f\\r\\"\\\\"}', "controls");
  eq(jcs({ s: "\u007f" }), '{"s":"\u007f"}', "DEL literal");
  eq(jcs({ s: "\u00e9\ud83d\ude00" }), '{"s":"\u00e9\ud83d\ude00"}', "UTF-8 literal");
  let threw = false;
  try {
    jcs({ s: "\ud800" });
  } catch {
    threw = true;
  }
  assert(threw, "lone surrogate must throw");
  return true;
});
test("JCS-04", "jcs", "nested arrays/objects and booleans/null", () => {
  eq(jcs({ b: [3, { z: 1, a: 2 }], a: true, c: null }), '{"a":true,"b":[3,{"a":2,"z":1}],"c":null}', "nested");
  return true;
});
test("JCS-05", "jcs", "non-finite numbers are rejected", () => {
  for (const v of [NaN, Infinity, -Infinity]) {
    let threw = false;
    try {
      jcs({ x: v });
    } catch {
      threw = true;
    }
    assert(threw, `${v} must throw`);
  }
  return true;
});
test("JCS-06", "jcs", "parity fixture: all vectors canonicalize to frozen bytes and SHA-256", () => {
  const parity = JSON.parse(readFileSync(join(repo, "fixtures/receipts/jcs-parity-v1.json"), "utf8"));
  assert(Array.isArray(parity.vectors) && parity.vectors.length >= 29, "vector count");
  const bad = [];
  for (const v of parity.vectors) {
    const c = jcs(v.input);
    if (c !== v.canonical) bad.push(`${v.name}: canonical mismatch`);
    if (sha256hex(Buffer.from(c, "utf8")) !== v.sha256) bad.push(`${v.name}: sha256 mismatch`);
  }
  return { pass: bad.length === 0, detail: bad.length ? bad.slice(0, 6).join("; ") : `${parity.vectors.length} vectors matched` };
});
test("JCS-07", "jcs", "frozen canonical receipt payload_sha256 equals SHA-256(JCS(payload))", () => {
  const vectors = JSON.parse(readFileSync(join(repo, "src/receipts/vectors/receipts-v1.json"), "utf8"));
  const r = vectors.receipts.canonical_ok;
  eq(r.payload_sha256, sha256hex(Buffer.from(jcs(r.payload), "utf8")), "payload digest");
  return true;
});
test("JCS-08", "jcs", "duplicate JSON keys are last-wins (documented permissiveness)", () => {
  const parsed = JSON.parse('{"a":1,"a":2}');
  eq(jcs(parsed), '{"a":2}', "last-wins");
  return true;
});

// ===========================================================================
// 3. RFC 6962 Merkle log
// ===========================================================================
const leafSets = new Map();
function leavesFor(n) {
  if (!leafSets.has(n)) {
    const arr = [];
    for (let i = 0; i < n; i += 1) arr.push(Buffer.from(`dirgha-audit-leaf-${i}`, "utf8"));
    leafSets.set(n, arr);
  }
  return leafSets.get(n);
}
test("M-01", "rfc6962", "empty tree root = SHA256(\"\")", () => {
  eq(R.merkleRoot([]).toString("hex"), EMPTY_ROOT.toString("hex"), "empty root");
  eq(iRoot([]).toString("hex"), EMPTY_ROOT.toString("hex"), "independent empty root");
  return true;
});
test("M-02", "rfc6962", "roots match independent implementation for tree sizes 0..33", () => {
  const bad = [];
  for (let n = 0; n <= 33; n += 1) {
    const leaves = leavesFor(n);
    const a = R.merkleRoot(leaves).toString("hex");
    const b = iRoot(leaves).toString("hex");
    if (a !== b) bad.push(`n=${n}: ${a} != ${b}`);
  }
  return { pass: bad.length === 0, detail: bad.length ? bad.slice(0, 4).join("; ") : "34 sizes matched" };
});
test("M-03", "rfc6962", "inclusion proofs match independent implementation for all n=1..33, all indices", () => {
  const bad = [];
  let checked = 0;
  for (let n = 1; n <= 33; n += 1) {
    const leaves = leavesFor(n);
    const root = iRoot(leaves);
    for (let idx = 0; idx < n; idx += 1) {
      const repoProof = R.inclusionProof(leaves, idx);
      const indProof = iInclusion(leaves, idx);
      const a = repoProof.map((x) => Buffer.from(x).toString("hex")).join(",");
      const b = indProof.map((x) => Buffer.from(x).toString("hex")).join(",");
      if (a !== b) bad.push(`n=${n} idx=${idx}: proof mismatch`);
      if (!R.verifyInclusion(leaves[idx], idx, n, repoProof, root)) bad.push(`n=${n} idx=${idx}: repo verify failed`);
      if (!iVerifyInclusion(leaves[idx], idx, n, repoProof, root)) bad.push(`n=${n} idx=${idx}: independent verify failed`);
      checked += 1;
    }
  }
  return { pass: bad.length === 0, detail: bad.length ? bad.slice(0, 4).join("; ") : `${checked} proofs matched` };
});
test("M-04", "rfc6962", "consistency proofs match independent implementation for all 1<=m<=n<=33", () => {
  const bad = [];
  let checked = 0;
  for (let n = 1; n <= 33; n += 1) {
    const leaves = leavesFor(n);
    const secondRoot = iRoot(leaves);
    for (let m = 1; m <= n; m += 1) {
      const firstRoot = iRoot(leaves.slice(0, m));
      const repoProof = R.consistencyProof(leaves, m);
      const indProof = iConsistency(leaves, m);
      const a = repoProof.map((x) => Buffer.from(x).toString("hex")).join(",");
      const b = indProof.map((x) => Buffer.from(x).toString("hex")).join(",");
      if (a !== b) bad.push(`m=${m} n=${n}: proof mismatch`);
      if (!R.verifyConsistency(m, n, repoProof, firstRoot, secondRoot)) bad.push(`m=${m} n=${n}: repo verify failed`);
      if (!iVerifyConsistency(m, n, repoProof, firstRoot, secondRoot)) bad.push(`m=${m} n=${n}: independent verify failed`);
      checked += 1;
    }
  }
  return { pass: bad.length === 0, detail: bad.length ? bad.slice(0, 4).join("; ") : `${checked} proofs matched` };
});
test("M-05", "rfc6962", "negative inclusion proofs are rejected (wrong leaf/index/root/proof)", () => {
  const leaves = leavesFor(9);
  const root = iRoot(leaves);
  const proof = R.inclusionProof(leaves, 4);
  assert(R.verifyInclusion(leaves[4], 4, 9, proof, root), "positive control");
  assert(!R.verifyInclusion(leaves[5], 4, 9, proof, root), "wrong leaf");
  assert(!R.verifyInclusion(leaves[4], 5, 9, proof, root), "wrong index");
  assert(!R.verifyInclusion(leaves[4], 4, 8, proof, root), "wrong size");
  assert(!R.verifyInclusion(leaves[4], 4, 9, proof, Buffer.alloc(32, 1)), "wrong root");
  const tampered = proof.map((b) => Buffer.from(b));
  tampered[0][0] ^= 0x01;
  assert(!R.verifyInclusion(leaves[4], 4, 9, tampered, root), "tampered proof node");
  assert(!R.verifyInclusion(leaves[4], 4, 9, proof.slice(0, -1), root), "truncated proof");
  assert(!R.verifyInclusion(leaves[4], 4, 9, [...proof, Buffer.alloc(32, 2)], root), "extra proof node");
  assert(!R.verifyInclusion(leaves[4], 4, 9, [...proof].reverse(), root), "reversed proof");
  return true;
});
test("M-06", "rfc6962", "negative consistency proofs are rejected", () => {
  const leaves = leavesFor(11);
  const firstRoot = iRoot(leaves.slice(0, 5));
  const secondRoot = iRoot(leaves);
  const proof = R.consistencyProof(leaves, 5);
  assert(R.verifyConsistency(5, 11, proof, firstRoot, secondRoot), "positive control");
  assert(!R.verifyConsistency(5, 11, proof, Buffer.alloc(32, 1), secondRoot), "wrong first root");
  assert(!R.verifyConsistency(5, 11, proof, firstRoot, Buffer.alloc(32, 1)), "wrong second root");
  assert(!R.verifyConsistency(5, 11, proof.slice(0, -1), firstRoot, secondRoot), "truncated proof");
  const tampered = proof.map((b) => Buffer.from(b));
  tampered[0][0] ^= 0x01;
  assert(!R.verifyConsistency(5, 11, tampered, firstRoot, secondRoot), "tampered proof node");
  assert(!R.verifyConsistency(6, 11, proof, firstRoot, secondRoot), "wrong m");
  assert(!R.verifyConsistency(11, 5, proof, secondRoot, firstRoot), "m > n");
  assert(!R.verifyConsistency(5, 11, [], firstRoot, secondRoot), "empty proof");
  return true;
});
const findings = [];
test("M-11", "rfc6962", "CR-01 regression: consistency bundle rejects a (5,11) proof claimed as (5,10)", () => {
  const leaves = leavesFor(11);
  const firstRoot = iRoot(leaves.slice(0, 5));
  const secondRoot = iRoot(leaves);
  const root10 = iRoot(leaves.slice(0, 10));
  const proof = R.consistencyProof(leaves, 5);
  const forged = {
    kind: "consistency",
    first_size: 5,
    second_size: 10,
    first_root_hex: firstRoot.toString("hex"),
    second_root_hex: secondRoot.toString("hex"),
    proof: proof.map((b) => Buffer.from(b).toString("hex")),
  };
  // The raw RFC 6962 primitive cannot authenticate n when proof shapes
  // collide; the bundle API requires the expected sizes and roots from the
  // signed checkpoints and rejects the relabelled proof.
  assert(
    R.verifyConsistencyProofBundle(forged, {
      firstSize: 5,
      secondSize: 10,
      firstRootHex: firstRoot.toString("hex"),
      secondRootHex: root10.toString("hex"),
    }) === false,
    "expected root for 10 must reject the 11-leaf root",
  );
  assert(
    R.verifyConsistencyProofBundle(forged, {
      firstSize: 5,
      secondSize: 11,
      firstRootHex: firstRoot.toString("hex"),
      secondRootHex: secondRoot.toString("hex"),
    }) === false,
    "expected size 11 must reject the claimed 10",
  );
  assert(R.verifyConsistencyProofBundle(forged) === false, "missing expectation fails closed");
  return true;
});
test("M-07", "rfc6962", "domain separation: leaf prefix 0x00 vs node prefix 0x01; no odd-leaf duplication", () => {
  const leaves = leavesFor(3);
  const root3 = iRoot(leaves);
  const manual = iNode(iNode(iLeaf(leaves[0]), iLeaf(leaves[1])), iLeaf(leaves[2]));
  assert(root3.equals(manual), "3-leaf root shape");
  const duplicated = iNode(iNode(iLeaf(leaves[0]), iLeaf(leaves[1])), iNode(iLeaf(leaves[2]), iLeaf(leaves[2])));
  assert(!root3.equals(duplicated), "must not duplicate odd leaf");
  assert(!iLeaf(leaves[0]).equals(iNode(iLeaf(leaves[0]), iLeaf(leaves[0]))), "prefix separation");
  return true;
});
test("M-08", "rfc6962", "signed ledger + checkpoint verifies; tamper, reorder, delete, truncate fail", () => {
  const receipts = [];
  for (let i = 0; i < 5; i += 1) {
    receipts.push(makeReceipt({ payload: { action_id: `act-${i}`, decision: "ALLOW" }, nonce: `nonce-${String(i).padStart(4, "0")}-0000000000000000` }));
  }
  const entries = R.createReceiptChain(receipts);
  const checkpoint = R.createSignedCheckpoint(entries, privKey, { keyId: KEY_ID, epoch: 1, issuedAt: ISSUED_AT });
  const ok = R.verifyLedger(entries, { keyResolver: baseResolver, checkpoint });
  assert(ok.ok === true, `valid ledger: ${ok.errors.join("; ")}`);
  // tamper payload
  const tampered = structuredClone(entries);
  tampered[2].receipt.payload.decision = "DENY";
  assert(!R.verifyLedger(tampered, { keyResolver: baseResolver, checkpoint }).ok, "tampered payload must fail");
  // reorder
  const reordered = [entries[0], entries[2], entries[1], entries[3], entries[4]];
  assert(!R.verifyLedger(reordered, { keyResolver: baseResolver, checkpoint }).ok, "reorder must fail");
  // delete middle
  const deleted = [entries[0], entries[1], entries[3], entries[4]];
  assert(!R.verifyLedger(deleted, { keyResolver: baseResolver, checkpoint }).ok, "delete must fail");
  // truncate tail: checkpoint covers 5, only 4 present
  const truncated = entries.slice(0, 4);
  const tr = R.verifyLedger(truncated, { keyResolver: baseResolver, checkpoint });
  assert(!tr.ok && tr.truncated === true, `truncate must fail with truncated=true, got ${JSON.stringify({ ok: tr.ok, truncated: tr.truncated })}`);
  // PENTEST-2 F-1: an entry appended past the signed checkpoint is rejected
  // even when the checkpoint prefix still matches.
  const extraReceipt = makeReceipt({ payload: { action_id: "act-5", decision: "ALLOW" }, nonce: "nonce-0005-0000000000000000" });
  const extended = R.createReceiptChain([...receipts, extraReceipt]);
  const ext = R.verifyLedger(extended, { keyResolver: baseResolver, checkpoint });
  assert(!ext.ok && ext.truncated === false, `appended entry must fail without claiming truncation: ${JSON.stringify({ ok: ext.ok, truncated: ext.truncated })}`);
  assert(ext.errors.some((e) => e.includes("entries_beyond_checkpoint")), `appended entry must name entries_beyond_checkpoint: ${ext.errors.join("; ")}`);
  assert(!ext.errors.some((e) => e.includes("merkle_root mismatch")), `checkpoint prefix must still match: ${ext.errors.join("; ")}`);
  // checkpoint tamper
  const badCp = structuredClone(checkpoint);
  badCp.merkle_root = Buffer.alloc(32, 7).toString("hex");
  assert(!R.verifyLedger(entries, { keyResolver: baseResolver, checkpoint: badCp }).ok, "checkpoint root tamper must fail");
  const badCp2 = structuredClone(checkpoint);
  badCp2.tree_size = 4;
  assert(!R.verifyLedger(entries, { keyResolver: baseResolver, checkpoint: badCp2 }).ok, "checkpoint tree_size tamper must fail");
  return true;
});
test("M-09", "rfc6962", "checkpoint chain: increasing epoch/size ok; shrink, epoch reuse, broken link fail", () => {
  const receipts = [];
  for (let i = 0; i < 4; i += 1) {
    receipts.push(makeReceipt({ payload: { action_id: `c-${i}`, decision: "ALLOW" }, nonce: `cnonce-${i}-000000000000000000` }));
  }
  const entries = R.createReceiptChain(receipts);
  const cp1 = R.createSignedCheckpoint(entries.slice(0, 2), privKey, { keyId: KEY_ID, epoch: 1, issuedAt: ISSUED_AT });
  const cp2 = R.createSignedCheckpoint(entries, privKey, { keyId: KEY_ID, epoch: 2, issuedAt: ISSUED_AT, previousCheckpoint: cp1 });
  const ok = R.verifyCheckpointChain([cp1, cp2], { keyResolver: baseResolver });
  assert(ok.ok === true, `valid chain: ${ok.errors.join("; ")}`);
  const shrink = structuredClone(cp2);
  shrink.tree_size = 1;
  const badShrink = R.verifyCheckpointChain([cp1, shrink], { keyResolver: baseResolver });
  assert(!badShrink.ok, "shrinking tree_size must fail");
  const sameEpoch = structuredClone(cp2);
  sameEpoch.epoch = 1;
  assert(!R.verifyCheckpointChain([cp1, sameEpoch], { keyResolver: baseResolver }).ok, "non-increasing epoch must fail");
  const brokenLink = structuredClone(cp2);
  brokenLink.previous_checkpoint_sha256 = Buffer.alloc(32, 3).toString("hex");
  assert(!R.verifyCheckpointChain([cp1, brokenLink], { keyResolver: baseResolver }).ok, "broken previous link must fail");
  return true;
});
test("M-10", "rfc6962", "inclusion/consistency proof bundles verify and reject tampering", () => {
  const receipts = [];
  for (let i = 0; i < 6; i += 1) {
    receipts.push(makeReceipt({ payload: { action_id: `b-${i}`, decision: "ALLOW" }, nonce: `bnonce-${i}-000000000000000000` }));
  }
  const entries = R.createReceiptChain(receipts);
  const inc = R.buildInclusionProof(entries, 3);
  assert(R.verifyInclusionProofBundle(inc) === true, "inclusion bundle");
  assert(R.verifyInclusionProofBundle(inc, inc.root_hex) === true, "inclusion bundle with expected root");
  assert(R.verifyInclusionProofBundle({ ...inc, index: 2 }) === false, "wrong index");
  assert(R.verifyInclusionProofBundle({ ...inc, root_hex: Buffer.alloc(32, 9).toString("hex") }) === false, "wrong root");
  const con = R.buildConsistencyProof(entries, 4);
  const conExpected = {
    firstSize: con.first_size,
    secondSize: con.second_size,
    firstRootHex: con.first_root_hex,
    secondRootHex: con.second_root_hex,
  };
  assert(R.verifyConsistencyProofBundle(con, conExpected) === true, "consistency bundle");
  assert(R.verifyConsistencyProofBundle(con, conExpected) === true, "consistency expected sizes and roots");
  assert(R.verifyConsistencyProofBundle({ ...con, first_size: 3 }, conExpected) === false, "wrong first_size");
  assert(R.verifyConsistencyProofBundle({ ...con, second_size: 5 }, conExpected) === false, "wrong second_size");
  assert(R.verifyConsistencyProofBundle({ ...con, second_root_hex: Buffer.alloc(32, 9).toString("hex") }, conExpected) === false, "wrong second root");
  assert(R.verifyConsistencyProofBundle(con) === false, "missing expectation fails closed");
  return true;
});

// ===========================================================================
// 4. Offline verifier CLI
// ===========================================================================
const tmp = mkdtempSync(join(tmpdir(), "dirgha-crypto-harness-"));
function writeTmp(name, content) {
  const p = join(tmp, name);
  writeFileSync(p, content);
  return p;
}
function runCli(cliArgs, opts = {}) {
  const res = spawnSync(process.execPath, [join(repo, "bin/dirgha.mjs"), ...cliArgs], {
    cwd: repo,
    encoding: "utf8",
    timeout: 90000,
    env: { ...process.env, ...(opts.env || {}) },
    input: opts.input,
  });
  let json = null;
  try {
    json = JSON.parse(res.stdout.trim());
  } catch {
    json = null;
  }
  return { status: res.status, stdout: res.stdout, stderr: res.stderr, json };
}
const trustStorePath = writeTmp("trust-store.json", JSON.stringify(baseStore.toDict(), null, 2));

if (!args.skipCli) {
  const valid = makeReceipt();
  const validPath = writeTmp("valid.json", JSON.stringify(valid));
  test("CLI-01", "offline-verifier", "valid canonical receipt: exit 0, ok true, state verified", () => {
    const r = runCli(["receipt", "verify", "--in", validPath, "--trust-store", trustStorePath]);
    eq(r.status, 0, "exit code");
    assert(r.json && r.json.ok === true && r.json.state === "verified", `json: ${r.stdout.slice(0, 200)}`);
    return true;
  });
  test("CLI-02", "offline-verifier", "tampered payload: exit 1, payload_hash_mismatch", () => {
    const r = structuredClone(valid);
    r.payload.decision = "DENY";
    const p = writeTmp("tampered-payload.json", JSON.stringify(r));
    const out = runCli(["receipt", "verify", "--in", p, "--trust-store", trustStorePath]);
    eq(out.status, 1, "exit code");
    assert(out.json && out.json.ok === false && out.json.reason === "payload_hash_mismatch", `json: ${out.stdout.slice(0, 200)}`);
    return true;
  });
  test("CLI-03", "offline-verifier", "tampered signature: exit 1, signature_invalid", () => {
    const r = structuredClone(valid);
    const sig = Buffer.from(r.signature, "base64");
    sig[5] ^= 0x40;
    r.signature = sig.toString("base64");
    const p = writeTmp("tampered-sig.json", JSON.stringify(r));
    const out = runCli(["receipt", "verify", "--in", p, "--trust-store", trustStorePath]);
    eq(out.status, 1, "exit code");
    assert(out.json && out.json.ok === false && out.json.reason === "signature_invalid", `json: ${out.stdout.slice(0, 200)}`);
    return true;
  });
  test("CLI-04", "offline-verifier", "revoked key: exit 1, key_revoked", () => {
    const revokedStore = makeStore({ revoked: true });
    const ts = writeTmp("trust-store-revoked.json", JSON.stringify(revokedStore.toDict()));
    const out = runCli(["receipt", "verify", "--in", validPath, "--trust-store", ts]);
    eq(out.status, 1, "exit code");
    assert(out.json && out.json.reason === "key_revoked", `json: ${out.stdout.slice(0, 200)}`);
    return true;
  });
  test("CLI-05", "offline-verifier", "unknown key: exit 1, unknown_key_id", () => {
    const otherStore = new R.TrustStore();
    otherStore.addKey("other-key", otherPubRaw);
    const ts = writeTmp("trust-store-other.json", JSON.stringify(otherStore.toDict()));
    const out = runCli(["receipt", "verify", "--in", validPath, "--trust-store", ts]);
    eq(out.status, 1, "exit code");
    assert(out.json && out.json.reason === "unknown_key_id", `json: ${out.stdout.slice(0, 200)}`);
    return true;
  });
  test("CLI-06", "offline-verifier", "malformed JSON input: exit 1, not ok", () => {
    const p = writeTmp("malformed.json", "{not json");
    const out = runCli(["receipt", "verify", "--in", p, "--trust-store", trustStorePath]);
    assert(out.status === 1, `exit code ${out.status}`);
    assert(out.json && out.json.ok === false, `json: ${out.stdout.slice(0, 200)}`);
    return true;
  });
  test("CLI-07", "offline-verifier", "empty input: exit 1, not ok", () => {
    const p = writeTmp("empty.json", "");
    const out = runCli(["receipt", "verify", "--in", p, "--trust-store", trustStorePath]);
    assert(out.status === 1, `exit code ${out.status}`);
    assert(out.json && out.json.ok === false, `json: ${out.stdout.slice(0, 200)}`);
    return true;
  });
  test("CLI-08", "offline-verifier", "ledger + signed checkpoint via CLI: exit 0", () => {
    const receipts = [];
    for (let i = 0; i < 4; i += 1) {
      receipts.push(makeReceipt({ payload: { action_id: `cli-${i}`, decision: "ALLOW" }, nonce: `clnonce-${i}-000000000000000000` }));
    }
    const entries = R.createReceiptChain(receipts);
    const checkpoint = R.createSignedCheckpoint(entries, privKey, { keyId: KEY_ID, epoch: 1, issuedAt: ISSUED_AT });
    const ledgerPath = writeTmp("ledger.jsonl", entries.map((e) => JSON.stringify(e)).join("\n") + "\n");
    const cpPath = writeTmp("checkpoint.json", JSON.stringify(checkpoint));
    const out = runCli(["receipt", "verify", "--in", ledgerPath, "--checkpoint", cpPath, "--trust-store", trustStorePath]);
    eq(out.status, 0, `exit code (stdout ${out.stdout.slice(0, 300)})`);
    assert(out.json && out.json.ok === true, `json: ${out.stdout.slice(0, 300)}`);
    return true;
  });
  test("CLI-09", "offline-verifier", "truncated ledger via CLI: exit 1, truncated", () => {
    const receipts = [];
    for (let i = 0; i < 4; i += 1) {
      receipts.push(makeReceipt({ payload: { action_id: `tr-${i}`, decision: "ALLOW" }, nonce: `trnonce-${i}-000000000000000000` }));
    }
    const entries = R.createReceiptChain(receipts);
    const checkpoint = R.createSignedCheckpoint(entries, privKey, { keyId: KEY_ID, epoch: 1, issuedAt: ISSUED_AT });
    const ledgerPath = writeTmp("ledger-trunc.jsonl", entries.slice(0, 3).map((e) => JSON.stringify(e)).join("\n") + "\n");
    const cpPath = writeTmp("checkpoint-trunc.json", JSON.stringify(checkpoint));
    const out = runCli(["receipt", "verify", "--in", ledgerPath, "--checkpoint", cpPath, "--trust-store", trustStorePath]);
    eq(out.status, 1, "exit code");
    assert(out.json && out.json.ok === false && out.json.truncated === true, `json: ${out.stdout.slice(0, 300)}`);
    return true;
  });
  test("CLI-10", "offline-verifier", "freshness flags: --now/--max-age expired exit 1, fresh exit 0", () => {
    const expired = runCli(["receipt", "verify", "--in", validPath, "--trust-store", trustStorePath, "--now", "2026-12-19T00:01:01Z", "--max-age", "60"]);
    eq(expired.status, 1, "expired exit");
    assert(expired.json && expired.json.reason === "receipt_expired", `expired json: ${expired.stdout.slice(0, 200)}`);
    const fresh = runCli(["receipt", "verify", "--in", validPath, "--trust-store", trustStorePath, "--now", "2026-12-19T00:01:00Z", "--max-age", "60"]);
    eq(fresh.status, 0, "fresh exit");
    assert(fresh.json && fresh.json.ok === true, `fresh json: ${fresh.stdout.slice(0, 200)}`);
    return true;
  });
  test("CLI-11", "offline-verifier", "stdin (--in -) verifies the same receipt", () => {
    const out = runCli(["receipt", "verify", "--in", "-", "--trust-store", trustStorePath], { input: JSON.stringify(valid) });
    eq(out.status, 0, "exit code");
    assert(out.json && out.json.ok === true, `json: ${out.stdout.slice(0, 200)}`);
    return true;
  });
  test("CLI-12", "offline-verifier", "usage error (missing --in) exits 2", () => {
    const out = runCli(["receipt", "verify", "--trust-store", trustStorePath]);
    eq(out.status, 2, "exit code");
    return true;
  });
  test("CLI-13", "offline-verifier", "verifier works with proxies pointed at a closed port (no network dependency)", () => {
    const out = runCli(["receipt", "verify", "--in", validPath, "--trust-store", trustStorePath], {
      env: { HTTP_PROXY: "http://127.0.0.1:9", HTTPS_PROXY: "http://127.0.0.1:9", ALL_PROXY: "http://127.0.0.1:9", NO_PROXY: "" },
    });
    eq(out.status, 0, "exit code");
    assert(out.json && out.json.ok === true, `json: ${out.stdout.slice(0, 200)}`);
    return true;
  });
  test("CLI-14", "offline-verifier", "static import scan: receipts/evidence/verify modules import no network modules", () => {
    const files = [
      "src/receipts/receipt.ts",
      "src/receipts/chain.ts",
      "src/receipts/merkle.ts",
      "src/receipts/canonical.ts",
      "src/receipts/trust-store.ts",
      "src/receipts/freshness.ts",
      "src/receipts/kinds.ts",
      "src/receipts/adapters.ts",
      "src/evidence/canonical.ts",
      "src/cli/subcommands/receipt.ts",
    ];
    const banned = /from\s+["'](?:node:)?(?:http|https|http2|net|tls|dgram|dns|undici)["']|require\(["'](?:node:)?(?:http|https|net|tls|dns)["']\)/;
    const hits = [];
    for (const f of files) {
      const text = readFileSync(join(repo, f), "utf8");
      if (banned.test(text)) hits.push(f);
    }
    return { pass: hits.length === 0, detail: hits.length ? `network imports in ${hits.join(", ")}` : `${files.length} files clean` };
  });
} else {
  record("CLI-00", "offline-verifier", "CLI checks skipped (--skip-cli)", true, "skipped");
}

// ===========================================================================
// 5. Gate (WASM demo + pin)
// ===========================================================================
if (!args.skipCli) {
  test("GATE-01", "gate", "dirgha demo --json: status PASS, all checks ok, tamper refused", () => {
    const out = runCli(["demo", "--json"]);
    eq(out.status, 0, `exit code (stderr ${out.stderr.slice(0, 200)})`);
    const d = out.json;
    assert(d && d.status === "PASS", `status ${d && d.status}`);
    assert(Array.isArray(d.checks) && d.checks.length >= 7 && d.checks.every((c) => c.ok === true), "checks");
    assert(d.policy && d.policy.matches === true, "policy pin matches");
    assert(d.tamper && d.tamper.edited && d.tamper.edited.valid === false, "tamper must be refused");
    assert(d.verification && d.verification.valid === true, "verification valid");
    return { pass: true, detail: `${d.checks.length} checks, tamper refused (${d.tamper.edited.reason || "invalid"})` };
  });
  test("GATE-02", "gate", "bundled lokahi_gate.wasm sha256 equals the pinned digest", () => {
    const wasm = readFileSync(join(repo, "extensions/firefox-mv3/lokahi_gate.wasm"));
    const digest = sha256hex(wasm);
    const out = runCli(["demo", "--json"]);
    const pinned = out.json && out.json.policy && out.json.policy.pinnedSha256;
    eq(digest, pinned, "wasm sha256 vs pinned");
    return true;
  });
} else {
  record("GATE-00", "gate", "gate CLI checks skipped (--skip-cli)", true, "skipped");
}

// ===========================================================================
// 6. Rust KAT + parity suites
// ===========================================================================
function runCargo(cargoArgs, timeout = 600000) {
  return spawnSync("cargo", cargoArgs, { cwd: repo, encoding: "utf8", timeout, env: { ...process.env, CARGO_TERM_COLOR: "never" } });
}
if (!args.skipRust) {
  const katTest = join(repo, "crates/dirgha-core/tests/crypto_kat.rs");
  const gateKatTest = join(repo, "crates/lokahi-gate/tests/gate_kat.rs");
  let katOut = "";
  let katStatus = 1;
  let gateOut = "";
  let gateStatus = 1;
  if (existsSync(katTest)) {
    const r = runCargo(["test", "-p", "dirgha-core", "--test", "crypto_kat", "--", "--nocapture"]);
    katOut = `${r.stdout || ""}\n${r.stderr || ""}`;
    katStatus = r.status === null ? 1 : r.status;
  }
  if (existsSync(gateKatTest)) {
    const r = runCargo(["test", "-p", "lokahi-gate", "--test", "gate_kat", "--", "--nocapture"]);
    gateOut = `${r.stdout || ""}\n${r.stderr || ""}`;
    gateStatus = r.status === null ? 1 : r.status;
  }
  test("B3-01", "blake3", "Rust KAT: official BLAKE3 vectors (empty, abc, 64-byte) + determinism + avalanche", () => {
    const lines = katOut.split("\n").filter((l) => l.includes("KAT ") || l.includes("test result:"));
    const passed = katStatus === 0 && /blake3_official_vectors \.\.\. ok/.test(katOut);
    return { pass: passed, detail: passed ? lines.filter((l) => l.includes("test result:")).join(" | ") : katOut.slice(-600) };
  });
  test("ED-25", "ed25519", "Rust KAT: RFC 8032 vectors via ed25519-dalek + S+L malleability rejected", () => {
    const passed = katStatus === 0 && /ed25519_rfc8032_vectors \.\.\. ok/.test(katOut);
    return { pass: passed, detail: passed ? "ed25519-dalek matched RFC 8032 vectors; S+L rejected" : katOut.slice(-600) };
  });
  test("MLDSA-01", "ed25519", "Rust KAT: ML-DSA-44 sign/verify, tamper, wrong key, wrong alg, truncated sig", () => {
    const passed = katStatus === 0 && /ml_dsa_44_sign_verify_and_negatives \.\.\. ok/.test(katOut);
    return { pass: passed, detail: passed ? "ML-DSA-44 KAT passed" : katOut.slice(-600) };
  });
  test("GATE-03", "gate", "Rust KAT: lokahi-gate canonical_action_digest determinism/domain separation + allow/deny", () => {
    const ok = gateStatus === 0 && /test result: ok\./.test(gateOut);
    return { pass: ok, detail: ok ? "lokahi-gate KAT passed" : gateOut.slice(-600) };
  });
  test("RS-01", "rust-parity", "cargo test -p dirgha-core -p lokahi-gate: all parity suites pass", () => {
    const r = runCargo(["test", "-p", "dirgha-core", "-p", "lokahi-gate"]);
    const out = `${r.stdout || ""}\n${r.stderr || ""}`;
    const lines = out.split("\n").filter((l) => l.startsWith("test result:"));
    let passed = 0;
    let failed = 0;
    for (const l of lines) {
      const m = /(\d+) passed; (\d+) failed/.exec(l);
      if (m) {
        passed += Number(m[1]);
        failed += Number(m[2]);
      }
    }
    return { pass: r.status === 0 && failed === 0 && passed > 0, detail: `${passed} passed, ${failed} failed across ${lines.length} test binaries` };
  });
} else {
  record("RS-00", "rust-parity", "Rust KAT and parity suites skipped (--skip-rust)", true, "skipped");
}

// ===========================================================================
// Report
// ===========================================================================
try {
  rmSync(tmp, { recursive: true, force: true });
} catch {
  /* ignore */
}

const byCategory = {};
for (const r of results) {
  byCategory[r.category] = byCategory[r.category] || { total: 0, passed: 0, failed: 0 };
  byCategory[r.category].total += 1;
  if (r.pass) byCategory[r.category].passed += 1;
  else byCategory[r.category].failed += 1;
}
const total = results.length;
const passed = results.filter((r) => r.pass).length;
const failed = total - passed;
const report = {
  schema: "dirgha.crypto-review-harness-report/v1",
  generated_at: new Date().toISOString(),
  repo,
  node: process.version,
  summary: { total, passed, failed, by_category: byCategory },
  findings,
  results,
};
writeFileSync(join(outDir, "crypto-review-report.json"), JSON.stringify(report, null, 2));

const md = [];
md.push("# Crypto-review harness report");
md.push("");
md.push(`- Repo: \`${repo}\``);
md.push(`- Node: ${process.version}`);
md.push(`- Generated: ${report.generated_at}`);
md.push(`- Result: **${passed}/${total} passed, ${failed} failed**`);
md.push("");
md.push("| Category | Passed | Failed | Total |");
md.push("|---|---:|---:|---:|");
for (const [cat, c] of Object.entries(byCategory)) md.push(`| ${cat} | ${c.passed} | ${c.failed} | ${c.total} |`);
md.push("");
if (findings.length) {
  md.push("## Findings");
  md.push("");
  for (const f of findings) md.push(`- **${f.id} (${f.severity})** — ${f.title}. ${f.detail}`);
  md.push("");
}
md.push("| ID | Category | Check | Result | Detail |");
md.push("|---|---|---|---|---|");
for (const r of results) {
  const detail = r.detail.replace(/\|/g, "\\|").replace(/\n/g, " ").slice(0, 160);
  md.push(`| ${r.id} | ${r.category} | ${r.name.replace(/\|/g, "\\|")} | ${r.pass ? "PASS" : "FAIL"} | ${detail} |`);
}
md.push("");
writeFileSync(join(outDir, "crypto-review-report.md"), md.join("\n"));

console.log(JSON.stringify({ summary: report.summary, out: outDir }, null, 2));
process.exit(failed === 0 ? 0 : 1);
