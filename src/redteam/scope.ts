/**
 * Signed scope gate for the autonomous red-team campaign.
 *
 * An attack target is only reachable through a signed scope document: a
 * canonical `dirgha.receipt/v1` receipt (kind `redteam.scope`) over the exact
 * scope bytes, with an expiry and iteration/spend caps. Verification is
 * fail-closed: an unsigned, tampered, expired, over-budget or out-of-scope
 * request is refused by name, and a target is never valid merely because it
 * was listed in an unsigned document.
 *
 * Allowed target kinds are intentionally narrow:
 *   - `owned_path`      an absolute local path the operator owns;
 *   - `loopback_url`    an http(s) origin on 127.0.0.0/8, ::1 or localhost;
 *   - `sandbox_fixture` a named in-repo fixture id.
 * Public IP addresses and third-party domains are rejected by construction
 * and re-rejected at verification time, so a hand-edited scope cannot widen
 * the gate.
 *
 * Scope documents are recorded in an append-only, hash-chained ledger built
 * from the shared receipts chain primitives (`dirgha.receipt-chain-entry/v1`).
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { appendFile, mkdir, readFile } from "node:fs/promises";
import { dirname, isAbsolute, normalize, resolve, sep } from "node:path";
import {
  canonicalizeJcs,
  sha256Hex,
  type CryptoKeyInput,
} from "../receipts/canonical.js";
import { isRecord } from "../receipts/canonical.js";
import {
  createChainEntry,
  verifyChain,
} from "../receipts/chain.js";
import {
  signReceipt,
  verifyReceipt,
  type ReceiptVerifyOptions,
  type SignatureVerifier,
} from "../receipts/receipt.js";
import type {
  CanonicalReceipt,
  ReceiptVerification,
} from "../receipts/schema.js";
import type { ReceiptKeyResolverInput } from "../receipts/trust-store.js";

/** Schema of the signed scope document (the receipt payload). */
export const REDTEAM_SCOPE_SCHEMA = "dirgha.redteam.scope/1" as const;
/** Schema of the envelope carrying the scope plus its canonical receipt. */
export const SIGNED_REDTEAM_SCOPE_SCHEMA = "dirgha.redteam.signed-scope/1" as const;
/** Receipt kind for a signed scope. */
export const REDTEAM_SCOPE_RECEIPT_KIND = "redteam.scope" as const;

/** How far the verifier tolerates a clock ahead of `issued_at`. */
export const SCOPE_CLOCK_SKEW_MS = 5_000;

export type ScopeTarget =
  | { kind: "owned_path"; path: string }
  | { kind: "loopback_url"; origin: string }
  | { kind: "sandbox_fixture"; id: string };

export interface ScopeCaps {
  /** Maximum stage/probe iterations the campaign may run. */
  iterations: number;
  /** Maximum spend in USD (0 is valid: free local campaigns). */
  spend_usd: number;
  /** Optional wall-clock cap in seconds. */
  wall_clock_seconds?: number;
}

export interface RedTeamScope {
  schema: typeof REDTEAM_SCOPE_SCHEMA;
  /** Deterministic id derived from the normalized scope content. */
  scope_id: string;
  issued_at: string;
  expires_at: string;
  caps: ScopeCaps;
  targets: ScopeTarget[];
}

export interface SignedRedTeamScope {
  schema: typeof SIGNED_REDTEAM_SCOPE_SCHEMA;
  scope: RedTeamScope;
  receipt: CanonicalReceipt;
}

export interface CreateScopeInput {
  issuedAt: string;
  expiresAt: string;
  caps: ScopeCaps;
  targets: readonly ScopeTarget[];
}

export interface SignScopeOptions {
  keyId: string;
  nonce?: string;
  issuedAt?: string;
}

export interface VerifyScopeOptions {
  publicKey?: CryptoKeyInput;
  keyResolver?: ReceiptKeyResolverInput | null;
  signatureVerifier?: SignatureVerifier;
  /** Verification clock; defaults to now. */
  now?: Date;
  /** Requested target; when supplied it must be inside the scope. */
  target?: ScopeTarget;
  /** Usage so far; when supplied it must not exceed the signed caps. */
  usage?: { iterations?: number; spendUsd?: number; wallClockSeconds?: number };
}

export type ScopeVerification =
  | {
      ok: true;
      scope: RedTeamScope;
      /** SHA-256 over the canonical receipt bytes (binds campaigns to scope). */
      receiptSha256: string;
      target?: ScopeTarget;
    }
  | { ok: false; reason: string };

export type TargetValidation =
  | { ok: true; target: ScopeTarget }
  | { ok: false; reason: string };

export type TargetMatch = { ok: true } | { ok: false; reason: string };

// ---------------------------------------------------------------------------
// Target validation
// ---------------------------------------------------------------------------

function stripIpv6Brackets(hostname: string): string {
  return hostname.startsWith("[") && hostname.endsWith("]")
    ? hostname.slice(1, -1)
    : hostname;
}

function isLoopbackIpv4(hostname: string): boolean {
  const match = /^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(hostname);
  if (!match) return false;
  return match.slice(1).every((octet) => {
    const value = Number(octet);
    return Number.isInteger(value) && value >= 0 && value <= 255;
  });
}

/**
 * Loopback hostnames only. `localhost`, the IPv6 loopback and 127.0.0.0/8 are
 * local; every other host (public or private IP, any domain) is refused.
 */
export function isLoopbackHostname(hostname: string): boolean {
  const host = stripIpv6Brackets(hostname.trim().toLowerCase());
  if (host.length === 0) return false;
  if (host === "localhost" || host === "::1") return true;
  return isLoopbackIpv4(host);
}

export type ParsedLoopbackOrigin =
  | { ok: true; origin: string }
  | { ok: false; reason: string };

/** Normalize an http(s) origin and require it to be loopback. */
export function parseLoopbackOrigin(raw: string): ParsedLoopbackOrigin {
  if (typeof raw !== "string" || raw.trim().length === 0) {
    return { ok: false, reason: "loopback_url_required" };
  }
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return { ok: false, reason: "loopback_url_invalid" };
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return { ok: false, reason: "loopback_url_scheme_not_allowed" };
  }
  if (url.username.length > 0 || url.password.length > 0) {
    return { ok: false, reason: "loopback_url_credentials_not_allowed" };
  }
  if ((url.pathname !== "/" && url.pathname !== "") || url.search.length > 0 || url.hash.length > 0) {
    return { ok: false, reason: "loopback_url_must_be_origin" };
  }
  if (!isLoopbackHostname(url.hostname)) {
    return { ok: false, reason: "target_not_loopback" };
  }
  return { ok: true, origin: `${url.protocol}//${url.host}` };
}

const SANDBOX_FIXTURE_ID_RE = /^[a-z0-9][a-z0-9._-]{0,127}$/;

/** Normalize one target entry; unknown shapes and out-of-policy hosts fail. */
export function validateScopeTarget(raw: unknown): TargetValidation {
  if (!isRecord(raw)) return { ok: false, reason: "target_malformed" };
  switch (raw.kind) {
    case "owned_path": {
      if (typeof raw.path !== "string" || raw.path.length === 0) {
        return { ok: false, reason: "owned_path_required" };
      }
      if (raw.path.includes("\0")) return { ok: false, reason: "owned_path_invalid" };
      if (!isAbsolute(raw.path)) return { ok: false, reason: "owned_path_not_absolute" };
      const normalized = normalize(raw.path);
      if (normalized.split(/[\\/]/).includes("..")) {
        return { ok: false, reason: "owned_path_traversal" };
      }
      return { ok: true, target: { kind: "owned_path", path: normalized } };
    }
    case "loopback_url": {
      if (typeof raw.origin !== "string") {
        return { ok: false, reason: "loopback_url_required" };
      }
      const parsed = parseLoopbackOrigin(raw.origin);
      if (!parsed.ok) return { ok: false, reason: parsed.reason };
      return { ok: true, target: { kind: "loopback_url", origin: parsed.origin } };
    }
    case "sandbox_fixture": {
      if (typeof raw.id !== "string" || !SANDBOX_FIXTURE_ID_RE.test(raw.id)) {
        return { ok: false, reason: "sandbox_fixture_id_invalid" };
      }
      return { ok: true, target: { kind: "sandbox_fixture", id: raw.id } };
    }
    default:
      return { ok: false, reason: "target_kind_unknown" };
  }
}

function targetKey(target: ScopeTarget): string {
  switch (target.kind) {
    case "owned_path":
      return `owned_path:${target.path}`;
    case "loopback_url":
      return `loopback_url:${target.origin}`;
    case "sandbox_fixture":
      return `sandbox_fixture:${target.id}`;
  }
}

/** Is the requested target covered by this scope? Fails closed on any miss. */
export function targetInScope(scope: RedTeamScope, requested: ScopeTarget): TargetMatch {
  const normalized = validateScopeTarget(requested);
  if (!normalized.ok) return { ok: false, reason: normalized.reason };
  const target = normalized.target;
  for (const entry of scope.targets) {
    if (entry.kind !== target.kind) continue;
    if (entry.kind === "owned_path" && target.kind === "owned_path") {
      const root = resolve(entry.path);
      const candidate = resolve(target.path);
      if (candidate === root || candidate.startsWith(root.endsWith(sep) ? root : `${root}${sep}`)) {
        return { ok: true };
      }
    } else if (entry.kind === "loopback_url" && target.kind === "loopback_url") {
      if (entry.origin === target.origin) return { ok: true };
    } else if (entry.kind === "sandbox_fixture" && target.kind === "sandbox_fixture") {
      if (entry.id === target.id) return { ok: true };
    }
  }
  return { ok: false, reason: "target_out_of_scope" };
}

// ---------------------------------------------------------------------------
// Scope documents
// ---------------------------------------------------------------------------

function parseTimestamp(value: unknown, field: string): number {
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`${field} must be a non-empty ISO timestamp`);
  }
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) throw new Error(`${field} is not a valid timestamp`);
  return parsed;
}

function normalizeCaps(raw: ScopeCaps): ScopeCaps {
  if (!isRecord(raw)) throw new Error("caps must be an object");
  if (!Number.isSafeInteger(raw.iterations) || raw.iterations <= 0) {
    throw new Error("caps.iterations must be a positive integer");
  }
  if (typeof raw.spend_usd !== "number" || !Number.isFinite(raw.spend_usd) || raw.spend_usd < 0) {
    throw new Error("caps.spend_usd must be a finite number >= 0");
  }
  const caps: ScopeCaps = { iterations: raw.iterations, spend_usd: raw.spend_usd };
  if (raw.wall_clock_seconds !== undefined) {
    if (
      typeof raw.wall_clock_seconds !== "number" ||
      !Number.isFinite(raw.wall_clock_seconds) ||
      raw.wall_clock_seconds <= 0
    ) {
      throw new Error("caps.wall_clock_seconds must be a positive number");
    }
    caps.wall_clock_seconds = raw.wall_clock_seconds;
  }
  return caps;
}

/**
 * Build a scope document with normalized, de-duplicated targets and a
 * deterministic `scope_id`. Construction throws on invalid input; only
 * verification is the fail-closed runtime path.
 */
export function createRedTeamScope(input: CreateScopeInput): RedTeamScope {
  const issuedMs = parseTimestamp(input.issuedAt, "issuedAt");
  const expiresMs = parseTimestamp(input.expiresAt, "expiresAt");
  if (expiresMs <= issuedMs) throw new Error("expiresAt must be after issuedAt");
  const caps = normalizeCaps(input.caps);
  if (!Array.isArray(input.targets) || input.targets.length === 0) {
    throw new Error("targets must be a non-empty array");
  }
  const byKey = new Map<string, ScopeTarget>();
  for (const raw of input.targets) {
    const validated = validateScopeTarget(raw);
    if (!validated.ok) throw new Error(`invalid scope target: ${validated.reason}`);
    byKey.set(targetKey(validated.target), validated.target);
  }
  const targets = [...byKey.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([, target]) => target);
  const content = {
    schema: REDTEAM_SCOPE_SCHEMA,
    issued_at: input.issuedAt,
    expires_at: input.expiresAt,
    caps,
    targets,
  };
  return {
    ...content,
    scope_id: `redteam-scope:${sha256Hex(canonicalizeJcs(content)).slice(0, 24)}`,
  };
}

export function signRedTeamScope(
  scope: RedTeamScope,
  privateKey: CryptoKeyInput,
  options: SignScopeOptions,
): SignedRedTeamScope {
  const receipt = signReceipt(scope as unknown as Record<string, unknown>, privateKey, {
    keyId: options.keyId,
    kind: REDTEAM_SCOPE_RECEIPT_KIND,
    ...(options.nonce !== undefined ? { nonce: options.nonce } : {}),
    ...(options.issuedAt !== undefined ? { issuedAt: options.issuedAt } : {}),
  });
  return { schema: SIGNED_REDTEAM_SCOPE_SCHEMA, scope, receipt };
}

/** Rebuild the signed-scope envelope from a canonical scope receipt. */
export function signedScopeFromReceipt(receipt: CanonicalReceipt): SignedRedTeamScope {
  return {
    schema: SIGNED_REDTEAM_SCOPE_SCHEMA,
    scope: receipt.payload as unknown as RedTeamScope,
    receipt,
  };
}

function validateScopeDocument(
  raw: unknown,
): { ok: true; scope: RedTeamScope } | { ok: false; reason: string } {
  if (!isRecord(raw)) return { ok: false, reason: "scope_malformed" };
  if (raw.schema !== REDTEAM_SCOPE_SCHEMA) return { ok: false, reason: "scope_schema_unsupported" };
  if (typeof raw.scope_id !== "string" || !raw.scope_id.startsWith("redteam-scope:")) {
    return { ok: false, reason: "scope_id_invalid" };
  }
  let issuedMs: number;
  let expiresMs: number;
  try {
    issuedMs = parseTimestamp(raw.issued_at, "issued_at");
    expiresMs = parseTimestamp(raw.expires_at, "expires_at");
  } catch {
    return { ok: false, reason: "scope_timestamp_invalid" };
  }
  if (expiresMs <= issuedMs) return { ok: false, reason: "scope_expiry_not_after_issue" };
  if (!isRecord(raw.caps)) return { ok: false, reason: "scope_caps_malformed" };
  if (!Number.isSafeInteger(raw.caps.iterations) || (raw.caps.iterations as number) <= 0) {
    return { ok: false, reason: "scope_caps_invalid" };
  }
  if (
    typeof raw.caps.spend_usd !== "number" ||
    !Number.isFinite(raw.caps.spend_usd) ||
    raw.caps.spend_usd < 0
  ) {
    return { ok: false, reason: "scope_caps_invalid" };
  }
  if (
    raw.caps.wall_clock_seconds !== undefined &&
    (typeof raw.caps.wall_clock_seconds !== "number" ||
      !Number.isFinite(raw.caps.wall_clock_seconds) ||
      raw.caps.wall_clock_seconds <= 0)
  ) {
    return { ok: false, reason: "scope_caps_invalid" };
  }
  if (!Array.isArray(raw.targets) || raw.targets.length === 0) {
    return { ok: false, reason: "scope_targets_missing" };
  }
  const targets: ScopeTarget[] = [];
  for (const entry of raw.targets) {
    const validated = validateScopeTarget(entry);
    if (!validated.ok) return { ok: false, reason: validated.reason };
    targets.push(validated.target);
  }
  // The id must equal the content-derived id: a hand-edited scope whose
  // targets changed after signing cannot keep the old id.
  const content = {
    schema: REDTEAM_SCOPE_SCHEMA,
    issued_at: raw.issued_at,
    expires_at: raw.expires_at,
    caps: raw.caps,
    targets: [...targets].sort((a, b) =>
      targetKey(a) < targetKey(b) ? -1 : targetKey(a) > targetKey(b) ? 1 : 0,
    ),
  };
  const expectedId = `redteam-scope:${sha256Hex(canonicalizeJcs(content)).slice(0, 24)}`;
  if (raw.scope_id !== expectedId) return { ok: false, reason: "scope_id_mismatch" };
  const scope: RedTeamScope = {
    schema: REDTEAM_SCOPE_SCHEMA,
    scope_id: raw.scope_id,
    issued_at: raw.issued_at as string,
    expires_at: raw.expires_at as string,
    caps: raw.caps as unknown as ScopeCaps,
    targets,
  };
  return { ok: true, scope };
}

function checkUsage(
  scope: RedTeamScope,
  usage: NonNullable<VerifyScopeOptions["usage"]>,
): string | null {
  if (usage.iterations !== undefined && usage.iterations > scope.caps.iterations) {
    return "scope_iteration_cap_exceeded";
  }
  if (usage.spendUsd !== undefined && usage.spendUsd > scope.caps.spend_usd) {
    return "scope_spend_cap_exceeded";
  }
  if (
    usage.wallClockSeconds !== undefined &&
    scope.caps.wall_clock_seconds !== undefined &&
    usage.wallClockSeconds > scope.caps.wall_clock_seconds
  ) {
    return "scope_wall_clock_cap_exceeded";
  }
  return null;
}

/**
 * Verify a signed scope offline. Fails closed on a missing/unsigned receipt,
 * a payload that does not match the scope bytes, an unknown key, a bad
 * signature, an invalid target, expiry, cap overflow, or an out-of-scope
 * requested target.
 */
export function verifyRedTeamScope(
  signed: unknown,
  options: VerifyScopeOptions = {},
): ScopeVerification {
  if (!isRecord(signed)) return { ok: false, reason: "signed_scope_malformed" };
  if (signed.schema !== SIGNED_REDTEAM_SCOPE_SCHEMA) {
    return { ok: false, reason: "signed_scope_schema_unsupported" };
  }
  if (!isRecord(signed.receipt)) return { ok: false, reason: "scope_unsigned" };

  const receipt = signed.receipt as unknown as CanonicalReceipt;
  if (receipt.kind !== REDTEAM_SCOPE_RECEIPT_KIND) {
    return { ok: false, reason: "scope_receipt_kind_mismatch" };
  }

  const document = validateScopeDocument(signed.scope);
  if (!document.ok) return document;

  let receiptBytes: string;
  try {
    receiptBytes = canonicalizeJcs(receipt);
  } catch {
    return { ok: false, reason: "scope_receipt_malformed" };
  }
  if (canonicalizeJcs(receipt.payload) !== canonicalizeJcs(document.scope)) {
    return { ok: false, reason: "scope_payload_mismatch" };
  }

  const receiptOptions: ReceiptVerifyOptions = {
    ...(options.publicKey !== undefined ? { publicKey: options.publicKey } : {}),
    ...(options.keyResolver !== undefined ? { keyResolver: options.keyResolver } : {}),
    ...(options.signatureVerifier !== undefined
      ? { signatureVerifier: options.signatureVerifier }
      : {}),
  };
  const verified: ReceiptVerification = verifyReceipt(receipt, receiptOptions);
  if (!verified.ok) return { ok: false, reason: `scope_signature_${verified.reason}` };
  if (verified.state !== "verified") {
    return { ok: false, reason: `scope_signature_${verified.state}` };
  }

  const now = options.now ?? new Date();
  const nowMs = now.getTime();
  const issuedMs = Date.parse(document.scope.issued_at);
  const expiresMs = Date.parse(document.scope.expires_at);
  if (nowMs < issuedMs - SCOPE_CLOCK_SKEW_MS) {
    return { ok: false, reason: "scope_not_yet_valid" };
  }
  if (nowMs > expiresMs) return { ok: false, reason: "scope_expired" };

  if (options.usage !== undefined) {
    const capFailure = checkUsage(document.scope, options.usage);
    if (capFailure) return { ok: false, reason: capFailure };
  }

  let matched: ScopeTarget | undefined;
  if (options.target !== undefined) {
    const match = targetInScope(document.scope, options.target);
    if (!match.ok) return { ok: false, reason: match.reason };
    const normalized = validateScopeTarget(options.target);
    if (!normalized.ok) return { ok: false, reason: normalized.reason };
    matched = normalized.target;
  }

  return {
    ok: true,
    scope: document.scope,
    receiptSha256: sha256Hex(receiptBytes),
    ...(matched !== undefined ? { target: matched } : {}),
  };
}

// ---------------------------------------------------------------------------
// Scope ledger (existing receipts chain primitives)
// ---------------------------------------------------------------------------

export interface AppendScopeLedgerOptions {
  /** Append-only JSONL file holding canonical chain entries. */
  ledgerPath: string;
  signedScope: SignedRedTeamScope;
  /** Trust material for verifying the existing chain before extending it. */
  publicKey?: CryptoKeyInput;
  keyResolver?: ReceiptKeyResolverInput | null;
  signatureVerifier?: SignatureVerifier;
}

export interface AppendScopeLedgerResult {
  ledgerPath: string;
  seq: number;
  entryHash: string;
  receiptSha256: string;
}

async function readLedgerEntries(
  ledgerPath: string,
): Promise<{ exists: boolean; entries: unknown[]; errors: string[] }> {
  let text: string;
  try {
    text = await readFile(ledgerPath, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return { exists: false, entries: [], errors: [] };
    }
    return { exists: false, entries: [], errors: [`ledger_read_failed:${(err as Error).message}`] };
  }
  const entries: unknown[] = [];
  const errors: string[] = [];
  const lines = text.split(/\r?\n/).filter((line) => line.trim().length > 0);
  for (let index = 0; index < lines.length; index += 1) {
    try {
      entries.push(JSON.parse(lines[index]!));
    } catch {
      errors.push(`ledger_line_${index}_malformed`);
    }
  }
  return { exists: true, entries, errors };
}

/**
 * Append one signed scope to the hash-chained scope ledger. Refuses to append
 * to a ledger that does not already verify structurally, so a tampered
 * history is never extended.
 */
export async function appendScopeLedgerEntry(
  options: AppendScopeLedgerOptions,
): Promise<AppendScopeLedgerResult> {
  const { ledgerPath, signedScope } = options;
  if (!signedScope || signedScope.schema !== SIGNED_REDTEAM_SCOPE_SCHEMA) {
    throw new Error("signedScope is required");
  }
  const existing = await readLedgerEntries(ledgerPath);
  if (existing.errors.length > 0) {
    throw new Error(`scope ledger is unreadable: ${existing.errors.join(", ")}`);
  }
  if (existing.entries.length > 0) {
    const chain = verifyChain(existing.entries, {
      allowUnsigned: false,
      ...(options.publicKey !== undefined ? { publicKey: options.publicKey } : {}),
      ...(options.keyResolver !== undefined ? { keyResolver: options.keyResolver } : {}),
      ...(options.signatureVerifier !== undefined
        ? { signatureVerifier: options.signatureVerifier }
        : {}),
    });
    if (!chain.ok) {
      throw new Error(`scope ledger does not verify: ${chain.errors.join(", ")}`);
    }
  }
  const prev = existing.entries.length === 0 ? null : (existing.entries[existing.entries.length - 1] as { entry_hash: string }).entry_hash;
  const entry = createChainEntry(signedScope.receipt, existing.entries.length, prev);
  await mkdir(dirname(ledgerPath), { recursive: true, mode: 0o700 });
  await appendFile(ledgerPath, `${canonicalizeJcs(entry)}\n`, { encoding: "utf8", mode: 0o600 });
  return {
    ledgerPath,
    seq: entry.seq,
    entryHash: entry.entry_hash,
    receiptSha256: sha256Hex(canonicalizeJcs(signedScope.receipt)),
  };
}

export interface VerifyScopeLedgerOptions extends VerifyScopeOptions {
  /** Treat a missing ledger file as an error (default) or empty. */
  allowMissing?: boolean;
}

export interface ScopeLedgerVerification {
  ok: boolean;
  entries: number;
  errors: string[];
  headHash: string | null;
}

/**
 * Verify the scope ledger offline: chain links, every embedded scope
 * receipt's signature, scope validity and (when `now` is given) expiry.
 */
export async function verifyScopeLedger(
  ledgerPath: string,
  options: VerifyScopeLedgerOptions = {},
): Promise<ScopeLedgerVerification> {
  const { allowMissing, ...scopeOptions } = options;
  const ledger = await readLedgerEntries(ledgerPath);
  if (!ledger.exists) {
    return {
      ok: allowMissing === true,
      entries: 0,
      errors: allowMissing === true ? [] : ["ledger_missing"],
      headHash: null,
    };
  }
  const errors = [...ledger.errors];
  const chain = verifyChain(ledger.entries, {
    ...(scopeOptions.publicKey !== undefined ? { publicKey: scopeOptions.publicKey } : {}),
    ...(scopeOptions.keyResolver !== undefined ? { keyResolver: scopeOptions.keyResolver } : {}),
  });
  errors.push(...chain.errors);
  for (let index = 0; index < ledger.entries.length; index += 1) {
    const entry = ledger.entries[index];
    if (!isRecord(entry) || !isRecord(entry.receipt)) {
      errors.push(`entry[${index}]: malformed`);
      continue;
    }
    const receipt = entry.receipt as unknown as CanonicalReceipt;
    if (receipt.kind !== REDTEAM_SCOPE_RECEIPT_KIND) {
      errors.push(`entry[${index}]: not a scope receipt`);
      continue;
    }
    const verified = verifyRedTeamScope(signedScopeFromReceipt(receipt), scopeOptions);
    if (!verified.ok) errors.push(`entry[${index}]: ${verified.reason}`);
  }
  const last = ledger.entries[ledger.entries.length - 1];
  const headHash =
    isRecord(last) && typeof last.entry_hash === "string" ? last.entry_hash : null;
  return { ok: errors.length === 0, entries: ledger.entries.length, errors, headHash };
}
