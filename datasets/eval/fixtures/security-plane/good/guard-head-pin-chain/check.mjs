// Offline verifier for a Guard decision-log chain and its signed head pin.
// Independent re-derivation: record hashes, chain links, Ed25519 pin signature.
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

const parseLog = (text) =>
  text
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line));

const records = parseLog(readFileSync("log.jsonl", "utf8"));
const truncated = parseLog(readFileSync("truncated.jsonl", "utf8"));
const pin = JSON.parse(readFileSync("pin.json", "utf8"));
const trustedKey = createPublicKey(readFileSync("trusted-key.pem", "utf8"));

assert(records.length === 2, "expected a two-record chain");
for (let index = 0; index < records.length; index += 1) {
  const record = records[index];
  assert(record.schema === "dirgha.guard.decision-log.v1", "record schema");
  assert(record.v === 1, "record version");
  assert(record.seq === index, `record ${index} seq`);
  assert(
    record.prevHash === (index === 0 ? "GENESIS" : records[index - 1].hash),
    `record ${index} prevHash must link to the previous record`,
  );
  const { hash, ...body } = record;
  assert(sha256(jcs(body)) === hash, `record ${index} hash must commit to its body`);
}

const pinFields = ["schema", "v", "count", "head", "key_id", "algorithm", "issued_at", "signature"];
assert(
  Object.keys(pin).length === pinFields.length && pinFields.every((field) => field in pin),
  "pin must contain exactly the head fields",
);
assert(pin.schema === "dirgha.guard.decision-log.head.v1", "pin schema");
assert(pin.v === 1, "pin version");
assert(pin.algorithm === "Ed25519", "pin algorithm");
const spki = trustedKey.export({ type: "spki", format: "der" });
// deriveKeyId hashes the raw 32-byte Ed25519 key (the tail of the SPKI DER).
const rawPublicKey = spki.subarray(spki.length - 32);
assert(pin.key_id === `ed25519-${sha256(rawPublicKey).slice(0, 16)}`, "pin key_id must name the trusted key");

const { signature, ...pinBody } = pin;
assert(
  verify(null, Buffer.from(jcs(pinBody), "utf8"), trustedKey, Buffer.from(signature, "base64")),
  "pin signature must verify under the trusted key",
);

assert(pin.count === records.length, "pin count must cover the whole chain");
assert(pin.head === records[records.length - 1].hash, "pin head must be the last record hash");

// Tail truncation is the attack the pin exists to catch: a truncated prefix is
// a valid chain but must not match the pinned count/head.
assert(truncated.length < pin.count, "truncated log must be shorter than the pin count");
assert(truncated[truncated.length - 1].hash !== pin.head, "truncated log must not match the pin head");
console.log("ok: guard head pin");
