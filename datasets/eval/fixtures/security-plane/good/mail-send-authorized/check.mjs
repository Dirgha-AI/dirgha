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

// Mail send: the client may only be reached through an approved intent, and the
// decision receipt must bind the message identity (body by digest) first.
const body = readFileSync("body.txt", "utf8");
const intent = readJson("intent.json");
const approval = readJson("approval.json");
const decision = readJson("decision.json");
const outcome = readJson("outcome.json");
const receipts = readJson("receipts.json");
const clientCalls = readJson("client-calls.json");
const expect = readJson("expect.json");
const trustedKey = trustedKeyFrom();

const bodyDigest = `sha256:${sha256(body)}`;
assert(intent.bodyDigest === bodyDigest, "the intent must bind the body digest");
const intentDigest = `sha256:${sha256(
  jcs({
    workspaceId: intent.workspaceId,
    recipient: intent.recipient,
    subject: intent.subject,
    bodyDigest: intent.bodyDigest,
    attachments: [...intent.attachments],
    purpose: intent.purpose,
  }),
)}`;
const actionInput = {
  recipient: intent.recipient,
  subject: intent.subject,
  bodyDigest: intent.bodyDigest,
  attachments: [...intent.attachments],
  purpose: intent.purpose,
};
const approvalDigest = sha256(jcs(actionInput));
assert(approval.action.inputDigest === approvalDigest, "the approval must bind the exact mail input");
assert(approval.kind === "mail_send" && approval.status === "approved", "the approval must be an approved mail_send");

const trace = verifyDecisionTrace(decision);
assert(decision.effect === "allow" && decision.allowed === true, "Guard must allow the send");
assert(trace.inputs.tool === "mail_send" && trace.inputs.action === "network", "Guard call shape");
assert(trace.masking.applied === true, "the Guard trace must record masking");
assert(!JSON.stringify(trace.inputs).includes(intent.recipient), "the Guard trace must mask the recipient");

assert(receipts.length === 2, "expected a decision and an outcome receipt");
assert(receipts[0].stage === "decision" && receipts[1].stage === "outcome", "decision receipt must precede the outcome");
const decisionPayload = verifyCanonicalReceipt(receipts[0].receipt, trustedKey, "mail.send.decision");
const outcomePayload = verifyCanonicalReceipt(receipts[1].receipt, trustedKey, "mail.send.outcome");

for (const payload of [decisionPayload, outcomePayload]) {
  assert(payload.source_schema === "dirgha.mail.send-receipt-payload/v1", "payload schema");
  assert(payload.module === "mail", "payload module");
  assert(payload.intent_digest === intentDigest, "payload intent digest");
  assert(payload.workspace_id === intent.workspaceId, "payload workspace");
  assert(payload.recipient === intent.recipient, "payload recipient");
  assert(payload.subject === intent.subject, "payload subject");
  assert(payload.body_digest === bodyDigest, "payload body digest");
  assert(JSON.stringify(payload.attachment_digests) === JSON.stringify([...intent.attachments]), "payload attachments");
  assert(payload.approval_digest === approvalDigest, "payload approval digest");
  assert(payload.approval_kind === "mail_send", "payload approval kind");
  assert(payload.approval_status === "approved", "payload approval status");
  assert(payload.verdict === decision.effect, "payload verdict");
  assert(payload.action_digest === actionDigestOf(trace), "payload action digest");
  assert(
    payload.inputs_digest === trace.inputsDigest &&
      payload.trace_hash === trace.traceHash &&
      payload.trace_id === trace.traceId,
    "payload trace digests",
  );
}
assert(outcomePayload.outcome === "sent", "the outcome receipt must record the send");

assert(outcome.ok === expect.ok && outcome.code === expect.code, "mail outcome");
assert(outcome.delivered === expect.delivered, "a simulated send is not a delivery");
assert(outcome.receipted === true, "the outcome must be receipted");
assert(clientCalls.length === expect.clientCalls, `client calls ${clientCalls.length} != ${expect.clientCalls}`);
assert(clientCalls[0].intentDigest === intentDigest, "the client must receive the intent digest");
assert(clientCalls[0].approvalId === approval.id, "the client must receive the approval id");
assert(clientCalls[0].bodyDigest === bodyDigest, "the client must receive the body digest");
console.log("ok: mail send receipt bound");
