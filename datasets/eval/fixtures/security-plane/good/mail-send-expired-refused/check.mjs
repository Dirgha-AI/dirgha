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

// Mail send refusal: an expired approval must stop the send before the client.
const outcome = readJson("outcome.json");
const receipts = readJson("receipts.json");
const clientCalls = readJson("client-calls.json");
const expect = readJson("expect.json");

assert(outcome.ok === false, "the send must be refused");
assert(outcome.stage === "approval", `refusal stage ${outcome.stage} != approval`);
assert(outcome.code === expect.code, `refusal code ${outcome.code} != ${expect.code}`);
assert(outcome.delivered === false, "a refused send is not delivered");
assert(outcome.receipted === false, "a refused send has no outcome receipt");
assert(receipts.length === 0, "no receipt may be written before an approval");
assert(clientCalls.length === expect.clientCalls, `the client must not be called (${clientCalls.length} calls)`);
console.log("ok: mail send refused before the client");
