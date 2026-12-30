#!/usr/bin/env node
/**
 * Verify every `dirgha.receipt/v1` recorded during the test run.
 *
 * With `DIRGHA_RECEIPT_RECORD_DIR` set, `signReceipt` appends each emitted
 * canonical receipt to a per-process JSONL log: one `dirgha.receipt-record/v1`
 * line carrying a `dirgha.receipt-chain-entry/v1` entry and the signer's raw
 * Ed25519 public key. CI runs the tests and this script in the same job, so
 * every receipt the tests produced is checked for:
 *   1. schema    - the published JSON Schema
 *                  (`src/receipts/schema/dirgha.receipt.v1.schema.json`);
 *   2. digest    - `payload_sha256` equals SHA-256 over JCS(payload);
 *   3. signature - Ed25519 over JCS(receipt without `signature`) under the
 *                  public key recorded with the receipt;
 *   4. chain     - `seq`, `prev_hash` and `entry_hash` link each receipt to
 *                  the one before it.
 *
 * Kind/payload binding is deliberately not part of this gate: several suites
 * emit mislabelled receipts on purpose to prove the verifier rejects them.
 * Requires the built module (`npm run build` -> `dist/receipts/index.js`).
 *
 * Usage: node scripts/verify-test-receipts.mjs --dir <dir> [--schema <file>] [--json]
 * Exit codes: 0 verified; 1 verification failure (including zero receipts);
 * 2 usage error or missing build/schema. Apache-2.0.
 */

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "..");
const DEFAULT_SCHEMA = join(REPO_ROOT, "src", "receipts", "schema", "dirgha.receipt.v1.schema.json");
const DIST_INDEX = join(REPO_ROOT, "dist", "receipts", "index.js");

const ANNOTATION_KEYWORDS = new Set(["$schema", "$id", "title", "description"]);
const SUPPORTED_KEYWORDS = new Set([
  "type",
  "const",
  "required",
  "properties",
  "additionalProperties",
  "minLength",
  "maxLength",
  "pattern",
]);

const RECORD_FIELDS = ["schema", "entry", "public_key"];
const ENTRY_FIELDS = ["schema", "seq", "prev_hash", "receipt", "entry_hash"];

function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sameKeys(value, expected) {
  const keys = Object.keys(value);
  return keys.length === expected.length && expected.every((key) => key in value);
}

function typeMatches(value, type) {
  if (type === "object") return isRecord(value);
  if (type === "array") return Array.isArray(value);
  if (type === "string") return typeof value === "string";
  if (type === "number") return typeof value === "number";
  if (type === "boolean") return typeof value === "boolean";
  if (type === "null") return value === null;
  return false;
}

/**
 * Minimal validator for the keywords used by the committed receipt JSON
 * Schema. An unsupported keyword is reported as an error so schema drift
 * fails closed instead of silently skipping a constraint.
 */
export function validateAgainstSchema(value, schema, path = "receipt", errors = []) {
  if (!isRecord(schema)) {
    errors.push(`${path}: schema node must be an object`);
    return errors;
  }
  for (const keyword of Object.keys(schema)) {
    if (!SUPPORTED_KEYWORDS.has(keyword) && !ANNOTATION_KEYWORDS.has(keyword)) {
      errors.push(`${path}: unsupported schema keyword "${keyword}"`);
    }
  }
  if ("const" in schema && value !== schema.const) {
    errors.push(`${path}: must equal ${JSON.stringify(schema.const)}`);
  }
  if (schema.type !== undefined) {
    if (!typeMatches(value, schema.type)) {
      errors.push(`${path}: expected type ${schema.type}`);
      return errors;
    }
  }
  if (typeof value === "string") {
    if (schema.minLength !== undefined && value.length < schema.minLength) {
      errors.push(`${path}: shorter than ${schema.minLength} characters`);
    }
    if (schema.maxLength !== undefined && value.length > schema.maxLength) {
      errors.push(`${path}: longer than ${schema.maxLength} characters`);
    }
    if (schema.pattern !== undefined && !new RegExp(schema.pattern).test(value)) {
      errors.push(`${path}: does not match ${schema.pattern}`);
    }
  }
  if (isRecord(value)) {
    const properties = isRecord(schema.properties) ? schema.properties : {};
    if (
      schema.additionalProperties !== undefined &&
      typeof schema.additionalProperties !== "boolean"
    ) {
      errors.push(`${path}: additionalProperties must be a boolean`);
    }
    for (const name of schema.required ?? []) {
      if (!(name in value)) errors.push(`${path}: missing required field "${name}"`);
    }
    for (const [name, child] of Object.entries(value)) {
      if (name in properties) {
        validateAgainstSchema(child, properties[name], `${path}.${name}`, errors);
      } else if (schema.additionalProperties === false) {
        errors.push(`${path}: unexpected field "${name}"`);
      }
    }
  }
  return errors;
}

function verifyReceipt(receipt, publicKeyRaw, schema, R, errors) {
  const before = errors.length;
  validateAgainstSchema(receipt, schema, "receipt", errors);
  for (const message of R.verifyCanonicalShape(receipt).errors) {
    errors.push(`receipt: ${message}`);
  }
  if (!isRecord(receipt)) {
    errors.push("receipt: must be an object");
    return false;
  }
  const signature = R.decodeBase64Strict(receipt.signature);
  if (signature === null || signature.length !== 64) {
    errors.push("receipt: signature is not a 64-byte base64 Ed25519 signature");
    return false;
  }
  let valid = false;
  try {
    const body = { ...receipt };
    delete body.signature;
    const message = Buffer.from(R.canonicalizeJcs(body), "utf8");
    valid = R.verifyEd25519(message, signature, publicKeyRaw);
  } catch (error) {
    errors.push(`receipt: signature check failed (${error instanceof Error ? error.message : String(error)})`);
  }
  if (!valid) errors.push("receipt: Ed25519 signature does not verify under the recorded public key");
  return errors.length === before;
}

/**
 * Verify one recorded JSONL log: every line must be a well-formed
 * `dirgha.receipt-record/v1` record whose chain entry links to the previous
 * line and whose receipt passes schema, payload digest and Ed25519 checks.
 */
export function verifyRecordText(text, { schema, R, label = "records" }) {
  const errors = [];
  let receipts = 0;
  let verified = 0;
  let prevHash = null;
  const lines = text.split("\n");
  for (let index = 0; index < lines.length; index += 1) {
    const raw = lines[index];
    if (raw.trim() === "") continue;
    const where = `${label}:${index + 1}`;
    let record;
    try {
      record = JSON.parse(raw);
    } catch (error) {
      errors.push(`${where}: invalid JSON (${error instanceof Error ? error.message : String(error)})`);
      prevHash = null;
      continue;
    }
    const recordErrors = [];
    if (!isRecord(record) || !sameKeys(record, RECORD_FIELDS)) {
      recordErrors.push("record must contain exactly schema, entry and public_key");
    }
    if (isRecord(record) && record.schema !== R.RECEIPT_RECORD_SCHEMA) {
      recordErrors.push(`unsupported record schema ${JSON.stringify(record.schema)}`);
    }
    let publicKeyRaw = null;
    if (isRecord(record)) {
      const decoded = R.decodeBase64Strict(record.public_key);
      if (decoded === null || decoded.length !== 32) {
        recordErrors.push("public_key must be 32 raw Ed25519 bytes in standard base64");
      } else {
        publicKeyRaw = decoded;
      }
    }
    const entry = isRecord(record) ? record.entry : null;
    if (!isRecord(entry) || !sameKeys(entry, ENTRY_FIELDS)) {
      recordErrors.push("entry must contain exactly schema, seq, prev_hash, receipt and entry_hash");
    } else {
      if (entry.schema !== R.CHAIN_ENTRY_SCHEMA) {
        recordErrors.push(`unsupported chain entry schema ${JSON.stringify(entry.schema)}`);
      }
      if (entry.seq !== receipts) {
        recordErrors.push(`sequence mismatch (expected ${receipts}, got ${JSON.stringify(entry.seq)})`);
      }
      if (entry.prev_hash !== prevHash) {
        recordErrors.push(`prev_hash mismatch (expected ${JSON.stringify(prevHash)}, got ${JSON.stringify(entry.prev_hash)})`);
      }
      if (publicKeyRaw !== null) {
        verifyReceipt(entry.receipt, publicKeyRaw, schema, R, recordErrors);
      }
      let expectedHash = null;
      try {
        expectedHash = R.chainEntryHash(
          typeof entry.seq === "number" ? entry.seq : receipts,
          entry.prev_hash ?? null,
          entry.receipt,
        );
      } catch (error) {
        recordErrors.push(`entry_hash cannot be recomputed (${error instanceof Error ? error.message : String(error)})`);
      }
      if (expectedHash !== null && entry.entry_hash !== expectedHash) {
        recordErrors.push("entry_hash mismatch");
      }
    }
    receipts += 1;
    if (recordErrors.length === 0) {
      verified += 1;
    } else {
      for (const message of recordErrors) errors.push(`${where}: ${message}`);
    }
    prevHash =
      isRecord(entry) && typeof entry.entry_hash === "string" && R.HEX64_RE.test(entry.entry_hash)
        ? entry.entry_hash
        : null;
  }
  return { receipts, verified, errors };
}

/** Verify every `*.jsonl` receipt log in one record directory. */
export function verifyRecordDirectory(dir, { schema, R }) {
  if (!existsSync(dir)) {
    return { ok: false, files: 0, receipts: 0, verified: 0, errors: [`record directory not found: ${dir}`] };
  }
  const files = readdirSync(dir).filter((name) => name.endsWith(".jsonl")).sort();
  if (files.length === 0) {
    return { ok: false, files: 0, receipts: 0, verified: 0, errors: [`no recorded receipt logs (*.jsonl) in ${dir}`] };
  }
  const errors = [];
  let receipts = 0;
  let verified = 0;
  for (const file of files) {
    const result = verifyRecordText(readFileSync(join(dir, file), "utf8"), { schema, R, label: file });
    receipts += result.receipts;
    verified += result.verified;
    errors.push(...result.errors);
  }
  if (receipts === 0) errors.push(`no receipts recorded in ${dir}`);
  const ok = errors.length === 0 && receipts > 0 && verified === receipts;
  return { ok, files: files.length, receipts, verified, errors };
}

function parseArgs(argv) {
  const args = { dir: null, schema: DEFAULT_SCHEMA, json: false, help: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--dir") args.dir = argv[++index];
    else if (arg === "--schema") args.schema = argv[++index];
    else if (arg === "--json") args.json = true;
    else if (arg === "--help" || arg === "-h") args.help = true;
    else throw new Error(`unknown argument ${JSON.stringify(arg)}`);
  }
  return args;
}

const USAGE =
  "Usage: node scripts/verify-test-receipts.mjs --dir <record-dir> [--schema <file>] [--json]";

async function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`${error.message}\n${USAGE}`);
    return 2;
  }
  if (args.help) {
    console.log(USAGE);
    return 0;
  }
  const dir = args.dir ?? process.env.DIRGHA_RECEIPT_RECORD_DIR;
  if (!dir) {
    console.error(`missing --dir (or DIRGHA_RECEIPT_RECORD_DIR)\n${USAGE}`);
    return 2;
  }
  if (!existsSync(DIST_INDEX)) {
    console.error(`missing ${DIST_INDEX}; run "npm run build" first`);
    return 2;
  }
  const schemaPath = resolve(args.schema);
  if (!existsSync(schemaPath)) {
    console.error(`missing receipt schema ${schemaPath}`);
    return 2;
  }
  const R = await import(pathToFileURL(DIST_INDEX).href);
  const schema = JSON.parse(readFileSync(schemaPath, "utf8"));
  const result = verifyRecordDirectory(resolve(dir), { schema, R });
  if (args.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(
      `recorded receipts: ${result.verified}/${result.receipts} verified across ${result.files} chain log(s)`,
    );
    for (const error of result.errors.slice(0, 50)) console.error(`  ${error}`);
    if (result.errors.length > 50) console.error(`  ... and ${result.errors.length - 50} more`);
  }
  return result.ok ? 0 : 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main();
}
