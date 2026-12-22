/**
 * Append-only local anchor registry for Guard decision-log head pins —
 * `dirgha.guard.decision-log.head-anchor.v1`.
 *
 * A signed head pin makes truncation of the decision log detectable only while
 * the pin itself is kept somewhere the log writer cannot rewrite. This module
 * adds the next rung: every time the head is anchored, one entry is appended to
 * a local, hash-chained registry that records the pin digest, the pinned
 * `{ count, head }`, the signer and the previous entry's digest. Anchoring an
 * equal or older count is refused as a rollback; anchoring the same head twice
 * is an idempotent no-op (`appended: false`).
 *
 *   appendGuardHeadAnchor   — verify the chain first, refuse rollbacks, append
 *                             atomically (0600, tmp + rename).
 *   verifyGuardHeadAnchor   — verify the pin signature, the anchor chain and
 *                             that the current log extends the latest anchor.
 *
 * Honest limit: this is a local anchor, not an external timestamp or
 * transparency log. An attacker who rewrites the log and its pin *and* deletes
 * or truncates the anchor file is undetectable, because the only copy of the
 * older state was on the same machine. Deleting whole trailing anchor lines is
 * the anchor-file equivalent of tail truncation; removing or reordering an
 * entry from the middle breaks the digest chain and fails closed.
 *
 * Nothing here prints key material. Licensed under the Apache License, 2.0.
 */

import { randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  canonicalizeJcs,
  decodeBase64Strict,
  encodeBase64,
  isRecord,
  sha256Hex,
  signEd25519,
  toPrivateKeyObject,
  toPublicKeyObject,
} from "../../receipts/canonical.js";
import {
  verifyEd25519WithTrust,
  type SignatureTrustOptions,
} from "../../receipts/receipt.js";
import type { TrustLevel } from "../../receipts/schema.js";
import {
  GENESIS_HASH,
  parseDecisionLogText,
  verifyDecisionLogRecords,
  type GuardDecisionLogHead,
  type GuardLogVerifyResult,
} from "./decision-log.js";
import type { GuardReceiptSigner } from "./decision-receipt.js";
import {
  verifyGuardDecisionLogHeadPin,
  type GuardHeadPinVerification,
} from "./head-pin.js";

export const GUARD_HEAD_ANCHOR_SCHEMA =
  "dirgha.guard.decision-log.head-anchor.v1" as const;
export const GUARD_HEAD_ANCHOR_VERSION = 1 as const;
/** Previous-entry sentinel for the first anchor entry. */
export const GUARD_HEAD_ANCHOR_GENESIS = "GENESIS" as const;

/** One anchor entry: commits to a pin and to the previous anchor digest. */
export interface GuardHeadAnchorEntry {
  schema: typeof GUARD_HEAD_ANCHOR_SCHEMA;
  v: typeof GUARD_HEAD_ANCHOR_VERSION;
  /** 0-based position in the registry; must equal the line index. */
  seq: number;
  /** SHA-256 over the RFC 8785 canonical pin object (including signature). */
  pin_digest: string;
  count: number;
  head: string;
  /** Digest of the previous entry, or `GENESIS` for the first. */
  prev: string;
  key_id: string;
  algorithm: "Ed25519";
  issued_at: string;
  /** Base64 Ed25519 over JCS(entry without signature and digest). */
  signature: string;
  /** SHA-256 over JCS(entry without digest); the next entry's `prev`. */
  digest: string;
}

export interface GuardHeadAnchorVerification {
  ok: boolean;
  reason: string;
  trust: TrustLevel;
  /** Number of entries parsed and verified. */
  entries: number;
  /** Latest verified entry, when the chain is non-empty and valid. */
  latest?: {
    seq: number;
    count: number;
    head: string;
    pin_digest: string;
    digest: string;
  };
  key_id?: string;
}

export interface AppendGuardHeadAnchorInput {
  /** Decision log the pin was taken from (verified before anchoring). */
  logPath: string;
  /** Signed head pin to anchor. */
  pin: GuardDecisionLogHead;
  /** Registry destination; defaults to `defaultGuardHeadAnchorPath()`. */
  anchorPath?: string;
  signer: GuardReceiptSigner;
  /** Trust material for existing entries and the incoming pin. */
  trust?: SignatureTrustOptions;
  /** Injectable timestamp for deterministic tests. */
  issuedAt?: string;
}

export interface AppendGuardHeadAnchorResult {
  entry: GuardHeadAnchorEntry;
  anchorPath: string;
  /** false when the same count + head was already the latest anchor. */
  appended: boolean;
  /** Entry count after the call (unchanged when idempotent). */
  entries: number;
}

export interface VerifyGuardHeadAnchorInput {
  logPath: string;
  pinPath: string;
  /** Registry path; defaults to `defaultGuardHeadAnchorPath()`. */
  anchorPath?: string;
  /** Trust material used for the pin and every anchor entry. */
  trust?: SignatureTrustOptions;
}

export interface GuardHeadAnchorReport {
  ok: boolean;
  reason: string;
  pin: GuardHeadPinVerification;
  anchor: GuardHeadAnchorVerification;
  log?: GuardLogVerifyResult;
  latest_anchor?: GuardHeadAnchorVerification["latest"];
  log_count?: number;
  log_head?: string;
  /** True when the log or pin is older than the latest anchor. */
  rollback_detected?: boolean;
}

/** Default registry: `DIRGHA_GUARD_ANCHOR` or `~/.dirgha/guard/head-anchors.jsonl`. */
export function defaultGuardHeadAnchorPath(): string {
  return (
    process.env.DIRGHA_GUARD_ANCHOR ||
    join(homedir(), ".dirgha", "guard", "head-anchors.jsonl")
  );
}

function headerFields(entry: Record<string, unknown>): Record<string, unknown> {
  const body = { ...entry };
  delete body.signature;
  delete body.digest;
  return body;
}

/** SHA-256 over JCS(entry without `digest`) — the value the next entry chains on. */
export function computeGuardHeadAnchorDigest(
  entry: Omit<GuardHeadAnchorEntry, "digest"> | GuardHeadAnchorEntry,
): string {
  const body: Record<string, unknown> = { ...(entry as Record<string, unknown>) };
  delete body.digest;
  return sha256Hex(canonicalizeJcs(body));
}

/** SHA-256 over JCS(pin) — binds the entry to the exact pin artefact. */
export function computeGuardHeadPinDigest(pin: unknown): string {
  if (!isRecord(pin)) throw new Error("guard_head_anchor_pin_malformed");
  return sha256Hex(canonicalizeJcs(pin));
}

const ANCHOR_FIELDS = new Set([
  "schema",
  "v",
  "seq",
  "pin_digest",
  "count",
  "head",
  "prev",
  "key_id",
  "algorithm",
  "issued_at",
  "signature",
  "digest",
]);

function pinCountAndHead(pin: unknown): { count: number; head: string } {
  if (!isRecord(pin)) throw new Error("guard_head_anchor_pin_malformed");
  const count = pin.count;
  const head = pin.head;
  if (
    typeof count !== "number" ||
    !Number.isSafeInteger(count) ||
    count < 0 ||
    typeof head !== "string" ||
    (head !== GENESIS_HASH && !/^[0-9a-f]{64}$/.test(head))
  ) {
    throw new Error("guard_head_anchor_pin_malformed");
  }
  return { count, head };
}

/** Parse the JSONL registry. A malformed line is an error, never skipped. */
export function parseGuardHeadAnchorText(text: string): {
  entries: GuardHeadAnchorEntry[];
  error?: string;
  errorLine?: number;
} {
  const entries: GuardHeadAnchorEntry[] = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (line.trim() === "") continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return {
        entries,
        error: `malformed_json_at_line_${i + 1}`,
        errorLine: i + 1,
      };
    }
    if (!isRecord(parsed)) {
      return {
        entries,
        error: `non_object_entry_at_line_${i + 1}`,
        errorLine: i + 1,
      };
    }
    entries.push(parsed as unknown as GuardHeadAnchorEntry);
  }
  return { entries };
}

function verifyEntrySignature(
  entry: GuardHeadAnchorEntry,
  trust: SignatureTrustOptions,
): { ok: boolean; reason: string; trust: TrustLevel; key_id?: string } {
  const signature = decodeBase64Strict(entry.signature);
  if (signature === null || signature.length !== 64) {
    return { ok: false, reason: "signature_invalid", trust: "untrusted" };
  }
  const result = verifyEd25519WithTrust(
    Buffer.from(canonicalizeJcs(headerFields(entry as unknown as Record<string, unknown>)), "utf8"),
    signature,
    entry.key_id,
    trust,
  );
  if (!result.ok) {
    return {
      ok: false,
      reason: result.reason,
      trust: "untrusted",
      ...(result.keyId !== undefined ? { key_id: result.keyId } : {}),
    };
  }
  return {
    ok: true,
    reason: "ok",
    trust: result.trust,
    ...(result.keyId !== undefined ? { key_id: result.keyId } : {}),
  };
}

/**
 * Verify an anchor chain: shape, signatures, seq continuity, digest links and
 * strictly increasing counts. Any malformed, tampered, reordered or
 * mid-chain-truncated registry fails closed.
 */
export function verifyGuardHeadAnchorText(
  text: string,
  trust: SignatureTrustOptions = {},
): GuardHeadAnchorVerification {
  const fail = (
    reason: string,
    entries: number,
    extra: Partial<GuardHeadAnchorVerification> = {},
  ): GuardHeadAnchorVerification => ({
    ok: false,
    reason,
    trust: "untrusted",
    entries,
    ...extra,
  });
  const parsed = parseGuardHeadAnchorText(text);
  if (parsed.error) {
    return fail(parsed.error, parsed.entries.length);
  }
  if (parsed.entries.length === 0) {
    return fail("anchor_empty", 0);
  }
  let prev: string = GUARD_HEAD_ANCHOR_GENESIS;
  let previousCount = -1;
  let trustLevel: TrustLevel = "untrusted";
  for (let i = 0; i < parsed.entries.length; i++) {
    const entry = parsed.entries[i]!;
    const raw = entry as unknown as Record<string, unknown>;
    if (Object.keys(raw).some((key) => !ANCHOR_FIELDS.has(key))) {
      return fail(`unknown_field_at_seq_${i}`, i);
    }
    if (entry.schema !== GUARD_HEAD_ANCHOR_SCHEMA) {
      return fail(`unsupported_schema_at_seq_${i}`, i);
    }
    if (entry.v !== GUARD_HEAD_ANCHOR_VERSION) {
      return fail(`unsupported_version_at_seq_${i}`, i);
    }
    if (entry.seq !== i) return fail(`seq_gap_at_seq_${i}`, i);
    if (
      typeof entry.pin_digest !== "string" ||
      !/^[0-9a-f]{64}$/.test(entry.pin_digest)
    ) {
      return fail(`malformed_pin_digest_at_seq_${i}`, i);
    }
    if (
      typeof entry.count !== "number" ||
      !Number.isSafeInteger(entry.count) ||
      entry.count < 0
    ) {
      return fail(`malformed_count_at_seq_${i}`, i);
    }
    if (
      typeof entry.head !== "string" ||
      (entry.head !== GENESIS_HASH && !/^[0-9a-f]{64}$/.test(entry.head))
    ) {
      return fail(`malformed_head_at_seq_${i}`, i);
    }
    if (typeof entry.prev !== "string" || entry.prev !== prev) {
      return fail(`prev_digest_mismatch_at_seq_${i}`, i);
    }
    if (typeof entry.key_id !== "string" || entry.key_id.trim().length === 0) {
      return fail(`malformed_key_id_at_seq_${i}`, i);
    }
    if (entry.algorithm !== "Ed25519") {
      return fail(`unsupported_algorithm_at_seq_${i}`, i);
    }
    if (typeof entry.issued_at !== "string" || entry.issued_at.length === 0) {
      return fail(`malformed_issued_at_at_seq_${i}`, i);
    }
    if (
      typeof entry.digest !== "string" ||
      !/^[0-9a-f]{64}$/.test(entry.digest)
    ) {
      return fail(`malformed_digest_at_seq_${i}`, i);
    }
    let computed: string;
    try {
      computed = computeGuardHeadAnchorDigest(entry);
    } catch {
      return fail(`unhashable_entry_at_seq_${i}`, i);
    }
    if (computed !== entry.digest) {
      return fail(`digest_mismatch_at_seq_${i}`, i);
    }
    if (entry.count <= previousCount) {
      return fail(`non_monotonic_count_at_seq_${i}`, i);
    }
    const sig = verifyEntrySignature(entry, trust);
    if (!sig.ok) {
      return fail(`signature_${sig.reason}_at_seq_${i}`, i);
    }
    // A local registry is signed by one key; a mixed-key chain is refused
    // unless the caller supplied explicit trust material for both keys.
    if (
      i > 0 &&
      trust.keyResolver === undefined &&
      trust.publicKey === undefined &&
      trust.signatureVerifier === undefined &&
      entry.key_id !== parsed.entries[0]!.key_id
    ) {
      return fail(`signer_mismatch_at_seq_${i}`, i);
    }
    trustLevel = sig.trust;
    previousCount = entry.count;
    prev = entry.digest;
  }
  const latest = parsed.entries[parsed.entries.length - 1]!;
  return {
    ok: true,
    reason: "ok",
    trust: trustLevel,
    entries: parsed.entries.length,
    latest: {
      seq: latest.seq,
      count: latest.count,
      head: latest.head,
      pin_digest: latest.pin_digest,
      digest: latest.digest,
    },
    key_id: latest.key_id,
  };
}

function readAnchorText(anchorPath: string): string {
  try {
    return readFileSync(resolve(anchorPath), "utf8");
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(`guard_head_anchor_unreadable: ${message}`);
  }
}

/** Read and parse the registry; a malformed line throws (fail closed). */
export function readGuardHeadAnchors(anchorPath?: string): GuardHeadAnchorEntry[] {
  const path = resolve(anchorPath ?? defaultGuardHeadAnchorPath());
  if (!existsSync(path)) return [];
  const parsed = parseGuardHeadAnchorText(readAnchorText(path));
  if (parsed.error) throw new Error(`guard_head_anchor_malformed: ${parsed.error}`);
  return parsed.entries;
}

/** Atomic write: same-directory temp, 0600, rename. Failure leaves no file. */
function writeAtomically(outPath: string, body: string): void {
  const dir = dirname(outPath);
  mkdirSync(dir, { recursive: true });
  const tmp = resolve(
    dir,
    `.${randomBytes(8).toString("hex")}.head-anchor.tmp`,
  );
  try {
    writeFileSync(tmp, body, { encoding: "utf8", mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, outPath);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
}

/**
 * Verify the current log is the latest anchored state or extends it. The log
 * chain must already be valid; a shorter log is a rollback, an equal-length
 * log with a different head is a fork, and a longer log must contain the
 * anchored head at the anchored index.
 */
function checkLogExtendsAnchor(
  records: ReturnType<typeof parseDecisionLogText>["records"],
  latest: NonNullable<GuardHeadAnchorVerification["latest"]>,
): { ok: boolean; reason: string; rollback: boolean } {
  if (records.length < latest.count) {
    return { ok: false, reason: "anchor_rollback_log_shorter", rollback: true };
  }
  if (latest.count === 0) return { ok: true, reason: "ok", rollback: false };
  const anchoredRecord = records[latest.count - 1];
  if (
    anchoredRecord === undefined ||
    anchoredRecord.hash !== latest.head
  ) {
    return {
      ok: false,
      reason:
        records.length === latest.count
          ? "anchor_head_conflict"
          : "anchor_history_conflict",
      rollback: records.length < latest.count,
    };
  }
  return { ok: true, reason: "ok", rollback: false };
}

/**
 * Append one anchor for `pin`. Before writing, the whole existing registry is
 * verified and the incoming pin is checked against it:
 *
 *   - `pin.count < latest.count`                     → rollback, refuse;
 *   - `pin.count === latest.count`, same head        → idempotent no-op;
 *   - `pin.count === latest.count`, different head   → fork, refuse;
 *   - `pin.count > latest.count`                     → the log must extend the
 *                                                      latest anchored head.
 *
 * The incoming pin must verify and must bind to `logPath`. Nothing is written
 * on any failure. Single-writer assumption: concurrent appends can lose an
 * entry (atomic rename prevents a torn file, not a lost update).
 */
export function appendGuardHeadAnchor(
  input: AppendGuardHeadAnchorInput,
): AppendGuardHeadAnchorResult {
  const anchorPath = resolve(input.anchorPath ?? defaultGuardHeadAnchorPath());
  const signerTrust: SignatureTrustOptions =
    input.trust ?? {
      publicKey: toPublicKeyObject(toPrivateKeyObject(input.signer.privateKey)),
      keyId: input.signer.keyId,
    };
  let text = "";
  let entries: GuardHeadAnchorEntry[] = [];
  if (existsSync(anchorPath)) {
    text = readAnchorText(anchorPath);
    const existing = verifyGuardHeadAnchorText(text, signerTrust);
    if (!existing.ok) {
      throw new Error(`guard_head_anchor_invalid: ${existing.reason}`);
    }
    entries = readGuardHeadAnchors(anchorPath);
  }
  const { count, head } = pinCountAndHead(input.pin);
  let logText: string;
  try {
    logText = readFileSync(resolve(input.logPath), "utf8");
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(`guard_head_anchor_log_unreadable: ${message}`);
  }
  const parsedLog = parseDecisionLogText(logText);
  if (parsedLog.error) {
    throw new Error(`guard_head_anchor_log_invalid: ${parsedLog.error}`);
  }
  // Verify the chain and bind the pin to the log in one pass: a stale or
  // foreign pin fails here, before anything is written.
  const logCheck = verifyDecisionLogRecords(parsedLog.records, {
    ...signerTrust,
    head: input.pin,
  });
  if (!logCheck.valid) {
    throw new Error(
      `guard_head_anchor_pin_invalid: ${logCheck.reason ?? "invalid_chain"}`,
    );
  }

  const latest = entries[entries.length - 1];
  if (latest !== undefined) {
    if (count < latest.count) {
      throw new Error(
        `guard_head_anchor_rollback: pin count ${count} < latest anchor count ${latest.count}`,
      );
    }
    if (count === latest.count) {
      if (head !== latest.head) {
        throw new Error(
          `guard_head_anchor_conflict: count ${count} already anchored with a different head`,
        );
      }
      return { entry: latest, anchorPath, appended: false, entries: entries.length };
    }
    // A longer log must still contain the previously anchored history.
    const extension = checkLogExtendsAnchor(parsedLog.records, {
      seq: latest.seq,
      count: latest.count,
      head: latest.head,
      pin_digest: latest.pin_digest,
      digest: latest.digest,
    });
    if (!extension.ok) {
      throw new Error(`guard_head_anchor_${extension.reason}`);
    }
  }

  const seq = entries.length;
  const prev = latest?.digest ?? GUARD_HEAD_ANCHOR_GENESIS;
  const body = {
    schema: GUARD_HEAD_ANCHOR_SCHEMA,
    v: GUARD_HEAD_ANCHOR_VERSION,
    seq,
    pin_digest: computeGuardHeadPinDigest(input.pin),
    count,
    head,
    prev,
    key_id: input.signer.keyId,
    algorithm: "Ed25519" as const,
    issued_at: input.issuedAt ?? new Date().toISOString(),
  };
  const signature = encodeBase64(
    signEd25519(Buffer.from(canonicalizeJcs(body), "utf8"), input.signer.privateKey),
  );
  const withSignature = { ...body, signature };
  const entry: GuardHeadAnchorEntry = {
    ...withSignature,
    digest: computeGuardHeadAnchorDigest(withSignature),
  };

  const prefix = text.length > 0 && !text.endsWith("\n") ? `${text}\n` : text;
  writeAtomically(anchorPath, `${prefix}${JSON.stringify(entry)}\n`);
  return { entry, anchorPath, appended: true, entries: entries.length + 1 };
}

/**
 * Verify a log + pin + anchor registry together:
 *
 *   1. the pin signature and its binding to the log's count + head;
 *   2. the anchor chain (shape, signatures, digest links, monotonic counts);
 *   3. the log is at or beyond the latest anchor and, when beyond, still
 *      contains the anchored head at the anchored index.
 *
 * A log and pin rolled back together still fails here because the anchor's
 * count is newer. Deleting the anchor file is *not* detected — see the module
 * note on external anchoring.
 */
export function verifyGuardHeadAnchor(
  input: VerifyGuardHeadAnchorInput,
): GuardHeadAnchorReport {
  const anchorPath = resolve(input.anchorPath ?? defaultGuardHeadAnchorPath());
  const anchor = verifyGuardHeadAnchorText(readAnchorText(anchorPath), input.trust ?? {});
  const pin = verifyGuardDecisionLogHeadPin({
    pinPath: input.pinPath,
    logPath: input.logPath,
    ...(input.trust !== undefined ? { trust: input.trust } : {}),
  });
  const base: GuardHeadAnchorReport = {
    ok: false,
    reason: "anchor_unverified",
    pin,
    anchor,
    ...(anchor.latest !== undefined ? { latest_anchor: anchor.latest } : {}),
    ...(pin.log !== undefined ? { log: pin.log } : {}),
    ...(pin.count !== undefined ? { log_count: pin.count } : {}),
    ...(pin.head !== undefined ? { log_head: pin.head } : {}),
  };
  if (!pin.ok) {
    return {
      ...base,
      reason: `pin_${pin.reason}`,
      rollback_detected:
        anchor.latest !== undefined &&
        pin.count !== undefined &&
        pin.count < anchor.latest.count,
    };
  }
  if (!anchor.ok) {
    return { ...base, reason: `anchor_${anchor.reason}` };
  }
  const latest = anchor.latest;
  if (latest === undefined) {
    return { ...base, reason: "anchor_empty" };
  }
  let records;
  try {
    records = parseDecisionLogText(readFileSync(resolve(input.logPath), "utf8")).records;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(`guard_head_anchor_log_unreadable: ${message}`);
  }
  const extension = checkLogExtendsAnchor(records, latest);
  if (!extension.ok) {
    return {
      ...base,
      reason: extension.reason,
      rollback_detected: extension.rollback,
    };
  }
  return {
    ...base,
    ok: true,
    reason: "ok",
    rollback_detected: false,
  };
}
