// Offline verifier for an m-of-n S2 quorum decision.
// Independent re-derivation: action digest, ticket signatures, distinct approvers.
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

const request = JSON.parse(readFileSync("request.json", "utf8"));
const expect = JSON.parse(readFileSync("expect.json", "utf8"));
const SKEW_MS = 5_000;

const actionDigest = sha256(jcs({ tool: request.tool, input: request.input ?? {} }));
assert(request.actionDigest === actionDigest, "recorded action digest must bind tool + input");

const registry = new Map();
for (const registration of request.trustedApprovers) {
  assert(!registry.has(registration.approverId), "duplicate approver registration");
  registry.set(registration.approverId, createPublicKey(registration.publicKeyPem));
}
assert(registry.size >= request.config.n, `registry must hold >= n keys (${registry.size} < ${request.config.n})`);

const nowMs = Date.parse(request.now);
const windowOpenedMs = Date.parse(request.windowOpenedAt);
const ttlMs = request.config.ttlSeconds * 1000;
assert(nowMs < windowOpenedMs + ttlMs, "approval window must still be open at verification time");

const countedIds = new Set();
const countedFingerprints = new Set();
for (const ticket of request.tickets) {
  const publicKey = registry.get(ticket.approverId);
  assert(publicKey !== undefined, `ticket from unregistered approver: ${ticket.approverId}`);
  assert(ticket.ticketVersion === "lokahi.s2.v1", "ticket version");
  assert(ticket.tool === request.tool, "ticket tool must match the request");
  assert(ticket.actionHash === request.actionDigest, "ticket must bind the exact action digest");

  const issuedMs = Date.parse(ticket.issuedAt);
  const expiresMs = Date.parse(ticket.expiresAt);
  assert(Number.isFinite(issuedMs) && Number.isFinite(expiresMs), "ticket timestamps");
  assert(expiresMs > nowMs, "ticket must not be expired");
  assert(issuedMs <= nowMs + SKEW_MS, "ticket must not be future-dated beyond skew");
  assert(expiresMs - issuedMs <= ttlMs, "ticket lifetime must fit the configured window");
  assert(issuedMs >= windowOpenedMs - SKEW_MS, "ticket must not predate the approval window");

  const fingerprint = sha256(publicKey.export({ type: "spki", format: "der" }));
  assert(ticket.approverKeyFingerprint === fingerprint, "ticket fingerprint must match the registered key");

  assert(typeof ticket.signature === "string" && ticket.signature.startsWith("ed25519:"), "signature format");
  const unsigned = { ...ticket };
  delete unsigned.signature;
  const signature = Buffer.from(ticket.signature.slice("ed25519:".length), "base64");
  assert(
    verify(null, Buffer.from(jcs(unsigned), "utf8"), publicKey, signature),
    `ticket signature from ${ticket.approverId} must verify`,
  );

  if (!countedIds.has(ticket.approverId) && !countedFingerprints.has(fingerprint)) {
    countedIds.add(ticket.approverId);
    countedFingerprints.add(fingerprint);
  }
}

const approvers = [...countedIds].sort();
assert(approvers.length === expect.quorumMet, `distinct approvers ${approvers.length} != recorded ${expect.quorumMet}`);
assert(JSON.stringify(approvers) === JSON.stringify(expect.approvers), "approver list mismatch");
assert(expect.approved === (approvers.length >= request.config.m), "approved must follow from m-of-n");
const expectedReason = expect.approved
  ? "quorum_met"
  : `insufficient_quorum:${approvers.length}/${request.config.m}`;
assert(expect.reason === expectedReason, `reason ${expect.reason} != ${expectedReason}`);
console.log(`ok: quorum ${approvers.length}/${request.config.m} approved=${expect.approved}`);
