// Offline verifier for a canonical Guard decision receipt (dirgha.receipt/v1).
// Independent re-derivation: canonical JSON, SHA-256 digests, Ed25519.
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

const receipt = JSON.parse(readFileSync("receipt.json", "utf8"));
const decision = JSON.parse(readFileSync("decision.json", "utf8"));
const trustedKey = createPublicKey(readFileSync("trusted-key.pem", "utf8"));
const expect = JSON.parse(readFileSync("expect.json", "utf8"));

const canonicalFields = [
  "schema",
  "kind",
  "key_id",
  "algorithm",
  "payload",
  "payload_sha256",
  "issued_at",
  "nonce",
  "signature",
];
assert(
  Object.keys(receipt).length === canonicalFields.length &&
    canonicalFields.every((field) => field in receipt),
  "receipt must contain exactly the canonical fields",
);
assert(receipt.schema === "dirgha.receipt/v1", "unsupported receipt schema");
assert(receipt.kind === "guard.decision", "receipt kind must be guard.decision");
assert(receipt.algorithm === "Ed25519", "receipt algorithm must be Ed25519");

const spki = trustedKey.export({ type: "spki", format: "der" });
// deriveKeyId hashes the raw 32-byte Ed25519 key (the tail of the SPKI DER).
const rawPublicKey = spki.subarray(spki.length - 32);
const expectedKeyId = `ed25519-${sha256(rawPublicKey).slice(0, 16)}`;
assert(receipt.key_id === expectedKeyId, "key_id must name the trusted key");

const unsigned = { ...receipt };
delete unsigned.signature;
const signatureOk = verify(
  null,
  Buffer.from(jcs(unsigned), "utf8"),
  trustedKey,
  Buffer.from(receipt.signature, "base64"),
);
const payloadHashOk = sha256(jcs(receipt.payload)) === receipt.payload_sha256;

if (!expect.valid) {
  assert(signatureOk === false, "expected the signature to fail verification");
  assert(payloadHashOk === false, "expected the payload hash to mismatch");
  process.exit(0);
}

assert(signatureOk, "receipt signature must verify under the trusted key");
assert(payloadHashOk, "payload_sha256 must commit to the payload");

// Re-derive the decision trace digests.
const trace = decision.trace;
const { traceHash, traceId, ...traceBody } = trace;
assert(sha256(jcs(trace.inputs)) === trace.inputsDigest, "inputsDigest mismatch");
assert(sha256(jcs(traceBody)) === traceHash, "traceHash mismatch");
assert(`sha256:${sha256(jcs({ ...traceBody, traceHash }))}` === traceId, "traceId mismatch");
const ruleIds = [...new Set(decision.ruleIds)].sort();
assert(JSON.stringify(ruleIds) === JSON.stringify(trace.ruleIds), "decision ruleIds must equal sorted trace ruleIds");
assert(trace.ruleIds.includes(trace.decisiveRuleId), "decisiveRuleId must be among ruleIds");

// Re-derive the receipt payload from the decision.
const actionDigest = `sha256:${sha256(
  jcs({
    tool: trace.inputs.tool ?? null,
    action: trace.inputs.action ?? null,
    target: trace.inputs.target ?? null,
    inputs_digest: trace.inputsDigest,
  }),
)}`;
const expectedPayload = {
  source_schema: "dirgha.guard.decision-log.v1",
  module: "dirgha-cli",
  verdict: decision.effect,
  requires_approval: decision.requiresApproval,
  rule_ids: ruleIds,
  decisive_rule_id: trace.decisiveRuleId,
  policy_version: decision.policyVersion,
  action_digest: actionDigest,
  inputs_digest: trace.inputsDigest,
  trace_hash: trace.traceHash,
  trace_id: trace.traceId,
};
assert(jcs(receipt.payload) === jcs(expectedPayload), "receipt payload does not match the decision");

assert(receipt.payload.verdict === expect.verdict, `verdict ${receipt.payload.verdict} != ${expect.verdict}`);
assert(
  receipt.payload.requires_approval === expect.requiresApproval,
  "requires_approval does not match the expectation",
);
assert(receipt.payload.verdict !== "allow" || receipt.payload.requires_approval === false, "an allow must not require approval");
console.log(`ok: guard receipt ${receipt.payload.verdict}`);
