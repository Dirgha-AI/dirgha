/**
 * Signed auditor export bundle (`dirgha.audit-export.v1`).
 *
 * A bulk, self-verifying snapshot of a workspace's trace ledger: the stored
 * trace documents plus the validity counts, the filter that selected them and
 * digests of the workspace policies in force. The `bundleDigest` is SHA-256
 * over the RFC 8785 canonical form of that core, so any altered entry, count
 * or policy digest is detected offline by `verifyAuditExportBundle`.
 *
 * When a workspace signing key is available the bundle is additionally
 * Ed25519-signed over the canonical core plus the digest
 * (`signatureStatus: "signed"`). Without one the bundle is honestly marked
 * `signatureStatus: "unsigned-digest-only"` — a digest is integrity evidence
 * against corruption, not a signature, and the verifier never reports
 * `signatureValid: true` for an unsigned bundle.
 *
 * No new dependency: canonicalisation and Ed25519 signing reuse
 * `../lib/crypto.ts` (RFC 8785 JCS via `canonicalizeJcs`).
 */

import { createPublicKey } from "node:crypto";
import {
  canonicalizeJcs,
  fingerprintOfPublicKey,
  safeEqual,
  sha256Hex,
  signCanonical,
  verifyCanonical,
} from "../lib/crypto.ts";
import { parseIsoInstant } from "../pilot/retention.ts";
import type { TraceRow } from "../types.ts";
import { parseTraceEntries, type TraceEntry } from "./verify.ts";

export const AUDIT_EXPORT_SCHEMA = "dirgha.audit-export.v1" as const;
export const AUDIT_EXPORT_SIGNATURE_ALGORITHM = "RFC8785-Ed25519" as const;

export const DEFAULT_AUDIT_EXPORT_LIMIT = 100;
export const MAX_AUDIT_EXPORT_LIMIT = 500;

const DAY_MS = 86_400_000;
/** Last millisecond of a UTC day; a bare `to=YYYY-MM-DD` includes that whole day. */
const END_OF_DAY_OFFSET_MS = DAY_MS - 1;

export const AUDIT_EXPORT_SOURCES: ReadonlyArray<TraceRow["source"]> = [
  "cli",
  "gateway",
  "lokahi",
  "demo",
  "api",
];

export type AuditExportSignatureStatus = "signed" | "unsigned-digest-only";

export interface AuditExportFilter {
  from: string | null;
  to: string | null;
  source: TraceRow["source"] | null;
  limit: number;
}

export class AuditExportFilterError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AuditExportFilterError";
  }
}

/**
 * Parse and validate the export query (`from`, `to`, `source`, `limit`).
 * Fail-closed: an unparseable date, a reversed range, an unknown source or a
 * limit outside 1..500 throws instead of being silently clamped or ignored.
 * Dates are strict ISO-8601 (the pilot export's rules): a bare date means the
 * whole UTC day — `from` at 00:00:00.000Z, `to` at 23:59:59.999Z.
 */
export function parseAuditExportFilter(
  query: Readonly<Record<string, string | undefined>>,
): AuditExportFilter {
  let from: string | null = null;
  let fromMs: number | null = null;
  const fromRaw = query.from?.trim();
  if (fromRaw) {
    fromMs = parseIsoInstant(fromRaw);
    if (fromMs === null) {
      throw new AuditExportFilterError('Query parameter "from" must be a valid ISO-8601 date');
    }
    from = new Date(fromMs).toISOString();
  }

  let to: string | null = null;
  let toMs: number | null = null;
  const toRaw = query.to?.trim();
  if (toRaw) {
    const parsed = parseIsoInstant(toRaw);
    if (parsed === null) {
      throw new AuditExportFilterError('Query parameter "to" must be a valid ISO-8601 date');
    }
    toMs = toRaw.length === 10 ? parsed + END_OF_DAY_OFFSET_MS : parsed;
    to = new Date(toMs).toISOString();
  }

  if (fromMs !== null && toMs !== null && fromMs > toMs) {
    throw new AuditExportFilterError('Query parameter "from" must not be after "to"');
  }

  let source: TraceRow["source"] | null = null;
  const sourceRaw = query.source?.trim();
  if (sourceRaw) {
    if (!(AUDIT_EXPORT_SOURCES as ReadonlyArray<string>).includes(sourceRaw)) {
      throw new AuditExportFilterError(
        `Query parameter "source" must be one of ${AUDIT_EXPORT_SOURCES.join(", ")}`,
      );
    }
    source = sourceRaw as TraceRow["source"];
  }

  let limit = DEFAULT_AUDIT_EXPORT_LIMIT;
  const limitRaw = query.limit?.trim();
  if (limitRaw) {
    if (!/^\d+$/.test(limitRaw)) {
      throw new AuditExportFilterError(
        `Query parameter "limit" must be an integer between 1 and ${MAX_AUDIT_EXPORT_LIMIT}`,
      );
    }
    limit = Number(limitRaw);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_AUDIT_EXPORT_LIMIT) {
      throw new AuditExportFilterError(
        `Query parameter "limit" must be an integer between 1 and ${MAX_AUDIT_EXPORT_LIMIT}`,
      );
    }
  }

  return { from, to, source, limit };
}

export interface AuditExportTrace {
  id: string;
  source: TraceRow["source"];
  traceId: string;
  entryCount: number;
  chainHead: string;
  signerFingerprint: string | null;
  valid: boolean;
  verificationReason: string | null;
  createdAt: string;
  publicKeyPem: string;
  entries: TraceEntry[];
  /** The full stored trace document, so an auditor can re-verify it offline. */
  document: Record<string, unknown>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function exportTraceFromRow(row: TraceRow): AuditExportTrace {
  let document: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(row.bundleJson);
    if (isRecord(parsed)) document = parsed;
  } catch {
    document = {};
  }
  return {
    id: row.id,
    source: row.source,
    traceId: row.traceId,
    entryCount: row.entryCount,
    chainHead: row.chainHead,
    signerFingerprint: row.signerFingerprint,
    valid: row.valid === 1,
    verificationReason: row.verificationReason,
    createdAt: row.createdAt,
    publicKeyPem: row.publicKeyPem,
    entries: parseTraceEntries(document),
    document,
  };
}

function traceTimeMs(row: TraceRow): number | null {
  const ms = Date.parse(row.createdAt);
  return Number.isFinite(ms) ? ms : null;
}

/** Chronological order (oldest first), id as the deterministic tie-break. */
function compareRows(a: TraceRow, b: TraceRow): number {
  const aMs = traceTimeMs(a);
  const bMs = traceTimeMs(b);
  if (aMs !== null && bMs !== null && aMs !== bMs) return aMs - bMs;
  if (aMs !== null && bMs === null) return -1;
  if (aMs === null && bMs !== null) return 1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

export interface SelectedAuditExportTraces {
  traces: AuditExportTrace[];
  /**
   * True when traces matching the region were left out: either more matched
   * than `filter.limit`, or the caller's scan was capped before filtering.
   */
  truncated: boolean;
}

/**
 * Apply `filter` to scanned ledger rows: source match, inclusive date range
 * on `createdAt`, chronological order, then the bounded limit. Rows whose
 * `createdAt` cannot be parsed never match a bounded range (fail-closed).
 */
export function selectAuditExportTraces(
  rows: readonly TraceRow[],
  filter: AuditExportFilter,
  options?: { scanCapped?: boolean },
): SelectedAuditExportTraces {
  const fromMs = filter.from === null ? null : Date.parse(filter.from);
  const toMs = filter.to === null ? null : Date.parse(filter.to);
  const bounded = fromMs !== null || toMs !== null;
  const filtered = rows.filter((row) => {
    if (filter.source !== null && row.source !== filter.source) return false;
    if (bounded) {
      const ms = traceTimeMs(row);
      if (ms === null) return false;
      if (fromMs !== null && ms < fromMs) return false;
      if (toMs !== null && ms > toMs) return false;
    }
    return true;
  });
  const ordered = [...filtered].sort(compareRows);
  return {
    traces: ordered.slice(0, filter.limit).map(exportTraceFromRow),
    truncated: ordered.length > filter.limit || options?.scanCapped === true,
  };
}

export interface AuditExportCounts {
  traces: number;
  valid: number;
  invalid: number;
  entries: number;
}

export interface AuditExportPolicyDigest {
  policyId: string;
  status: string;
  signerFingerprint: string | null;
  digest: string;
}

/**
 * One digest per workspace policy, sorted by policy id so the bundle is
 * deterministic. The signed manifest is preferred when present; a manifest
 * that does not parse falls back to hashing its raw text rather than failing.
 */
export interface AuditExportPolicyInput {
  id: string;
  status: string;
  signerFingerprint?: string | null;
  manifestJson?: string;
  signedManifestJson?: string | null;
}

export function computePolicyDigests(
  policies: ReadonlyArray<AuditExportPolicyInput>,
): AuditExportPolicyDigest[] {
  const digests = policies.map((policy) => {
    const raw = policy.signedManifestJson ?? policy.manifestJson ?? "";
    let digest: string;
    try {
      digest = sha256Hex(canonicalizeJcs(JSON.parse(raw) as unknown));
    } catch {
      digest = sha256Hex(raw);
    }
    return {
      policyId: policy.id,
      status: policy.status,
      signerFingerprint: policy.signerFingerprint ?? null,
      digest,
    };
  });
  digests.sort((a, b) =>
    a.policyId < b.policyId ? -1 : a.policyId > b.policyId ? 1 : a.digest < b.digest ? -1 : a.digest > b.digest ? 1 : 0,
  );
  return digests;
}

export interface AuditExportWorkspace {
  workspaceId: string;
  name: string | null;
  slug: string | null;
}

/** The digest-covered core of a bundle: everything except generatedAt/signature fields. */
export interface AuditExportCore {
  schema: typeof AUDIT_EXPORT_SCHEMA;
  workspaceId: string;
  workspace: AuditExportWorkspace;
  filter: AuditExportFilter;
  truncated: boolean;
  counts: AuditExportCounts;
  policyDigests: AuditExportPolicyDigest[];
  traces: AuditExportTrace[];
}

export interface AuditExportBundle extends AuditExportCore {
  generatedAt: string;
  bundleDigest: string;
  signatureStatus: AuditExportSignatureStatus;
  signatureAlgorithm: typeof AUDIT_EXPORT_SIGNATURE_ALGORITHM | null;
  signature: string | null;
  signerKeyFingerprint: string | null;
  publicKeyPem: string | null;
}

function countTraces(traces: readonly AuditExportTrace[]): AuditExportCounts {
  let valid = 0;
  let entries = 0;
  for (const trace of traces) {
    if (trace.valid) valid += 1;
    entries += trace.entries.length;
  }
  return { traces: traces.length, valid, invalid: traces.length - valid, entries };
}

export interface BuildAuditExportBundleInput {
  workspaceId: string;
  workspace?: { name?: string | null; slug?: string | null } | null;
  /** Ledger rows as scanned (the filter is applied inside the builder). */
  traces: readonly TraceRow[];
  filter: AuditExportFilter;
  generatedAt: string;
  policyDigests?: readonly AuditExportPolicyDigest[];
  /** True when the caller's scan stopped at a cap before filtering. */
  scanCapped?: boolean;
  /** Workspace/export Ed25519 private key (PEM). Absent = unsigned bundle. */
  privateKeyPem?: string | null;
  /** Workspace public key to record on an unsigned bundle, if known. */
  publicKeyPem?: string | null;
}

/**
 * Build the canonical bundle. `generatedAt` is recorded for humans but is
 * deliberately outside the digest, so identical ledger contents produce an
 * identical `bundleDigest` (and signature) whenever they are exported.
 */
export function buildAuditExportBundle(input: BuildAuditExportBundleInput): AuditExportBundle {
  const workspace: AuditExportWorkspace = {
    workspaceId: input.workspaceId,
    name: input.workspace?.name ?? null,
    slug: input.workspace?.slug ?? null,
  };
  const selected = selectAuditExportTraces(input.traces, input.filter, {
    scanCapped: input.scanCapped,
  });
  const policyDigests = [...(input.policyDigests ?? [])]
    .map((policy) => ({ ...policy }))
    .sort((a, b) => (a.policyId < b.policyId ? -1 : a.policyId > b.policyId ? 1 : 0));
  const core: AuditExportCore = {
    schema: AUDIT_EXPORT_SCHEMA,
    workspaceId: input.workspaceId,
    workspace,
    filter: input.filter,
    truncated: selected.truncated,
    counts: countTraces(selected.traces),
    policyDigests,
    traces: selected.traces,
  };
  const bundleDigest = sha256Hex(canonicalizeJcs(core));

  let signature: string | null = null;
  let signerKeyFingerprint: string | null = null;
  let publicKeyPem: string | null = input.publicKeyPem ?? null;
  let signatureStatus: AuditExportSignatureStatus = "unsigned-digest-only";
  if (input.privateKeyPem) {
    try {
      const derivedPublicKeyPem = createPublicKey(input.privateKeyPem).export({
        type: "spki",
        format: "pem",
      }) as string;
      signature = signCanonical({ ...core, bundleDigest }, input.privateKeyPem);
      signerKeyFingerprint = fingerprintOfPublicKey(derivedPublicKeyPem);
      publicKeyPem = derivedPublicKeyPem;
      signatureStatus = "signed";
    } catch {
      // A key that cannot sign downgrades to an honest unsigned bundle.
      signature = null;
      signerKeyFingerprint = null;
      signatureStatus = "unsigned-digest-only";
    }
  }

  return {
    ...core,
    generatedAt: input.generatedAt,
    bundleDigest,
    signatureStatus,
    signatureAlgorithm: signatureStatus === "signed" ? AUDIT_EXPORT_SIGNATURE_ALGORITHM : null,
    signature,
    signerKeyFingerprint,
    publicKeyPem,
  };
}

export interface AuditExportVerification {
  /**
   * Integrity verdict: the recomputed digest matches, the recorded counts
   * match the traces they describe, and — for a signed bundle — the signature
   * verifies. An unsigned bundle can be `valid` on digest evidence alone;
   * `signatureValid` stays false so that is never mistaken for a signature.
   */
  valid: boolean;
  digestValid: boolean;
  signatureValid: boolean;
  signatureStatus: AuditExportSignatureStatus | null;
  checkedTraces: number;
  reason?: string;
}

function rejectedAuditExport(
  reason: string,
  extra: Partial<AuditExportVerification> = {},
): AuditExportVerification {
  return {
    valid: false,
    digestValid: false,
    signatureValid: false,
    signatureStatus: null,
    checkedTraces: 0,
    reason,
    ...extra,
  };
}

function signatureStatusOf(value: unknown): AuditExportSignatureStatus | null {
  return value === "signed" || value === "unsigned-digest-only" ? value : null;
}

/**
 * Verify an exported bundle offline. `publicKeyPem` overrides the key the
 * bundle records for itself (the signed path only). Fails closed on any
 * structural problem, count mismatch, digest mismatch or bad signature.
 */
export function verifyAuditExportBundle(
  input: unknown,
  publicKeyPem?: string,
): AuditExportVerification {
  if (!isRecord(input)) return rejectedAuditExport("bundle_invalid");
  const bundle = input;

  if (bundle.schema !== AUDIT_EXPORT_SCHEMA) {
    return rejectedAuditExport(`unsupported_audit_export_schema:${String(bundle.schema)}`);
  }
  const signatureStatus = signatureStatusOf(bundle.signatureStatus);
  const traces = bundle.traces;
  if (!Array.isArray(traces)) {
    return rejectedAuditExport("bundle_traces_invalid", { signatureStatus });
  }
  if (!isRecord(bundle.workspace) || typeof bundle.workspaceId !== "string") {
    return rejectedAuditExport("bundle_workspace_invalid", {
      signatureStatus,
      checkedTraces: traces.length,
    });
  }
  if (!isRecord(bundle.filter) || typeof bundle.truncated !== "boolean" || !Array.isArray(bundle.policyDigests)) {
    return rejectedAuditExport("bundle_core_invalid", {
      signatureStatus,
      checkedTraces: traces.length,
    });
  }

  // Re-derive the counts from the traces themselves: an altered count is
  // caught even if an attacker also recomputes the digest over it.
  let validCount = 0;
  let entryCount = 0;
  for (let index = 0; index < traces.length; index += 1) {
    const trace = traces[index];
    if (!isRecord(trace) || typeof trace.valid !== "boolean" || !Array.isArray(trace.entries)) {
      return rejectedAuditExport(`trace_malformed_at_index_${index}`, {
        signatureStatus,
        checkedTraces: traces.length,
      });
    }
    if (trace.valid) validCount += 1;
    entryCount += trace.entries.length;
  }
  const expectedCounts: AuditExportCounts = {
    traces: traces.length,
    valid: validCount,
    invalid: traces.length - validCount,
    entries: entryCount,
  };
  const counts = bundle.counts;
  if (
    !isRecord(counts) ||
    counts.traces !== expectedCounts.traces ||
    counts.valid !== expectedCounts.valid ||
    counts.invalid !== expectedCounts.invalid ||
    counts.entries !== expectedCounts.entries
  ) {
    return rejectedAuditExport("counts_mismatch", {
      signatureStatus,
      checkedTraces: traces.length,
    });
  }

  const core: AuditExportCore = {
    schema: AUDIT_EXPORT_SCHEMA,
    workspaceId: bundle.workspaceId,
    workspace: bundle.workspace as unknown as AuditExportWorkspace,
    filter: bundle.filter as unknown as AuditExportFilter,
    truncated: bundle.truncated,
    counts: counts as unknown as AuditExportCounts,
    policyDigests: bundle.policyDigests as unknown as AuditExportPolicyDigest[],
    traces: traces as unknown as AuditExportTrace[],
  };
  let computedDigest: string;
  try {
    computedDigest = sha256Hex(canonicalizeJcs(core));
  } catch {
    return rejectedAuditExport("bundle_not_canonicalizable", {
      signatureStatus,
      checkedTraces: traces.length,
    });
  }
  const digestValid =
    typeof bundle.bundleDigest === "string" && safeEqual(computedDigest, bundle.bundleDigest);
  if (!digestValid) {
    return rejectedAuditExport("bundle_digest_mismatch", {
      signatureStatus,
      digestValid: false,
      checkedTraces: traces.length,
    });
  }

  if (signatureStatus === null) {
    return rejectedAuditExport("signature_status_invalid", {
      digestValid: true,
      checkedTraces: traces.length,
    });
  }

  if (signatureStatus === "unsigned-digest-only") {
    if (typeof bundle.signature === "string" && bundle.signature.length > 0) {
      return rejectedAuditExport("signature_status_mismatch", {
        signatureStatus,
        digestValid: true,
        checkedTraces: traces.length,
      });
    }
    return {
      valid: true,
      digestValid: true,
      signatureValid: false,
      signatureStatus,
      checkedTraces: traces.length,
    };
  }

  // Signed: the signature covers the canonical core plus the digest.
  if (bundle.signatureAlgorithm !== AUDIT_EXPORT_SIGNATURE_ALGORITHM) {
    return rejectedAuditExport(
      `unsupported_signature_algorithm:${String(bundle.signatureAlgorithm)}`,
      { signatureStatus, digestValid: true, checkedTraces: traces.length },
    );
  }
  if (typeof bundle.signature !== "string" || bundle.signature.length === 0) {
    return rejectedAuditExport("signature_missing", {
      signatureStatus,
      digestValid: true,
      checkedTraces: traces.length,
    });
  }
  const keyPem =
    publicKeyPem ??
    (typeof bundle.publicKeyPem === "string" && bundle.publicKeyPem.trim().length > 0
      ? bundle.publicKeyPem
      : undefined);
  if (!keyPem) {
    return rejectedAuditExport("public_key_required", {
      signatureStatus,
      digestValid: true,
      checkedTraces: traces.length,
    });
  }
  try {
    if (
      typeof bundle.signerKeyFingerprint === "string" &&
      fingerprintOfPublicKey(keyPem) !== bundle.signerKeyFingerprint
    ) {
      return rejectedAuditExport("signer_key_fingerprint_mismatch", {
        signatureStatus,
        digestValid: true,
        checkedTraces: traces.length,
      });
    }
  } catch {
    return rejectedAuditExport("public_key_invalid", {
      signatureStatus,
      digestValid: true,
      checkedTraces: traces.length,
    });
  }
  if (!verifyCanonical({ ...core, bundleDigest: computedDigest }, bundle.signature, keyPem)) {
    return rejectedAuditExport("signature_invalid", {
      signatureStatus,
      digestValid: true,
      checkedTraces: traces.length,
    });
  }
  return {
    valid: true,
    digestValid: true,
    signatureValid: true,
    signatureStatus,
    checkedTraces: traces.length,
  };
}

/**
 * NDJSON rendering: a header line carrying the digest-covered metadata (but
 * no traces), one line per trace, and a footer restating the digest so a
 * streaming reader never has to hold the whole bundle to check its length.
 */
export function auditExportToNdjson(bundle: AuditExportBundle): string {
  const header = {
    type: "header",
    schema: bundle.schema,
    workspaceId: bundle.workspaceId,
    workspace: bundle.workspace,
    generatedAt: bundle.generatedAt,
    filter: bundle.filter,
    truncated: bundle.truncated,
    counts: bundle.counts,
    policyDigests: bundle.policyDigests,
    bundleDigest: bundle.bundleDigest,
    signatureStatus: bundle.signatureStatus,
    signatureAlgorithm: bundle.signatureAlgorithm,
    signature: bundle.signature,
    signerKeyFingerprint: bundle.signerKeyFingerprint,
    publicKeyPem: bundle.publicKeyPem,
  };
  const lines = [
    JSON.stringify(header),
    ...bundle.traces.map((trace) => JSON.stringify({ type: "trace", trace })),
    JSON.stringify({
      type: "footer",
      bundleDigest: bundle.bundleDigest,
      signatureStatus: bundle.signatureStatus,
      counts: bundle.counts,
    }),
  ];
  return `${lines.join("\n")}\n`;
}
