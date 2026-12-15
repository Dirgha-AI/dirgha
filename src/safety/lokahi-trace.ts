/**
 * Offline-verifiable Lokahi trace bundles.
 *
 * A trace is an append-only list of policy decisions. Every entry carries the
 * SHA-256 hash of its own RFC 8785 canonical form plus the previous entry's
 * hash, so reordering, deleting or editing an entry breaks the chain. The head
 * of the chain is signed with Ed25519, so an attacker who recomputes the whole
 * chain still cannot forge the signature without the private key.
 *
 * Both the `dirgha demo` CLI proof and the control-plane API use this module,
 * which means a trace produced offline verifies byte-for-byte on the server
 * and vice versa.
 *
 * Head attestation (T-132): the Ed25519 signature covers the whole RFC 8785
 * canonical document except `signature`, so `entries`, `entryCount` (the
 * step-count analogue) and `chainHead` (the head analogue) are all inside the
 * signed body. A bare hash chain cannot detect tail truncation - any prefix
 * is itself a valid chain (the Five-Plane paper measures 88.2% tamper
 * detection for a bare chain versus 100% with head attestation) - but here a
 * truncated tail fails closed either way: leaving `entryCount`/`chainHead`
 * stale trips `chain_head_mismatch`, and repairing them changes the signed
 * body and fails Ed25519. There is therefore no separate head-attestation
 * field to add; the signed summary already binds the head. The guarantee
 * rests on the verifier's trusted public key and on the signing private key
 * staying secret. See `docs/demo.md` and
 * `src/safety/__tests__/lokahi-trace-head-attestation.test.ts`.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { randomUUID } from "node:crypto";
import {
  canonicalizeJcs,
  sha256Hex,
  signManifestEd25519,
  verifyManifestEd25519,
} from "./lokahi-crypto.js";

export const TRACE_SCHEMA_VERSION = "dirgha.lokahi-trace.v1" as const;

export type TraceEntryKind = "manifest" | "policy_decision" | "approval" | "note";

export type TraceVerdict =
  | "ALLOW"
  | "REFUSE"
  | "ESCALATE"
  | "APPROVED"
  | "INFO";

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

export interface TraceDocument {
  schemaVersion: typeof TRACE_SCHEMA_VERSION;
  traceId: string;
  createdAt: string;
  workspace: string;
  entryCount: number;
  chainHead: string;
  entries: TraceEntry[];
  signature_algorithm?: "RFC8785-Ed25519";
  signer_key_fingerprint?: string;
  signature?: string;
}

export interface TraceEntryInput {
  kind: TraceEntryKind;
  subject: string;
  verdict: TraceVerdict;
  reason: string;
  detail?: Record<string, unknown> | null;
  ts?: string;
}

/** Hash of one entry: SHA-256 over its RFC 8785 canonical JSON, previous hash included. */
export function computeTraceEntryHash(entry: Omit<TraceEntry, "hash">): string {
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

/** Create an unsigned, empty trace document. */
export function createTraceDocument(opts: {
  workspace: string;
  traceId?: string;
  now?: Date;
}): TraceDocument {
  return {
    schemaVersion: TRACE_SCHEMA_VERSION,
    traceId: opts.traceId ?? randomUUID(),
    createdAt: (opts.now ?? new Date()).toISOString(),
    workspace: opts.workspace,
    entryCount: 0,
    chainHead: "GENESIS",
    entries: [],
  };
}

/** Append one entry, advancing the hash chain. Mutates and returns the document. */
export function appendTraceEntry(
  document: TraceDocument,
  input: TraceEntryInput,
): TraceEntry {
  const prevHash =
    document.entries.length === 0
      ? "GENESIS"
      : (document.entries[document.entries.length - 1] as TraceEntry).hash;
  const unsigned: Omit<TraceEntry, "hash"> = {
    seq: document.entries.length + 1,
    ts: input.ts ?? new Date().toISOString(),
    kind: input.kind,
    subject: input.subject,
    verdict: input.verdict,
    reason: input.reason,
    detail: input.detail ?? null,
    prevHash,
  };
  const entry: TraceEntry = { ...unsigned, hash: computeTraceEntryHash(unsigned) };
  document.entries.push(entry);
  document.entryCount = document.entries.length;
  document.chainHead = entry.hash;
  return entry;
}

/** Sign the chain head with the Ed25519 policy-signing key (RFC 8785 + Ed25519). */
export function signTraceDocument(
  document: TraceDocument,
  privateKeyPem: string,
): TraceDocument {
  const signed = signManifestEd25519(
    document as unknown as Record<string, unknown>,
    privateKeyPem,
  ).signedManifest;
  return signed as unknown as TraceDocument;
}

export interface TraceVerificationResult {
  valid: boolean;
  chainValid: boolean;
  signatureValid: boolean;
  entryCount: number;
  chainHead: string;
  /** 1-based seq of the first entry whose hash or link does not match. */
  brokenAtSeq?: number;
  reason?: string;
  signerKeyFingerprint?: string;
}

/**
 * Verify a trace bundle offline: recompute every entry hash and link, then
 * verify the Ed25519 signature over the canonical document. Fails closed.
 */
export function verifyTraceDocument(
  document: TraceDocument,
  publicKeyPem: string,
): TraceVerificationResult {
  const base = {
    entryCount: Array.isArray(document.entries) ? document.entries.length : 0,
    chainHead: typeof document.chainHead === "string" ? document.chainHead : "",
  };

  if (document.schemaVersion !== TRACE_SCHEMA_VERSION) {
    return {
      ...base,
      valid: false,
      chainValid: false,
      signatureValid: false,
      reason: `unsupported_trace_schema:${String(document.schemaVersion)}`,
    };
  }
  if (!Array.isArray(document.entries) || document.entries.length === 0) {
    return {
      ...base,
      valid: false,
      chainValid: false,
      signatureValid: false,
      reason: "trace_has_no_entries",
    };
  }

  let prev = "GENESIS";
  for (const entry of document.entries) {
    const expected = computeTraceEntryHash(entry);
    if (entry.prevHash !== prev || entry.hash !== expected) {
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

  const last = document.entries[document.entries.length - 1] as TraceEntry;
  if (document.entryCount !== document.entries.length || document.chainHead !== last.hash) {
    return {
      ...base,
      valid: false,
      chainValid: false,
      signatureValid: false,
      brokenAtSeq: last.seq,
      reason: "chain_head_mismatch",
    };
  }

  const signature = verifyManifestEd25519(
    document as unknown as Record<string, unknown>,
    publicKeyPem,
  );
  if (!signature.valid) {
    return {
      ...base,
      valid: false,
      chainValid: true,
      signatureValid: false,
      reason: `signature_invalid:${signature.reason ?? "verification_failed"}`,
    };
  }

  return {
    ...base,
    valid: true,
    chainValid: true,
    signatureValid: true,
    chainHead: last.hash,
    signerKeyFingerprint: signature.signerKeyFingerprint,
  };
}

/** SHA-256 over the canonical document bytes, used to bind stored bundles. */
export function traceDocumentSha256(document: TraceDocument): string {
  return sha256Hex(canonicalizeJcs(document as unknown as Record<string, unknown>));
}
