/**
 * Independent verifier for `dirgha.lokahi-trace.v1` bundles.
 *
 * The wire format is the one `dirgha demo` writes (see the CLI's
 * `src/safety/lokahi-trace.ts`): an append-only list of policy decisions where
 * every entry carries the SHA-256 of its own RFC 8785 canonical form plus the
 * previous entry's hash, and the document is signed with Ed25519.
 *
 * This module never trusts the bundle's own `verification` block: it recomputes
 * every link from `GENESIS` and re-verifies the signature over the canonical
 * document. Any missing, malformed or unsupported field fails closed.
 */

import { canonicalizeJcs, resolveSignatureAlg, sha256Hex, verifyManifest } from "../lib/crypto.ts";

export const TRACE_SCHEMA_VERSION = "dirgha.lokahi-trace.v1" as const;
export const TRACE_SIGNATURE_ALGORITHM = "RFC8785-Ed25519" as const;

export type TraceEntryKind = "manifest" | "policy_decision" | "approval" | "note";

export type TraceVerdict = "ALLOW" | "REFUSE" | "ESCALATE" | "APPROVED" | "INFO";

export interface TraceEntry {
  seq: number;
  ts: string;
  kind: TraceEntryKind;
  subject: string;
  verdict: TraceVerdict;
  reason: string;
  detail: Record<string, unknown> | null;
  prevHash: string;
  hash: string;
}

export interface TraceVerification {
  valid: boolean;
  chainValid: boolean;
  signatureValid: boolean;
  /** Entries hashed and checked before the run stopped (all entries on success). */
  checkedCount: number;
  /** Zero-based index of the first entry that failed the chain check. */
  failedIndex?: number;
  reason?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** SHA-256 over the entry's RFC 8785 canonical JSON, `prevHash` included. */
export function traceEntryHash(entry: Omit<TraceEntry, "hash">): string {
  return sha256Hex(
    canonicalizeJcs({
      seq: entry.seq,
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

function rejected(reason: string, extra: Partial<TraceVerification> = {}): TraceVerification {
  return {
    valid: false,
    chainValid: false,
    signatureValid: false,
    checkedCount: 0,
    reason,
    ...extra,
  };
}

/**
 * Verify a trace bundle offline. `publicKeyPem` is the signer's key; without it
 * the signature cannot be checked and the bundle fails closed with
 * `public_key_required` (the chain result is still reported honestly).
 */
export function verifyTraceBundle(input: unknown, publicKeyPem?: string): TraceVerification {
  if (!isRecord(input)) return rejected("trace_document_invalid");
  const document = input;

  if (document.schemaVersion !== TRACE_SCHEMA_VERSION) {
    return rejected(`unsupported_trace_schema:${String(document.schemaVersion)}`);
  }
  const entries = document.entries;
  if (!Array.isArray(entries) || entries.length === 0) {
    return rejected("trace_has_no_entries");
  }

  let prev = "GENESIS";
  let checked = 0;
  for (let index = 0; index < entries.length; index += 1) {
    const raw = entries[index];
    checked = index + 1;
    if (!isRecord(raw) || typeof raw.hash !== "string" || typeof raw.prevHash !== "string") {
      return rejected(`entry_malformed_at_index_${index}`, {
        checkedCount: checked,
        failedIndex: index,
      });
    }
    const entry = raw as unknown as TraceEntry;
    let expected: string;
    try {
      expected = traceEntryHash(entry);
    } catch {
      return rejected(`entry_not_canonicalizable_at_index_${index}`, {
        checkedCount: checked,
        failedIndex: index,
      });
    }
    if (entry.prevHash !== prev || entry.hash !== expected) {
      return rejected(`chain_broken_at_index_${index}`, {
        checkedCount: checked,
        failedIndex: index,
      });
    }
    prev = entry.hash;
  }

  if (document.entryCount !== entries.length || document.chainHead !== prev) {
    return rejected("chain_head_mismatch", {
      checkedCount: checked,
      failedIndex: entries.length - 1,
    });
  }

  // Dispatch on the signed `alg` field before the legacy composite name: unknown
  // algorithms fail closed, reserved ML-DSA identifiers are an explicit unimplemented
  // error (never an Ed25519 fallback), and a legacy bundle with no `alg` resolves to
  // Ed25519 under its original signed bytes.
  const algResolution = resolveSignatureAlg(document.alg);
  if (!algResolution.ok) {
    return {
      valid: false,
      chainValid: true,
      signatureValid: false,
      checkedCount: checked,
      reason: algResolution.reason,
    };
  }

  if (document.signature_algorithm !== TRACE_SIGNATURE_ALGORITHM) {
    return {
      valid: false,
      chainValid: true,
      signatureValid: false,
      checkedCount: checked,
      reason: `unsupported_signature_algorithm:${String(document.signature_algorithm)}`,
    };
  }

  if (typeof publicKeyPem !== "string" || publicKeyPem.trim().length === 0) {
    return {
      valid: false,
      chainValid: true,
      signatureValid: false,
      checkedCount: checked,
      reason: "public_key_required",
    };
  }

  const signature = verifyManifest(document, publicKeyPem);
  if (!signature.valid) {
    return {
      valid: false,
      chainValid: true,
      signatureValid: false,
      checkedCount: checked,
      reason: `signature_invalid:${signature.reason ?? "verification_failed"}`,
    };
  }

  return {
    valid: true,
    chainValid: true,
    signatureValid: true,
    checkedCount: checked,
  };
}

/** Entries from a stored bundle, tolerating a bundle that failed verification. */
export function parseTraceEntries(bundle: Record<string, unknown>): TraceEntry[] {
  const entries = bundle.entries;
  if (!Array.isArray(entries)) return [];
  return entries.filter(isRecord) as unknown as TraceEntry[];
}

/**
 * The signer key a bundle records for itself, if any.
 *
 * A per-record signer never used the workspace's current key, so verifying its
 * bundle against that key reports a false `signature_invalid`. Callers resolve
 * keys in the order: request-supplied, then this, then the workspace key.
 */
export function recordedTracePublicKey(bundle: unknown): string | undefined {
  if (!isRecord(bundle)) return undefined;
  const value = bundle.publicKeyPem;
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}
