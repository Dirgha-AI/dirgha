/**
 * Approval-gated optimization drafts.
 *
 * Every optimizer loop (benchmark hill-climb, DB migration audit, infra
 * right-sizing) emits an `OptimizationDraft` with `status: "pending_approval"`.
 * Nothing is written to a target checkout until a matching explicit approval
 * decision is supplied. Applying a draft never pushes, tags, or publishes.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { promisify } from "node:util";
import { safeEnvironment } from "../utils/env.js";

const pexec = promisify(execFile);

export const OPTIMIZATION_DRAFT_KIND = "dirgha.optimize.draft";
export const OPTIMIZATION_APPROVAL_KIND = "dirgha.optimize.approval";

export interface OptimizationDraft {
  kind: typeof OPTIMIZATION_DRAFT_KIND;
  draftId: string;
  title: string;
  filename: string;
  /** Unified diff to apply with `git apply` (infra and benchmark drafts). */
  patch?: string;
  /** New file content to write (DB migration drafts). */
  content?: string;
  approvalRequired: true;
  status: "pending_approval";
  applied: false;
  pushed: false;
  notes: string[];
  digest: string;
}

export interface DraftInput {
  draftId: string;
  title: string;
  filename: string;
  patch?: string;
  content?: string;
  notes?: string[];
}

export interface ApprovalDecision {
  kind: typeof OPTIMIZATION_APPROVAL_KIND;
  digest: string;
  decision: "approved" | "rejected";
  approvedBy: string;
  decidedAt: string;
  reason?: string;
}

export interface CreateDecisionInput {
  decision: "approved" | "rejected";
  approvedBy: string;
  reason?: string;
  decidedAt?: string;
}

export interface ApplyDraftResult {
  applied: boolean;
  pushed: false;
  target?: string;
  error?:
    | "approval_required"
    | "approval_mismatch"
    | "invalid_draft"
    | "apply_failed";
  detail?: string;
}

export function sha256Hex(input: string): string {
  return createHash("sha256").update(input, "utf8").digest("hex");
}

function draftDigest(fields: {
  draftId: string;
  title: string;
  filename: string;
  patch: string | null;
  content: string | null;
  notes: string[];
}): string {
  return sha256Hex(
    JSON.stringify({
      draftId: fields.draftId,
      title: fields.title,
      filename: fields.filename,
      patch: fields.patch,
      content: fields.content,
      notes: fields.notes,
    }),
  );
}

/** Create a deterministic draft whose digest binds its payload. */
export function createOptimizationDraft(input: DraftInput): OptimizationDraft {
  const notes = [...(input.notes ?? [])];
  const patch = input.patch;
  const content = input.content;
  const digest = draftDigest({
    draftId: input.draftId,
    title: input.title,
    filename: input.filename,
    patch: patch ?? null,
    content: content ?? null,
    notes,
  });
  const draft: OptimizationDraft = {
    kind: OPTIMIZATION_DRAFT_KIND,
    draftId: input.draftId,
    title: input.title,
    filename: input.filename,
    approvalRequired: true,
    status: "pending_approval",
    applied: false,
    pushed: false,
    notes,
    digest,
  };
  if (patch !== undefined) draft.patch = patch;
  if (content !== undefined) draft.content = content;
  return draft;
}

/** Recompute the digest from a draft payload to detect tampering. */
export function verifyDraftDigest(draft: OptimizationDraft): boolean {
  if (draft.kind !== OPTIMIZATION_DRAFT_KIND) return false;
  const expected = draftDigest({
    draftId: draft.draftId,
    title: draft.title,
    filename: draft.filename,
    patch: draft.patch ?? null,
    content: draft.content ?? null,
    notes: draft.notes,
  });
  return expected === draft.digest;
}

/** Build an explicit approval decision bound to one draft digest. */
export function createApprovalDecision(
  draft: Pick<OptimizationDraft, "digest">,
  input: CreateDecisionInput,
): ApprovalDecision {
  const decision: ApprovalDecision = {
    kind: OPTIMIZATION_APPROVAL_KIND,
    digest: draft.digest,
    decision: input.decision,
    approvedBy: input.approvedBy.trim(),
    decidedAt: input.decidedAt ?? new Date().toISOString(),
  };
  if (input.reason !== undefined) decision.reason = input.reason;
  return decision;
}

function isSafeRelativePath(value: string): boolean {
  if (typeof value !== "string" || value.length === 0 || value.length > 240) return false;
  if (value.includes("\0") || value.includes("\\")) return false;
  if (value.startsWith("/") || isAbsolute(value)) return false;
  const segments = value.split("/");
  if (segments.length > 8) return false;
  return segments.every(
    (segment) =>
      segment.length > 0 &&
      segment !== "." &&
      segment !== ".." &&
      !/^[A-Za-z]:/.test(segment),
  );
}

function resolveInside(root: string, relativePath: string): string | null {
  if (!isSafeRelativePath(relativePath)) return null;
  const rootResolved = resolve(root);
  const full = resolve(rootResolved, relativePath);
  const rel = relative(rootResolved, full);
  if (rel === "" || rel === ".." || rel.startsWith("..\\") || rel.startsWith("../") || isAbsolute(rel)) {
    return null;
  }
  return full;
}

/**
 * Apply an approved draft to a target checkout.
 *
 * Fails closed: without a matching approved decision bound to the draft
 * digest, nothing is written. Applying a patch runs `git apply` in the target
 * directory; applying content writes a single safe relative file. The function
 * never invokes git push, tag, or publish.
 */
export async function applyApprovedDraft(
  draft: OptimizationDraft,
  decision: ApprovalDecision | undefined | null,
  options: { targetRoot: string },
): Promise<ApplyDraftResult> {
  if (!decision || decision.kind !== OPTIMIZATION_APPROVAL_KIND || decision.decision !== "approved") {
    return { applied: false, pushed: false, error: "approval_required" };
  }
  if (decision.approvedBy.trim().length === 0) {
    return { applied: false, pushed: false, error: "approval_required" };
  }
  if (!verifyDraftDigest(draft)) {
    return { applied: false, pushed: false, error: "invalid_draft" };
  }
  if (decision.digest !== draft.digest) {
    return { applied: false, pushed: false, error: "approval_mismatch" };
  }

  const root = options.targetRoot;
  if (draft.patch !== undefined) {
    if (draft.patch.trim().length === 0) {
      return { applied: false, pushed: false, error: "invalid_draft", detail: "empty_patch" };
    }
    if (/(^|\n)(---|\+\+\+) [ab]\/.*\.\.\//.test(draft.patch) || draft.patch.includes("/../")) {
      return { applied: false, pushed: false, error: "invalid_draft", detail: "unsafe_patch_path" };
    }
    let tempDir: string | null = null;
    try {
      tempDir = await mkdtemp(join(tmpdir(), "dirgha-opt-apply-"));
      const patchPath = join(tempDir, "draft.patch");
      await writeFile(patchPath, draft.patch, "utf8");
      await pexec("git", ["apply", "--whitespace=nowarn", patchPath], {
        cwd: root,
        env: safeEnvironment(),
      });
      return { applied: true, pushed: false, target: root };
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      return { applied: false, pushed: false, error: "apply_failed", detail: detail.slice(0, 300) };
    } finally {
      if (tempDir !== null) {
        await rm(tempDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 }).catch(() => {});
      }
    }
  }

  if (draft.content !== undefined) {
    const target = resolveInside(root, draft.filename);
    if (!target) {
      return { applied: false, pushed: false, error: "invalid_draft", detail: "unsafe_filename" };
    }
    try {
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, draft.content, "utf8");
      return { applied: true, pushed: false, target };
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      return { applied: false, pushed: false, error: "apply_failed", detail: detail.slice(0, 300) };
    }
  }

  return { applied: false, pushed: false, error: "invalid_draft", detail: "no_payload" };
}
