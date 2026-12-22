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

// Pay spend: the rail may only be reached through an approved intent, and the
// decision receipt must bind that exact intent before the rail runs.
const intent = readJson("intent.json");
const approval = readJson("approval.json");
const decision = readJson("decision.json");
const outcome = readJson("outcome.json");
const receipts = readJson("receipts.json");
const railCalls = readJson("rail-calls.json");
const expect = readJson("expect.json");
const trustedKey = trustedKeyFrom();

const intentDigest = `sha256:${sha256(
  jcs({
    workspaceId: intent.workspaceId,
    amount: intent.amount,
    currency: intent.currency,
    counterparty: intent.counterparty,
    walletRef: intent.walletRef,
    reason: intent.reason,
    memo: intent.memo ?? null,
  }),
)}`;
const actionInput = {
  amount: intent.amount,
  currency: intent.currency,
  counterparty: intent.counterparty,
  reason: intent.reason,
  walletRef: intent.walletRef,
  ...(intent.memo !== undefined ? { memo: intent.memo } : {}),
};
const approvalDigest = sha256(jcs(actionInput));
assert(approval.action.inputDigest === approvalDigest, "the approval must bind the exact spend input");
assert(approval.kind === "spend" && approval.status === "approved", "the approval must be an approved spend");

const trace = verifyDecisionTrace(decision);
assert(decision.effect === "allow" && decision.allowed === true, "Guard must allow the spend");
assert(trace.inputs.tool === "pay" && trace.inputs.action === "spend", "Guard call shape");
assert(trace.inputs.target === intent.counterparty, "Guard target must be the counterparty");

assert(receipts.length === 2, "expected a decision and an outcome receipt");
assert(receipts[0].stage === "decision" && receipts[1].stage === "outcome", "decision receipt must precede the outcome");
assert(receipts[0].intentDigest === intentDigest && receipts[1].intentDigest === intentDigest, "receipts must bind the intent digest");
const decisionPayload = verifyCanonicalReceipt(receipts[0].receipt, trustedKey, "pay.spend.decision");
const outcomePayload = verifyCanonicalReceipt(receipts[1].receipt, trustedKey, "pay.spend.outcome");

for (const payload of [decisionPayload, outcomePayload]) {
  assert(payload.source_schema === "dirgha.pay.spend-receipt-payload/v1", "payload schema");
  assert(payload.module === "pay", "payload module");
  assert(payload.intent_digest === intentDigest, "payload intent digest");
  assert(payload.workspace_id === intent.workspaceId, "payload workspace");
  assert(payload.amount === intent.amount, "payload amount");
  assert(payload.currency === intent.currency, "payload currency");
  assert(payload.counterparty === intent.counterparty, "payload counterparty");
  assert(payload.wallet_ref === intent.walletRef, "payload wallet");
  assert(payload.approval_digest === approvalDigest, "payload approval digest");
  assert(payload.approval_kind === "spend", "payload approval kind");
  assert(payload.approval_status === "approved", "payload approval status");
  assert(payload.verdict === decision.effect, "payload verdict");
  assert(payload.action_digest === actionDigestOf(trace), "payload action digest");
  assert(
    payload.inputs_digest === trace.inputsDigest &&
      payload.trace_hash === trace.traceHash &&
      payload.trace_id === trace.traceId,
    "payload trace digests",
  );
  assert(
    JSON.stringify(payload.rule_ids) === JSON.stringify([...new Set(decision.ruleIds)].sort()),
    "payload rule ids",
  );
}
assert(outcomePayload.outcome === "authorized", "the outcome receipt must record the authorization");

assert(outcome.ok === expect.ok && outcome.code === expect.code, "spend outcome");
assert(outcome.settled === expect.settled, "a simulated authorization is not a settlement");
assert(outcome.receipted === true, "the outcome must be receipted");
assert(railCalls.length === expect.railCalls, `rail calls ${railCalls.length} != ${expect.railCalls}`);
assert(railCalls[0].intentDigest === intentDigest, "the rail must receive the intent digest");
assert(railCalls[0].approvalId === approval.id, "the rail must receive the approval id");
assert(
  railCalls[0].amount === intent.amount && railCalls[0].counterparty === intent.counterparty,
  "the rail request must match the intent",
);
console.log("ok: pay spend receipt bound");
