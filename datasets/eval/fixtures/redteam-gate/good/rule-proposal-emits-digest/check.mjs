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

// Rule proposal from a finding: deterministic id and digests, deny/ask only,
// never a reserved id, and refusals that name their code.
const finding = readJson("finding.json");
const result = readJson("result.json");
const expect = readJson("expect.json");

function slug(value) {
  const out = value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  return out.length > 0 ? out : "x";
}

if (!expect.ok) {
  assert(result.ok === false, "expected a refusal");
  assert(result.code === expect.code, `refusal code ${result.code} != ${expect.code}`);
  assert(typeof result.reason === "string" && result.reason.length > 0, "a refusal must explain itself");
  if (expect.code === "unsafe_target") {
    assert(finding.file.startsWith("/"), "unsafe_target is expected for an absolute path");
  }
} else {
  assert(result.ok === true, `expected a proposal, got ${result.code}: ${result.reason}`);
  const proposal = result.proposal;
  assert(proposal.schema === "dirgha.guard.rule-proposal.v1", "proposal schema");

  const targetKind = proposal.explain.targetKind;
  const target = proposal.explain.target;
  const state = finding.state ?? "unknown";
  const identity = {
    scanner: finding.scanner,
    ruleId: finding.ruleId,
    severity: finding.severity,
    state,
    targetKind,
    target,
    fingerprint: finding.fingerprint ?? null,
  };
  const findingDigest = sha256(jcs(identity));
  assert(proposal.findingDigest === findingDigest, "finding digest must commit to the finding identity");
  assert(
    proposal.proposalId === `scan.${slug(finding.scanner)}.${slug(finding.ruleId)}.${findingDigest.slice(0, 12)}`,
    "proposal id must derive from the finding",
  );
  assert(!/^(guard\.|builtin\.|builtin-)/.test(proposal.proposalId), "proposal id must not claim a reserved namespace");

  const credential = finding.scanner === "dirgha-builtin-secrets" || finding.ruleId.startsWith("builtin-");
  const expectedEffect = credential
    ? "deny"
    : finding.severity === "critical" || finding.severity === "error"
      ? "deny"
      : finding.severity === "warning"
        ? "ask"
        : null;
  assert(expectedEffect !== null, "the finding must justify an effect");
  assert(proposal.effect === expectedEffect, `effect ${proposal.effect} != ${expectedEffect}`);
  assert(proposal.rule.effect === expectedEffect, "the rule effect must match the proposal");
  assert(proposal.rule.effect !== "allow", "a proposal must never allow");
  assert(proposal.rule.action === (targetKind === "file" ? "write" : "network"), "rule action must follow the target kind");
  assert(proposal.rule.resource === target, "rule resource must be the normalized target");
  assert(proposal.rule.id === proposal.proposalId, "rule id must be the proposal id");
  assert(sha256(jcs(proposal.rule)) === proposal.ruleDigest, "rule digest");

  const basis = proposal.explain.basis;
  for (const token of [`effect:${expectedEffect}`, `scanner:${finding.scanner}`, `severity:${finding.severity}`, `state:${state}`, `target:${targetKind}`]) {
    assert(basis.includes(token), `basis must include ${token}`);
  }
  assert(credential === basis.includes("credential-finding"), "basis must flag credential findings");

  const { proposalDigest, ...body } = proposal;
  assert(sha256(jcs(body)) === proposalDigest, "proposal digest must commit to the proposal");
}
console.log(`ok: rule proposal (${expect.ok ? "proposed" : expect.code})`);
