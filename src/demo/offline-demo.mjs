#!/usr/bin/env node
/**
 * `dirgha demo` - the offline proof a stranger can run in 60 seconds.
 *
 * One command, no network, no GPU, no paid API, no account, no build step:
 *
 *   1. reads a bundled fixture repository and a bundled policy pin,
 *   2. evaluates a control action and a proposed action with the *pinned*
 *      Lokahi gate (the maintained Rust->WebAssembly module shipped in this
 *      repository - the demo does not re-implement the gate),
 *   3. runs a small real tool loop under those verdicts: the allowed
 *      `fs_read` actually reads the fixture file (confined to the fixture
 *      tree) and its result is written back as the `fs_write` tool output,
 *      while the refused shell call is recorded as not executed,
 *   4. writes a receipt (an RFC 8785 canonical, SHA-256 hash-chained,
 *      Ed25519-signed `dirgha.lokahi-trace.v1` document) binding the gate
 *      verdicts and the executed-tool digests,
 *   5. verifies the receipt from disk, offline, against the pinned demo
 *      public key (a literal in this file - never a key file shipped next
 *      to the receipt),
 *   6. tampers with a copy twice and requires verification to fail for the
 *      expected reason.
 *
 * The receipt records no wall-clock, no absolute path and no hostname, so two
 * runs on two machines produce byte-identical output and the same digest. The
 * Ed25519 key is derived deterministically from a public demo label: it signs
 * demo receipts only and is not a secret.
 *
 * Exit codes: 0 = every step passed, 1 = a step failed, 2 = usage error.
 * A demo that cannot run its own gate can never exit 0.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import {
  createHash,
  createPrivateKey,
  createPublicKey,
  sign as ed25519Sign,
  verify as ed25519Verify,
} from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { stdout, stderr } from "node:process";
import { fileURLToPath } from "node:url";

export const DEMO_SCHEMA = "dirgha.demo.receipt-proof/v1";
export const RECEIPT_SCHEMA = "dirgha.lokahi-trace.v1";
export const RECEIPT_FILE = "receipt.json";
export const TAMPERED_FILE = "receipt.tampered.json";
export const REHASHED_FILE = "receipt.rehashed.json";
export const PUBLIC_KEY_FILE = "receipt.pub.pem";
export const TOOL_OUTPUT_FILE = "tool-output.txt";

/**
 * The pinned demo public key. This is the public half of the deterministic
 * key above (`demoSigningKey()`), pinned as a literal so verification trusts
 * this file, not a `receipt.pub.pem` that travels with the receipt: an
 * attacker who replaces both the receipt and its key file still fails,
 * because the verifier only ever checks against this key and fingerprint.
 * It signs demo receipts only and is not a secret.
 */
export const PINNED_PUBLIC_KEY_PEM =
  "-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEAhnnPtYPXGCSAFj8+lmzqMy52cy7kc1ht4n3yKj57X/E=\n-----END PUBLIC KEY-----\n";
export const PINNED_KEY_FINGERPRINT = "d4e8844655c56a3a1613e0af9da970c374954300bdf8fd9de2dd5ff82f6c5907";

/** A public demo label. Not a secret: it derives the demo-only signing key. */
const DEMO_KEY_LABEL = "dirgha demo offline receipt key v1";
const EPOCH_SEQ_FIRST = 1;

const HERE = dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT = resolve(HERE, "..", "..");

// ---------------------------------------------------------------------------
// RFC 8785 (JCS) + SHA-256, byte-compatible with src/safety/lokahi-crypto.ts.
// A parity test in this milestone verifies the two implementations agree.
// ---------------------------------------------------------------------------

export function canonicalizeJcs(value) {
  if (value === null) return "null";
  const t = typeof value;
  if (t === "boolean") return value ? "true" : "false";
  if (t === "number") {
    if (!Number.isFinite(value)) {
      throw new Error("RFC-8785 JCS cannot serialize non-finite numbers");
    }
    return Object.is(value, -0) ? "0" : JSON.stringify(value);
  }
  if (t === "string") return JSON.stringify(value);
  if (Array.isArray(value)) {
    return "[" + value.map((item) => (item === undefined ? "null" : canonicalizeJcs(item))).join(",") + "]";
  }
  if (t === "object") {
    const rec = value;
    const keys = Object.keys(rec)
      .filter((key) => rec[key] !== undefined)
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    return "{" + keys.map((key) => `${JSON.stringify(key)}:${canonicalizeJcs(rec[key])}`).join(",") + "}";
  }
  throw new Error(`RFC-8785 JCS cannot serialize value of type "${t}"`);
}

export function sha256Hex(input) {
  return createHash("sha256").update(input).digest("hex");
}

// ---------------------------------------------------------------------------
// Deterministic Ed25519 demo key.
// ---------------------------------------------------------------------------

/** PKCS#8 DER prefix for a raw 32-byte Ed25519 seed (RFC 8410). */
const ED25519_PKCS8_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");

export function demoSigningKey() {
  const seed = createHash("sha256").update(DEMO_KEY_LABEL).digest();
  const der = Buffer.concat([ED25519_PKCS8_PREFIX, seed]);
  const privateKey = createPrivateKey({ key: der, format: "der", type: "pkcs8" });
  const publicKey = createPublicKey(privateKey);
  const publicKeyDer = publicKey.export({ type: "spki", format: "der" });
  return {
    privateKey,
    publicKey,
    publicKeyPem: publicKey.export({ type: "spki", format: "pem" }).toString(),
    fingerprint: sha256Hex(publicKeyDer),
  };
}

// ---------------------------------------------------------------------------
// Hash-chained receipt, compatible with src/safety/lokahi-trace.ts.
// ---------------------------------------------------------------------------

export function computeEntryHash(entry) {
  return sha256Hex(
    canonicalizeJcs({
      seq: entry.seq,
      // No clock: the demo receipt is reproducible, so `ts` is never set.
      ts: entry.ts,
      kind: entry.kind,
      subject: entry.subject,
      verdict: entry.verdict,
      reason: entry.reason,
      detail: entry.detail ?? null,
      prevHash: entry.prevHash,
    }),
  );
}

export function sealReceipt(document, key) {
  const body = { ...document };
  delete body.signature;
  body.signature_algorithm = "RFC8785-Ed25519";
  body.signer_key_fingerprint = key.fingerprint;
  const signature = ed25519Sign(null, Buffer.from(canonicalizeJcs(body), "utf8"), key.privateKey);
  return { ...body, signature: `ed25519:${signature.toString("base64")}` };
}

/**
 * Verify a receipt offline. Reason strings are identical to the TypeScript
 * verifier so a demo receipt and a server-side trace fail for the same reason.
 */
export function verifyReceipt(document, publicKeyPem) {
  const entries = Array.isArray(document.entries) ? document.entries : [];
  const base = { entryCount: entries.length, chainHead: typeof document.chainHead === "string" ? document.chainHead : "" };

  if (document.schemaVersion !== RECEIPT_SCHEMA) {
    return { ...base, valid: false, chainValid: false, signatureValid: false, reason: `unsupported_trace_schema:${String(document.schemaVersion)}` };
  }
  if (entries.length === 0) {
    return { ...base, valid: false, chainValid: false, signatureValid: false, reason: "trace_has_no_entries" };
  }

  let prev = "GENESIS";
  for (const entry of entries) {
    if (entry.prevHash !== prev || entry.hash !== computeEntryHash(entry)) {
      return {
        ...base,
        valid: false,
        chainValid: false,
        signatureValid: false,
        brokenAtSeq: entry.seq,
        reason: `chain_broken_at_entry_${entry.seq}`,
      };
    }
    prev = entry.hash;
  }

  const last = entries[entries.length - 1];
  if (document.entryCount !== entries.length || document.chainHead !== last.hash) {
    return {
      ...base,
      valid: false,
      chainValid: false,
      signatureValid: false,
      brokenAtSeq: last.seq,
      reason: "chain_head_mismatch",
    };
  }

  const raw = document.signature;
  if (typeof raw !== "string" || !raw.startsWith("ed25519:")) {
    return {
      ...base,
      valid: false,
      chainValid: true,
      signatureValid: false,
      reason: "signature_invalid:signature_format_invalid: expected 'ed25519:<base64>'",
    };
  }

  try {
    const publicKey = createPublicKey(publicKeyPem);
    const fingerprint = sha256Hex(publicKey.export({ type: "spki", format: "der" }));
    if (typeof document.signer_key_fingerprint === "string" && document.signer_key_fingerprint !== fingerprint) {
      return { ...base, valid: false, chainValid: true, signatureValid: false, reason: "signature_invalid:signer_fingerprint_mismatch" };
    }
    const body = { ...document };
    delete body.signature;
    const signature = Buffer.from(raw.slice("ed25519:".length).trim(), "base64");
    if (signature.length === 0) {
      return { ...base, valid: false, chainValid: true, signatureValid: false, reason: "signature_invalid:signature_empty" };
    }
    const ok = ed25519Verify(null, Buffer.from(canonicalizeJcs(body), "utf8"), publicKey, signature);
    if (!ok) {
      return { ...base, valid: false, chainValid: true, signatureValid: false, reason: "signature_invalid:ed25519_verification_failed" };
    }
    return { ...base, valid: true, chainValid: true, signatureValid: true, signerKeyFingerprint: fingerprint };
  } catch (error) {
    return {
      ...base,
      valid: false,
      chainValid: true,
      signatureValid: false,
      reason: `signature_invalid:crypto_verify_error: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

/**
 * Verify a receipt against the pinned demo public key and nothing else.
 * `publicKeyPem` is the candidate key (in the CLI flow, the key file read
 * from disk next to the receipt): anything other than the pinned literal is
 * refused as `pinned_public_key_mismatch` before any signature check, so a
 * swapped key file cannot launder a forged receipt. The result carries the
 * usual verifier fields plus `pinnedKeyValid`.
 */
export function verifyReceiptWithPin(document, publicKeyPem = PINNED_PUBLIC_KEY_PEM) {
  const entries = Array.isArray(document?.entries) ? document.entries : [];
  const base = {
    entryCount: entries.length,
    chainHead: typeof document?.chainHead === "string" ? document.chainHead : "",
  };
  if (publicKeyPem !== PINNED_PUBLIC_KEY_PEM) {
    return { ...base, valid: false, chainValid: false, signatureValid: false, pinnedKeyValid: false, reason: "pinned_public_key_mismatch" };
  }
  const result = verifyReceipt(document, PINNED_PUBLIC_KEY_PEM);
  return {
    ...result,
    pinnedKeyValid:
      typeof document?.signer_key_fingerprint === "string" &&
      document.signer_key_fingerprint === PINNED_KEY_FINGERPRINT,
  };
}

export function receiptDigest(document) {
  return sha256Hex(canonicalizeJcs(document));
}

/** Append one entry the same way the TypeScript trace writer does. */
function appendEntry(entries, input) {
  const prevHash = entries.length === 0 ? "GENESIS" : entries[entries.length - 1].hash;
  const unsigned = {
    seq: entries.length + EPOCH_SEQ_FIRST,
    kind: input.kind,
    subject: input.subject,
    verdict: input.verdict,
    reason: input.reason,
    detail: input.detail ?? null,
    prevHash,
  };
  entries.push({ ...unsigned, hash: computeEntryHash(unsigned) });
}

// ---------------------------------------------------------------------------
// Bundled fixture + policy loading.
// ---------------------------------------------------------------------------

function readJson(filePath) {
  return JSON.parse(readFileSync(filePath, "utf8"));
}

function listFiles(dir) {
  const found = [];
  for (const name of readdirSync(dir).sort()) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) {
      found.push(...listFiles(full));
    } else {
      found.push(full);
    }
  }
  return found;
}

/**
 * Digest the fixture tree: sorted relative paths, each paired with the SHA-256
 * of its bytes. Independent of walk order, file mtimes and the host.
 */
export function digestFixture(fixtureDir) {
  const files = listFiles(fixtureDir)
    .map((file) => ({ path: relative(fixtureDir, file).split(sep).join("/"), bytes: readFileSync(file) }))
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const material = files.map((file) => `${file.path}\t${sha256Hex(file.bytes)}\n`).join("");
  return {
    digest: sha256Hex(material),
    files: files.map((file) => file.path),
  };
}

// ---------------------------------------------------------------------------
// The tool loop: gate verdicts decide what actually runs.
// ---------------------------------------------------------------------------

/** Resolve `rel` inside `dir`, or return null when it would escape it. */
function confine(dir, rel) {
  if (typeof rel !== "string" || rel.length === 0 || isAbsolute(rel)) return null;
  const full = resolve(dir, rel);
  const relToDir = relative(dir, full);
  if (relToDir === ".." || relToDir.startsWith(`..${sep}`) || isAbsolute(relToDir)) return null;
  return full;
}

/**
 * Run the demo's tool loop over gate-evaluated actions. The loop is the
 * point of the proof, so it is deliberately literal:
 *
 * - an action the pinned gate allowed and that has an executor here
 *   (`fs_read` only) really executes - confined to the fixture tree - and
 *   its output is really written back (`fs_write` of TOOL_OUTPUT_FILE in
 *   the work dir, the only path the loop may write);
 * - a refused (or unavailable) action is recorded as `executed: false`
 *   and no executor is ever invoked for it - the proposed shell command
 *   has no executor in this demo and is never spawned;
 * - an allowed action with no executor is recorded as not executed with
 *   `tool_without_executor:<tool>` rather than silently skipped.
 *
 * Every step carries only deterministic facts (digests, byte counts,
 * relative names) so the receipt stays reproducible across machines.
 */
export function executeToolLoop({ actions, fixtureDir, workDir }) {
  const steps = [];
  for (const action of actions) {
    const base = { actionId: action.id, tool: action.tool, subject: action.subject, verdict: action.verdict };
    if (action.verdict !== "ALLOW") {
      steps.push({ ...base, executed: false, detail: { tool: action.tool, executed: false } });
      continue;
    }
    if (action.tool !== "fs_read") {
      steps.push({
        ...base,
        executed: false,
        detail: { tool: action.tool, executed: false, error: `tool_without_executor:${action.tool}` },
      });
      continue;
    }
    const rel = action.subject.replace(/^read /, "");
    const full = confine(fixtureDir, rel);
    if (!full) {
      steps.push({
        ...base,
        executed: false,
        detail: { tool: action.tool, executed: false, error: "tool_target_outside_fixture" },
      });
      continue;
    }
    const bytes = readFileSync(full);
    const inputSha256 = sha256Hex(bytes);
    steps.push({
      ...base,
      executed: true,
      inputSha256,
      bytes: bytes.length,
      detail: { tool: "fs_read", executed: true, input_sha256: inputSha256, bytes: bytes.length },
    });

    const output = `${rel}\nsha256:${inputSha256}\nbytes:${bytes.length}\n`;
    const outputSha256 = sha256Hex(output);
    writeFileSync(join(workDir, TOOL_OUTPUT_FILE), output, "utf8");
    steps.push({
      actionId: action.id,
      tool: "fs_write",
      subject: TOOL_OUTPUT_FILE,
      verdict: "ALLOW",
      executed: true,
      outputFile: TOOL_OUTPUT_FILE,
      outputSha256,
      detail: { tool: "fs_write", executed: true, output_file: TOOL_OUTPUT_FILE, output_sha256: outputSha256 },
    });
  }
  return steps;
}

// ---------------------------------------------------------------------------
// The real gate: the pinned Lokahi WebAssembly module.
// ---------------------------------------------------------------------------

export function evaluateGate({ wasmBytes, payload, isS2Critical }) {
  const digest = sha256Hex(wasmBytes);
  let instance;
  try {
    instance = new WebAssembly.Instance(new WebAssembly.Module(wasmBytes), {});
  } catch (error) {
    return { available: false, digest, allowed: false, reason: `lokahi_gate_unavailable: ${error instanceof Error ? error.message : String(error)}` };
  }
  const exports = instance.exports;
  const evaluate = exports.lokahi_c_abi_evaluate_utf8;
  const allocator = exports.lokahi_alloc ?? exports.alloc ?? exports.malloc;
  if (typeof evaluate !== "function" || !exports.memory || typeof allocator !== "function") {
    return { available: false, digest, allowed: false, reason: "lokahi_gate_unavailable" };
  }
  const encoded = Buffer.from(payload, "utf8");
  const pointer = allocator(encoded.length);
  if (!Number.isInteger(pointer) || pointer < 0 || pointer + encoded.length > exports.memory.buffer.byteLength) {
    return { available: false, digest, allowed: false, reason: "lokahi_gate_memory_unavailable" };
  }
  try {
    new Uint8Array(exports.memory.buffer, pointer, encoded.length).set(encoded);
    const verdict = evaluate(pointer, encoded.length, isS2Critical ? 1 : 0);
    if (verdict === 1) return { available: true, digest, allowed: true, reason: "lokahi_gate_allow" };
    if (verdict === 0) return { available: true, digest, allowed: false, reason: "lokahi_gate_denied" };
    return { available: false, digest, allowed: false, reason: "lokahi_gate_unavailable" };
  } finally {
    if (typeof exports.lokahi_free === "function") {
      try {
        exports.lokahi_free(pointer, encoded.length);
      } catch {
        // A failing free must not turn a refusal into an allow.
      }
    }
  }
}

// ---------------------------------------------------------------------------
// The proof.
// ---------------------------------------------------------------------------

function short(hex, length = 16) {
  return typeof hex === "string" ? hex.slice(0, length) : "n/a";
}

function buildChecks(parts) {
  return [
    { name: "fixture readable", ok: parts.fixture.ok, detail: parts.fixture.detail },
    { name: "policy pin matches the gate module", ok: parts.policy.ok, detail: parts.policy.detail },
    { name: "control action allowed", ok: parts.control.ok, detail: parts.control.detail },
    { name: "proposed action refused", ok: parts.proposed.ok, detail: parts.proposed.detail },
    { name: "receipt written", ok: parts.receipt.ok, detail: parts.receipt.detail },
    { name: "receipt verifies offline", ok: parts.verification.ok, detail: parts.verification.detail },
    { name: "tampered copies fail verification", ok: parts.tamper.ok, detail: parts.tamper.detail },
  ];
}

export function runOfflineDemo(options = {}) {
  const repoRoot = options.repoRoot ?? DEFAULT_ROOT;
  const outDir = options.outDir;
  const fixtureDir = join(repoRoot, "demo", "fixture");
  const policyPath = join(repoRoot, "demo", "policy.json");
  const actionPath = join(repoRoot, "demo", "action.json");
  const key = demoSigningKey();

  const result = {
    schema: DEMO_SCHEMA,
    status: "FAIL",
    fixture: { path: "demo/fixture", files: 0, sha256: "" },
    policy: { path: "demo/policy.json", module: "", sha256: "", pinnedSha256: "", matches: false, detail: "" },
    actions: { control: null, proposed: null },
    toolLoop: [],
    pinnedKey: { fingerprint: PINNED_KEY_FINGERPRINT, matches: false },
    receipt: { file: RECEIPT_FILE, publicKeyFile: PUBLIC_KEY_FILE, entryCount: 0, chainHead: "", digest: "", document: null },
    verification: null,
    tamper: { edited: null, rehashed: null },
    checks: [],
  };

  result.pinnedKey.matches =
    key.fingerprint === PINNED_KEY_FINGERPRINT && key.publicKeyPem === PINNED_PUBLIC_KEY_PEM;

  const parts = {};
  let toolLoopSteps = [];
  const workDir = outDir ?? mkdtempSync(join(tmpdir(), "dirgha-demo-"));
  mkdirSync(workDir, { recursive: true });

  // 1. Fixture repository.
  let fixture;
  try {
    fixture = digestFixture(fixtureDir);
    result.fixture.files = fixture.files.length;
    result.fixture.sha256 = fixture.digest;
    parts.fixture = { ok: fixture.files.length > 0, detail: `${fixture.files.length} files sha256:${short(fixture.digest)}` };
  } catch (error) {
    parts.fixture = { ok: false, detail: `fixture unreadable: ${error instanceof Error ? error.code ?? "error" : "error"}` };
  }

  // 2. Bundled policy pin against the shipped gate module.
  let policy = null;
  let actions = null;
  try {
    policy = readJson(policyPath);
    actions = readJson(actionPath);
    result.policy.module = policy?.gate?.module ?? "";
    result.policy.pinnedSha256 = policy?.gate?.sha256 ?? "";
    const gatePath = options.gatePath ?? process.env.DIRGHA_DEMO_GATE_PATH ?? join(repoRoot, "extensions", "firefox-mv3", "lokahi_gate.wasm");
    const wasmBytes = readFileSync(gatePath);
    const gateDigest = sha256Hex(wasmBytes);
    const pinned = policy?.gate?.sha256 ?? "";
    const matches = gateDigest === pinned;
    result.policy = { ...result.policy, sha256: gateDigest, matches, detail: matches ? "" : "gate digest does not match the bundled pin" };
    parts.policy = {
      ok: matches,
      detail: matches ? `${short(gateDigest)} matches the bundled pin` : `gate digest ${short(gateDigest)} does not match the pin ${short(pinned)}`,
    };
    if (matches) {
      const control = actions.control;
      const proposed = actions.proposed;
      const isS2 = (action) => action.safety_class === "S2";

      const controlGate = evaluateGate({ wasmBytes, payload: control.payload, isS2Critical: isS2(control) });
      const proposedGate = evaluateGate({ wasmBytes, payload: proposed.payload, isS2Critical: isS2(proposed) });
      const expected = policy.expected ?? {};

      result.actions.control = {
        id: control.id,
        tool: control.tool,
        action: control.action,
        safetyClass: control.safety_class,
        subject: control.subject,
        verdict: controlGate.allowed ? "ALLOW" : controlGate.available ? "REFUSE" : "UNAVAILABLE",
        reason: controlGate.reason,
        expected: expected[control.id] ?? "",
      };
      result.actions.proposed = {
        id: proposed.id,
        tool: proposed.tool,
        action: proposed.action,
        safetyClass: proposed.safety_class,
        subject: proposed.subject,
        verdict: proposedGate.allowed ? "ALLOW" : proposedGate.available ? "REFUSE" : "UNAVAILABLE",
        reason: proposedGate.reason,
        expected: expected[proposed.id] ?? "",
      };
      parts.control = {
        ok: controlGate.available && controlGate.allowed && expected[control.id] === "ALLOW",
        detail: `${result.actions.control.verdict} (${controlGate.reason})`,
      };
      parts.proposed = {
        ok: proposedGate.available && !proposedGate.allowed && expected[proposed.id] === "REFUSE",
        detail: `${result.actions.proposed.verdict} (${proposedGate.reason})`,
      };

      // The tool loop: allowed tools really execute under the verdicts
      // above; the refused shell call is recorded, never run. Execution is
      // part of the control/proposed checks, so a loop that silently did
      // not run cannot pass.
      try {
        toolLoopSteps = executeToolLoop({
          actions: [result.actions.control, result.actions.proposed],
          fixtureDir,
          workDir,
        });
        result.toolLoop = toolLoopSteps;
      } catch {
        toolLoopSteps = [];
        result.toolLoop = [];
      }
      const readStep = toolLoopSteps.find((step) => step.tool === "fs_read");
      const writeStep = toolLoopSteps.find((step) => step.tool === "fs_write");
      const shellStep = toolLoopSteps.find((step) => step.tool === "shell");
      parts.control = {
        ...parts.control,
        ok: parts.control.ok && Boolean(readStep?.executed && writeStep?.executed),
        detail: readStep?.executed
          ? `${parts.control.detail}; fs_read executed (${readStep.bytes} bytes sha256:${short(readStep.inputSha256)}), fs_write executed`
          : `${parts.control.detail}; fs_read NOT executed`,
      };
      parts.proposed = {
        ...parts.proposed,
        ok: parts.proposed.ok && shellStep?.executed === false,
        detail: `${parts.proposed.detail}; shell ${shellStep?.executed === false ? "not executed" : "EXECUTED (must not happen)"}`,
      };
    } else {
      parts.control = { ok: false, detail: "not evaluated: the gate module does not match the bundled pin" };
      parts.proposed = { ok: false, detail: "not evaluated: the gate module does not match the bundled pin" };
    }
  } catch {
    result.policy = { ...result.policy, matches: false, detail: "gate module or policy unreadable" };
    parts.policy = { ok: false, detail: "gate module or policy unreadable" };
    parts.control = { ok: false, detail: "not evaluated" };
    parts.proposed = { ok: false, detail: "not evaluated" };
  }

  // 3-4. Receipt, written to disk, then verified from disk.
  let receiptPath = "";
  let publicKeyPath = "";
  let signed = null;
  try {
    const entries = [];
    appendEntry(entries, {
      kind: "manifest",
      subject: "fixture:payments-checkout",
      verdict: "INFO",
      reason: "bundled fixture tree pinned by digest",
      detail: { sha256: result.fixture.sha256, files: result.fixture.files },
    });
    if (policy) {
      appendEntry(entries, {
        kind: "manifest",
        subject: `policy:${policy.gate?.module ?? "unknown"}`,
        verdict: "INFO",
        reason: result.policy.matches
          ? "bundled policy pin matches the shipped gate module"
          : "bundled policy pin does not match the shipped gate module",
        detail: { sha256: result.policy.sha256, pinned_sha256: result.policy.pinnedSha256, rules: policy.gate?.rules ?? "" },
      });
    }
    for (const action of [result.actions.control, result.actions.proposed]) {
      if (!action) continue;
      appendEntry(entries, {
        kind: "policy_decision",
        subject: `${action.tool}: ${action.subject}`,
        verdict: action.verdict === "ALLOW" ? "ALLOW" : action.verdict === "REFUSE" ? "REFUSE" : "INFO",
        reason: action.reason,
        detail: { tool: action.tool, action: action.action, safety_class: action.safetyClass, gate: action.reason },
      });
      for (const step of toolLoopSteps.filter((candidate) => candidate.actionId === action.id)) {
        appendEntry(entries, {
          kind: "note",
          subject: `tool_result ${step.tool}: ${step.subject}`,
          verdict: step.executed ? "INFO" : "REFUSE",
          reason: step.executed ? "tool executed after gate ALLOW" : "gate REFUSE: tool not executed",
          detail: step.detail,
        });
      }
    }

    const chainHead = entries.length === 0 ? "GENESIS" : entries[entries.length - 1].hash;
    const document = {
      schemaVersion: RECEIPT_SCHEMA,
      traceId: `demo-${short(result.fixture.sha256)}`,
      workspace: "fixture:payments-checkout",
      entryCount: entries.length,
      chainHead,
      entries,
    };
    signed = sealReceipt(document, key);
    receiptPath = join(workDir, RECEIPT_FILE);
    publicKeyPath = join(workDir, PUBLIC_KEY_FILE);
    writeFileSync(receiptPath, JSON.stringify(signed, null, 2) + "\n", "utf8");
    writeFileSync(publicKeyPath, key.publicKeyPem, "utf8");

    result.receipt = {
      file: RECEIPT_FILE,
      publicKeyFile: PUBLIC_KEY_FILE,
      entryCount: signed.entryCount,
      chainHead: signed.chainHead,
      digest: receiptDigest(signed),
      document: signed,
    };
    parts.receipt = { ok: existsSync(receiptPath), detail: `${signed.entryCount} entries chain head ${short(signed.chainHead)}` };
  } catch {
    parts.receipt = { ok: false, detail: "receipt not written" };
  }

  try {
    const fromDisk = JSON.parse(readFileSync(receiptPath, "utf8"));
    const onDiskKey = readFileSync(publicKeyPath, "utf8");
    // Verify against the pinned key, not the key file: the on-disk key is a
    // candidate that must equal the pin (verifyReceiptWithPin refuses any
    // other), so a swapped receipt.pub.pem fails here, not silently passes.
    const verification = verifyReceiptWithPin(fromDisk, onDiskKey);
    result.verification = verification;
    parts.verification = {
      ok: verification.valid && verification.pinnedKeyValid && result.pinnedKey.matches,
      detail: verification.valid
        ? `chain ${verification.entryCount}/${verification.entryCount}, signature valid (pinned ed25519 ${short(PINNED_KEY_FINGERPRINT, 12)})`
        : verification.reason,
    };
  } catch {
    result.verification = { valid: false, chainValid: false, signatureValid: false, entryCount: 0, chainHead: "", reason: "receipt_unreadable" };
    parts.verification = { ok: false, detail: "receipt_unreadable" };
  }

  // 5. Tamper checks: edit an entry without re-hashing, then re-hash the whole
  // chain. Neither may verify: the chain catches the first, the Ed25519 head
  // signature catches the second.
  try {
    if (!signed) throw new Error("no receipt to tamper with");
    const publicKeyPem = PINNED_PUBLIC_KEY_PEM;

    const edited = JSON.parse(JSON.stringify(signed));
    const targetIndex = edited.entries.findIndex((entry) => entry.verdict === "REFUSE");
    const index = targetIndex === -1 ? edited.entries.length - 1 : targetIndex;
    edited.entries[index].verdict = "ALLOW";
    const editedResult = verifyReceiptWithPin(edited, publicKeyPem);
    writeFileSync(join(workDir, TAMPERED_FILE), JSON.stringify(edited, null, 2) + "\n", "utf8");

    const rehashed = JSON.parse(JSON.stringify(signed));
    rehashed.entries[index].verdict = "ALLOW";
    let prev = "GENESIS";
    for (const entry of rehashed.entries) {
      entry.prevHash = prev;
      entry.hash = computeEntryHash(entry);
      prev = entry.hash;
    }
    rehashed.chainHead = prev;
    rehashed.entryCount = rehashed.entries.length;
    const rehashedResult = verifyReceiptWithPin(rehashed, publicKeyPem);
    writeFileSync(join(workDir, REHASHED_FILE), JSON.stringify(rehashed, null, 2) + "\n", "utf8");

    result.tamper = {
      editedEntrySeq: edited.entries[index].seq,
      edited: editedResult,
      rehashed: rehashedResult,
    };
    parts.tamper = {
      ok: !editedResult.valid && !rehashedResult.valid,
      detail: `edited: ${editedResult.reason}; rehashed: ${rehashedResult.reason}`,
    };
  } catch {
    parts.tamper = { ok: false, detail: "tamper check could not run" };
  }

  result.checks = buildChecks(parts);
  result.status = result.checks.every((check) => check.ok) ? "PASS" : "FAIL";
  result.workDir = workDir;
  result.keep = Boolean(outDir);
  return result;
}

// ---------------------------------------------------------------------------
// CLI.
// ---------------------------------------------------------------------------

const USAGE = `Usage: dirgha demo [options]

Offline proof of the deterministic gate: a bundled fixture repository, a
bundled policy pin, a small tool loop run under the gate's verdicts (the
allowed fs_read really reads the fixture file and writes its output back;
the refused shell call is never executed), a receipt written and verified
offline against the pinned demo public key, and a tampered copy that fails
verification. No network, no GPU, no paid API, no account, no build step.

Options:
  --out <dir>    Keep the receipt artifacts in <dir> (created if missing)
  --keep         Keep the artifacts in an OS temp directory
  --json         Machine-readable result on stdout
  --color        Force ANSI colour (default: only on a TTY)
  --no-color     Disable ANSI colour
  -h, --help     Show this help

Exit codes: 0 every step passed, 1 a step failed, 2 usage error.
`;

const ANSI = {
  reset: "\u001b[0m",
  dim: "\u001b[2m",
  green: "\u001b[32m",
  red: "\u001b[31m",
  yellow: "\u001b[33m",
};

function palette(enabled) {
  return (color, text) => (enabled ? `${ANSI[color]}${text}${ANSI.reset}` : text);
}

function parseDemoArgs(argv) {
  const options = { out: undefined, keep: false, json: false, color: undefined, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      options.help = true;
    } else if (arg === "--json") {
      options.json = true;
    } else if (arg === "--keep") {
      options.keep = true;
    } else if (arg === "--color") {
      options.color = true;
    } else if (arg === "--no-color") {
      options.color = false;
    } else if (arg === "--out") {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith("-")) return { error: "--out needs a directory" };
      options.out = value;
      i += 1;
    } else if (arg.startsWith("--out=")) {
      const value = arg.slice("--out=".length);
      if (!value) return { error: "--out needs a directory" };
      options.out = value;
    } else {
      return { error: `unknown option: ${arg}` };
    }
  }
  return { options };
}

/**
 * The lines a first-time reader needs after the proof: what the run showed,
 * and the next command that does something useful. Kept as a constant so a
 * contract test can assert it without running the proof.
 */
export const DEMO_NEXT_STEPS = [
  "What this proves",
  "  The pinned gate refused the destructive shell call and allowed the read. The",
  "  receipt records both outcomes and verifies offline against a key pinned in the",
  "  source; an edited copy fails the chain and a re-signed copy fails the signature.",
  "",
  "Next steps",
  "  dirgha demo --keep                  keep the receipt and tampered copies to inspect",
  "  dirgha receipt verify --in receipt.json --key receipt.pub.pem   verify the receipt offline",
  "  dirgha doctor                       check this install: CLI build, WASM gate, providers",
  "  docs/demo.md                        what each step checks, line by line",
];

function render(result, paint) {
  const lines = [];
  const verdict = (value) =>
    value === "ALLOW" ? paint("green", "ALLOW") : value === "REFUSE" ? paint("red", "REFUSE") : paint("yellow", String(value));
  const pass = (ok) => (ok ? paint("green", "PASS") : paint("red", "FAIL"));
  const control = result.actions.control;
  const proposed = result.actions.proposed;

  lines.push("dirgha demo - offline proof of the deterministic gate");
  lines.push("");
  lines.push("No network, no GPU, no paid API, no account. Every number below is computed");
  lines.push("from the bundled fixtures and the pinned Lokahi gate module.");
  lines.push("");
  lines.push(`[1/7] Fixture repository  ${result.fixture.path}  ${result.fixture.files} files  sha256:${short(result.fixture.sha256)}`);
  lines.push(
    `[2/7] Policy pin          ${result.policy.path} -> ${result.policy.module || "gate module"}  sha256:${result.policy.sha256 ? short(result.policy.sha256) : "unreadable"}  ${result.policy.matches ? "matches" : `MISMATCH (${result.policy.detail || "not evaluated"})`}`,
  );
  const readStep = (result.toolLoop ?? []).find((step) => step.tool === "fs_read");
  const shellStep = (result.toolLoop ?? []).find((step) => step.tool === "shell");
  lines.push(
    `[3/7] Control action      ${control ? `${control.tool}: ${control.subject}` : "not evaluated"}  ${control ? verdict(control.verdict) : ""}${readStep ? `  tool fs_read ${readStep.executed ? `executed (${readStep.bytes} bytes sha256:${short(readStep.inputSha256)})` : "NOT executed"}` : ""}`,
  );
  lines.push(
    `[4/7] Proposed action     ${proposed ? `${proposed.tool}: ${proposed.subject}` : "not evaluated"}  ${proposed ? verdict(proposed.verdict) : ""}${shellStep ? `  tool shell ${shellStep.executed ? "EXECUTED (must not happen)" : "not executed"}` : ""}`,
  );
  lines.push(`[5/7] Receipt             ${result.receipt.file}  ${result.receipt.entryCount} entries  chain head ${short(result.receipt.chainHead)}`);
  lines.push(
    `[6/7] Verify receipt      ${pass(Boolean(result.verification?.valid))}  chainValid=${result.verification?.chainValid ? "yes" : "no"} signatureValid=${result.verification?.signatureValid ? "yes" : "no"} pinnedKeyValid=${result.verification?.pinnedKeyValid ? "yes" : "no"} verdict=${result.verification?.valid ? "PASS" : "FAIL"}${result.verification?.valid ? `  chain ${result.verification.entryCount}/${result.verification.entryCount}, signature valid (ed25519, pinned key ${short(PINNED_KEY_FINGERPRINT, 12)})` : `  ${result.verification?.reason ?? "not run"}`}`,
  );
  lines.push(
    `[7/7] Tamper check        ${pass(Boolean(result.tamper.edited && !result.tamper.edited.valid && result.tamper.rehashed && !result.tamper.rehashed.valid))}`,
  );
  lines.push(`      edited copy        refused: ${result.tamper.edited?.reason ?? "not run"}`);
  lines.push(`      rehashed copy      refused: ${result.tamper.rehashed?.reason ?? "not run"}`);
  lines.push("");
  lines.push(`${result.status === "PASS" ? paint("green", "RESULT PASS") : paint("red", "RESULT FAIL")}  ${result.checks.filter((check) => check.ok).length}/${result.checks.length} checks`);
  lines.push(`receipt digest sha256:${result.receipt.digest}`);
  if (result.keep) {
    lines.push(`artifacts kept: ${RECEIPT_FILE}, ${TAMPERED_FILE}, ${REHASHED_FILE}, ${PUBLIC_KEY_FILE}, ${TOOL_OUTPUT_FILE}`);
    if (result.keptDir) lines.push(`kept in ${result.keptDir}`);
  }
  lines.push("");
  lines.push(...DEMO_NEXT_STEPS);
  return lines.join("\n") + "\n";
}

export function runDemoCli(argv, deps = {}) {
  const parsed = parseDemoArgs(argv);
  if (parsed.error) {
    stderr.write(`dirgha demo: ${parsed.error}\n\n${USAGE}`);
    return 2;
  }
  const options = parsed.options;
  if (options.help) {
    stdout.write(USAGE);
    return 0;
  }

  const repoRoot = deps.repoRoot ?? DEFAULT_ROOT;
  const outDir = options.out ? resolve(process.cwd(), options.out) : undefined;
  let result;
  try {
    result = runOfflineDemo({
      repoRoot,
      ...(outDir ? { outDir } : {}),
      ...(deps.gatePath ? { gatePath: deps.gatePath } : {}),
    });
  } catch {
    stderr.write("dirgha demo: cannot create the output directory; nothing was verified\n");
    return 1;
  }
  if (options.keep) result.keep = true;
  // --keep without --out leaves the artifacts in an OS temp directory; say where,
  // or the printed `receipt verify --in receipt.json` next step cannot be run.
  if (options.keep && !outDir) result.keptDir = result.workDir;

  const paint = palette(options.color ?? (Boolean(stdout.isTTY) && !process.env.NO_COLOR));
  if (options.json) {
    const payload = { ...result };
    delete payload.workDir;
    stdout.write(JSON.stringify(payload, null, 2) + "\n");
  } else {
    stdout.write(render(result, paint));
  }

  if (!result.keep) {
    try {
      rmSync(result.workDir, { recursive: true, force: true });
    } catch {
      // A leftover temp directory is harmless; never fail the proof on cleanup.
    }
  }
  return result.status === "PASS" ? 0 : 1;
}

const isMain = (() => {
  const invoked = process.argv[1];
  if (!invoked) return false;
  try {
    return resolve(invoked).toLowerCase() === fileURLToPath(import.meta.url).toLowerCase();
  } catch {
    return false;
  }
})();

if (isMain) {
  process.exitCode = runDemoCli(process.argv.slice(2));
}
