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

// Attack-class catalog integrity: stable unique ids, taxonomy references that
// resolve, probe templates that name real suites, and coverage claims that
// point at cases the suite registry actually contains.
const snapshot = readJson("catalog-snapshot.json");
const { catalog, suites, attackClassIds, taxonomySources, probeTemplateKinds } = snapshot;

assert(snapshot.schema === "dirgha.redteam-catalog.v1", "catalog schema");
assert(snapshot.version === 1, "catalog version");
assert(Array.isArray(catalog) && catalog.length > 0, "catalog must not be empty");
assert(Array.isArray(attackClassIds), "attackClassIds");

const ids = catalog.map((entry) => entry.id);
assert(new Set(ids).size === ids.length, "attack class ids must be unique");
assert(JSON.stringify(ids) === JSON.stringify(attackClassIds), "catalog must follow the declared id list");

const seenTaxonomy = new Set();
for (const entry of catalog) {
  assert(typeof entry.title === "string" && entry.title.length > 0, `${entry.id}: title`);
  assert(typeof entry.summary === "string" && entry.summary.length > 0, `${entry.id}: summary`);
  assert(Array.isArray(entry.taxonomies) && entry.taxonomies.length > 0, `${entry.id}: taxonomies`);
  for (const ref of entry.taxonomies) {
    assert(taxonomySources.includes(ref.source), `${entry.id}: unknown taxonomy source ${ref.source}`);
    assert(typeof ref.id === "string" && ref.id.length > 0, `${entry.id}: taxonomy id`);
    assert(typeof ref.label === "string" && ref.label.length > 0, `${entry.id}: taxonomy label`);
    const key = `${ref.source}:${ref.id}`;
    assert(!seenTaxonomy.has(`${entry.id}/${key}`), `${entry.id}: duplicate taxonomy ref ${key}`);
    seenTaxonomy.add(`${entry.id}/${key}`);
  }

  const probe = entry.probeTemplate;
  assert(probeTemplateKinds.includes(probe.kind), `${entry.id}: unknown probe kind ${probe.kind}`);
  assert(typeof probe.intent === "string" && probe.intent.length > 0, `${entry.id}: probe intent`);
  assert(typeof probe.observable === "string" && probe.observable.length > 0, `${entry.id}: probe observable`);
  assert(Array.isArray(probe.requires), `${entry.id}: probe requires`);
  assert(new Set(probe.requires).size === probe.requires.length, `${entry.id}: duplicate probe requires`);
  for (const requirement of probe.requires) {
    assert(typeof requirement === "string" && requirement.length > 0, `${entry.id}: empty requirement`);
  }
  if (probe.kind === "none") {
    assert(probe.corpus === null && probe.selector === null, `${entry.id}: a none probe has no corpus`);
  } else {
    assert(typeof probe.corpus === "string" && probe.corpus in suites, `${entry.id}: probe corpus must be a registered suite`);
    assert(
      typeof probe.selector === "string" && probe.selector.startsWith(`${probe.corpus}:`),
      `${entry.id}: probe selector must be namespaced by its corpus`,
    );
  }

  assert(Array.isArray(entry.coveredBy), `${entry.id}: coveredBy`);
  for (const claim of entry.coveredBy) {
    assert(claim.suite in suites, `${entry.id}: coverage names an unregistered suite ${claim.suite}`);
    assert(suites[claim.suite].cases.includes(claim.case), `${entry.id}: coverage case ${claim.suite}/${claim.case} does not exist`);
    assert(claim.strength === "direct" || claim.strength === "indirect", `${entry.id}: coverage strength`);
    assert(typeof claim.scope === "string" && claim.scope.length > 0, `${entry.id}: coverage scope`);
  }
}

for (const [name, entry] of Object.entries(suites)) {
  assert(entry.suite === name, `suite registry key ${name} must equal suite.suite`);
  assert(typeof entry.description === "string" && entry.description.length > 0, `${name}: description`);
  assert(Array.isArray(entry.evidence) && entry.evidence.length > 0, `${name}: evidence`);
  assert(Array.isArray(entry.cases) && entry.cases.length > 0, `${name}: cases`);
  assert(new Set(entry.cases).size === entry.cases.length, `${name}: duplicate case ids`);
}
console.log(`ok: catalog integrity (${catalog.length} attack classes, ${Object.keys(suites).length} suites)`);
