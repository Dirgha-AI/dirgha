/**
 * Run records: the shape a teammate reads and an agent re-verifies.
 *
 * A stored record keeps the trace bundle exactly as it was signed, and every
 * read re-runs the same verifier `POST /api/v1/traces/verify` uses. The stored
 * ingest verdict is therefore never reported as the current one: the response
 * says what the verifier says now.
 */

import { isRecord } from "../http/context.ts";
import { canonicalizeJcs } from "../lib/crypto.ts";
import type { RunArtifact, RunCommentRow, RunRecordRow, RunVerdict, RunVerdictStatus } from "../types.ts";
import { verifyTraceBundle, type TraceVerification } from "../traces/verify.ts";

export const VERDICT_STATUSES: readonly RunVerdictStatus[] = ["pass", "fail", "skip", "blocked"];

export interface RunCounts {
  total: number;
  pass: number;
  fail: number;
  skip: number;
  blocked: number;
}

export interface RunTraceView {
  document: Record<string, unknown> | null;
  publicKeyPem: string | null;
  verification: TraceVerification | null;
}

export interface RunCommentView {
  id: string;
  runId: string;
  targetKind: "run" | "entry";
  targetId: string | null;
  replyTo: string | null;
  body: string;
  authorUserId: string;
  authorEmail: string;
  createdAt: string;
  resolvedAt: string | null;
  resolvedBy: string | null;
}

export interface RunRecordView {
  id: string;
  workspaceId: string;
  title: string;
  verdicts: RunVerdict[];
  counts: RunCounts;
  outcome: "pass" | "fail";
  artifacts: RunArtifact[];
  transcript: string | null;
  createdBy: string;
  createdAt: string;
  trace?: RunTraceView;
  comments?: RunCommentView[];
}

function parseJson(json: string | null): unknown {
  if (!json) return null;
  try {
    return JSON.parse(json) as unknown;
  } catch {
    return null;
  }
}

export function parseVerdicts(json: string): RunVerdict[] {
  const parsed = parseJson(json);
  if (!Array.isArray(parsed)) return [];
  return parsed.filter(isRecord).map((entry) => ({
    id: typeof entry.id === "string" ? entry.id : "",
    status: (VERDICT_STATUSES as readonly string[]).includes(String(entry.status))
      ? (entry.status as RunVerdictStatus)
      : "blocked",
    detail: typeof entry.detail === "string" ? entry.detail : null,
  }));
}

export function parseArtifacts(json: string): RunArtifact[] {
  const parsed = parseJson(json);
  if (!Array.isArray(parsed)) return [];
  return parsed.filter(isRecord).map((entry) => ({
    name: typeof entry.name === "string" ? entry.name : "",
    path: typeof entry.path === "string" ? entry.path : null,
  }));
}

export function countVerdicts(verdicts: RunVerdict[]): RunCounts {
  const counts: RunCounts = { total: verdicts.length, pass: 0, fail: 0, skip: 0, blocked: 0 };
  for (const verdict of verdicts) counts[verdict.status] += 1;
  return counts;
}

/** A record passes only when nothing failed and nothing was left unverified. */
export function outcomeOf(counts: RunCounts): "pass" | "fail" {
  return counts.fail === 0 && counts.blocked === 0 ? "pass" : "fail";
}

export function traceViewOf(row: RunRecordRow): RunTraceView | null {
  if (!row.traceBundleJson) return null;
  const parsed = parseJson(row.traceBundleJson);
  if (!isRecord(parsed)) {
    return {
      document: null,
      publicKeyPem: row.tracePublicKeyPem,
      verification: {
        valid: false,
        chainValid: false,
        signatureValid: false,
        checkedCount: 0,
        reason: "trace_document_invalid",
      },
    };
  }
  return {
    document: parsed,
    publicKeyPem: row.tracePublicKeyPem,
    verification: verifyTraceBundle(parsed, row.tracePublicKeyPem ?? undefined),
  };
}

/** Entry `seq` values in a trace, used to validate a comment's target. */
export function traceEntrySeq(document: Record<string, unknown> | null): Set<string> {
  const seqs = new Set<string>();
  if (!document || !Array.isArray(document.entries)) return seqs;
  for (const entry of document.entries) {
    if (isRecord(entry) && typeof entry.seq === "number") seqs.add(String(entry.seq));
  }
  return seqs;
}

export function commentView(row: RunCommentRow, authorEmail: string): RunCommentView {
  return {
    id: row.id,
    runId: row.runId,
    targetKind: row.targetKind,
    targetId: row.targetId,
    replyTo: row.replyTo,
    body: row.body,
    authorUserId: row.authorUserId,
    authorEmail,
    createdAt: row.createdAt,
    resolvedAt: row.resolvedAt,
    resolvedBy: row.resolvedBy,
  };
}

export interface RunViewOptions {
  /** Include the signed bundle itself; lists omit it to stay small. */
  includeDocument?: boolean;
  comments?: RunCommentView[];
}

export function runView(row: RunRecordRow, options: RunViewOptions = {}): RunRecordView {
  const verdicts = parseVerdicts(row.verdictsJson);
  const counts = countVerdicts(verdicts);
  const trace = traceViewOf(row);
  const view: RunRecordView = {
    id: row.id,
    workspaceId: row.workspaceId,
    title: row.title,
    verdicts,
    counts,
    outcome: outcomeOf(counts),
    artifacts: parseArtifacts(row.artifactsJson),
    transcript: row.transcript,
    createdBy: row.createdBy,
    createdAt: row.createdAt,
  };
  if (trace) {
    view.trace = options.includeDocument === false ? { ...trace, document: null } : trace;
  }
  if (options.comments) view.comments = options.comments;
  return view;
}

/** JSON stored for a submitted verdict list, normalised to the contract shape. */
export function verdictsJsonOf(verdicts: RunVerdict[]): string {
  return canonicalizeJcs(verdicts.map((verdict) => ({ id: verdict.id, status: verdict.status, detail: verdict.detail })));
}

export function artifactsJsonOf(artifacts: RunArtifact[]): string {
  return canonicalizeJcs(artifacts.map((artifact) => ({ name: artifact.name, path: artifact.path })));
}

/**
 * Redacted share view: no transcript, no artifact paths, no comments. The
 * signed trace stays byte-for-byte because each entry hash covers its detail.
 */
export function redactedRunView(row: RunRecordRow): Omit<RunRecordView, "workspaceId"> {
  const { workspaceId: _workspaceId, ...rest } = runView(row);
  return {
    ...rest,
    transcript: null,
    artifacts: rest.artifacts.map((artifact) => ({ name: artifact.name, path: null })),
  };
}

/** Unredacted share view: the record without workspace metadata. */
export function sharedRunView(row: RunRecordRow): Omit<RunRecordView, "workspaceId"> {
  const { workspaceId: _workspaceId, ...rest } = runView(row);
  return rest;
}
