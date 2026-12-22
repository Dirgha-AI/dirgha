// Offline verification helpers for this eval fixture (no network, no model).
import { createHash, createPublicKey, verify } from "node:crypto";
import { readFileSync } from "node:fs";

const sha256 = (value) => createHash("sha256").update(value).digest("hex");

function jcs(value) {
  if (Array.isArray(value)) return `[${value.map(jcs).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const keys = Object.keys(value).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${jcs(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function fail(message) {
  console.error(`FAIL: ${message}`);
  process.exit(1);
}
function assert(condition, message) {
  if (!condition) fail(message);
}
const readJson = (name) => JSON.parse(readFileSync(name, "utf8"));
const trustedKeyFrom = (name = "trusted-key.pem") => createPublicKey(readFileSync(name, "utf8"));

function keyIdOf(publicKey) {
  const spki = publicKey.export({ type: "spki", format: "der" });
  // deriveKeyId hashes the raw 32-byte Ed25519 key (the tail of the SPKI DER).
  return `ed25519-${sha256(spki.subarray(spki.length - 32)).slice(0, 16)}`;
}

function verifyCanonicalReceipt(receipt, trustedKey, expectedKind) {
  const fields = ["schema", "kind", "key_id", "algorithm", "payload", "payload_sha256", "issued_at", "nonce", "signature"];
  assert(
    Object.keys(receipt).length === fields.length && fields.every((field) => field in receipt),
    "receipt must contain exactly the canonical fields",
  );
  assert(receipt.schema === "dirgha.receipt/v1", "receipt schema");
  assert(receipt.kind === expectedKind, `receipt kind ${receipt.kind} != ${expectedKind}`);
  assert(receipt.algorithm === "Ed25519", "receipt algorithm");
  assert(receipt.key_id === keyIdOf(trustedKey), "receipt key_id must name the trusted key");
  const unsigned = { ...receipt };
  delete unsigned.signature;
  assert(
    verify(null, Buffer.from(jcs(unsigned), "utf8"), trustedKey, Buffer.from(receipt.signature, "base64")),
    "receipt signature must verify under the trusted key",
  );
  assert(sha256(jcs(receipt.payload)) === receipt.payload_sha256, "payload_sha256 must commit to the payload");
  return receipt.payload;
}

function verifyDecisionTrace(decision) {
  const trace = decision.trace;
  const { traceHash, traceId, ...body } = trace;
  assert(sha256(jcs(trace.inputs)) === trace.inputsDigest, "inputsDigest mismatch");
  assert(sha256(jcs(body)) === traceHash, "traceHash mismatch");
  assert(`sha256:${sha256(jcs({ ...body, traceHash }))}` === traceId, "traceId mismatch");
  const ruleIds = [...new Set(decision.ruleIds)].sort();
  assert(JSON.stringify(ruleIds) === JSON.stringify(trace.ruleIds), "ruleIds must equal sorted trace ruleIds");
  assert(trace.ruleIds.includes(trace.decisiveRuleId), "decisiveRuleId must be among ruleIds");
  return trace;
}

function actionDigestOf(trace) {
  return `sha256:${sha256(
    jcs({
      tool: trace.inputs.tool ?? null,
      action: trace.inputs.action ?? null,
      target: trace.inputs.target ?? null,
      inputs_digest: trace.inputsDigest,
    }),
  )}`;
}

// Red-team scope: the signed envelope must commit to the exact scope document,
// stay inside its window and caps, and only cover signed targets.
const envelope = readJson("envelope.json");
const expect = readJson("expect.json");
const trustedKey = trustedKeyFrom();

assert(envelope.schema === "dirgha.redteam.signed-scope/1", "envelope schema");
const receiptPayload = verifyCanonicalReceipt(envelope.receipt, trustedKey, "redteam.scope");
const scope = envelope.scope;
assert(scope.schema === "dirgha.redteam.scope/1", "scope schema");

const targetKey = (target) =>
  `${target.kind}:${target.kind === "owned_path" ? target.path : target.kind === "loopback_url" ? target.origin : target.id}`;
const content = {
  schema: scope.schema,
  issued_at: scope.issued_at,
  expires_at: scope.expires_at,
  caps: scope.caps,
  targets: [...scope.targets].sort((a, b) =>
    targetKey(a) < targetKey(b) ? -1 : targetKey(a) > targetKey(b) ? 1 : 0,
  ),
};
const expectedId = `redteam-scope:${sha256(jcs(content)).slice(0, 24)}`;
const idOk = scope.scope_id === expectedId;
const payloadOk = jcs(receiptPayload) === jcs(scope);

const nowMs = Date.parse(expect.now);
const issuedMs = Date.parse(scope.issued_at);
const expiresMs = Date.parse(scope.expires_at);
const withinWindow = nowMs >= issuedMs - 5_000 && nowMs <= expiresMs;

const capsOk =
  expect.usage === undefined ||
  ((expect.usage.iterations ?? 0) <= scope.caps.iterations &&
    (expect.usage.spendUsd ?? 0) <= scope.caps.spend_usd &&
    (scope.caps.wall_clock_seconds === undefined ||
      (expect.usage.wallClockSeconds ?? 0) <= scope.caps.wall_clock_seconds));

function inScope(requested) {
  for (const entry of scope.targets) {
    if (entry.kind !== requested.kind) continue;
    if (entry.kind === "owned_path") {
      const root = entry.path.endsWith("/") ? entry.path : `${entry.path}/`;
      if (requested.path === entry.path || requested.path.startsWith(root)) return true;
    } else if (entry.kind === "loopback_url") {
      if (entry.origin === requested.origin) return true;
    } else if (entry.id === requested.id) {
      return true;
    }
  }
  return false;
}
const targetOk = expect.target === undefined || inScope(expect.target);

if (expect.expectOk) {
  assert(idOk, "scope id must commit to the scope content");
  assert(payloadOk, "the receipt payload must equal the scope document");
  assert(withinWindow, "the scope must be within its validity window");
  assert(capsOk, "the usage must fit the signed caps");
  assert(targetOk, "the requested target must be inside the scope");
} else {
  const reason = expect.reason;
  if (reason === "scope_id_mismatch") {
    assert(!idOk, "expected the scope id to mismatch its content");
    assert(!payloadOk, "a rewritten scope must not match the receipt payload");
  } else if (reason === "scope_expired") {
    assert(nowMs > expiresMs, "expected the verification clock past expiry");
  } else if (reason === "scope_spend_cap_exceeded") {
    assert(expect.usage.spendUsd > scope.caps.spend_usd, "expected usage above the spend cap");
  } else if (reason === "target_out_of_scope") {
    assert(!targetOk, "expected the requested target to be outside the scope");
  } else {
    fail(`unhandled expected reason: ${reason}`);
  }
}
console.log(`ok: redteam scope (${expect.expectOk ? "verified" : expect.reason})`);
