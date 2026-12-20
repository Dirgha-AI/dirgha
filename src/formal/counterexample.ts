/**
 * Counterexample flow and approval-gated draft fix artifacts.
 *
 * Given a failing fixture (a finite state model with a reachable forbidden
 * state, or a fixture-provided counterexample), this produces a structured
 * counterexample artifact plus a draft fix patch generated inside an isolated
 * git worktree. Nothing is committed or pushed automatically, and the patch
 * only applies to a repository after an explicit approval record matches the
 * artifact target and patch digest.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { safeEnvironment } from "../utils/env.js";
import {
  FORMAL_COUNTEREXAMPLE_KIND,
  FORMAL_FIX_APPROVAL_TOOL,
  type FormalApplyResult,
  type FormalCounterexampleArtifact,
  type FormalDraftFix,
  type FormalFixApproval,
  type FormalStatus,
  type FormalTaskSpec,
} from "./types.js";

const pexec = promisify(execFile);

export interface EvaluatePropertyResult {
  status: FormalStatus;
  method: FormalCounterexampleArtifact["method"];
  reason: string;
  counterexample?: FormalCounterexampleArtifact["counterexample"];
}

interface ModelBfsResult {
  trace?: string[];
  state?: string;
  explored: number;
}

function evaluateFiniteModel(spec: FormalTaskSpec): ModelBfsResult | undefined {
  const model = spec.model;
  if (!model) return undefined;
  const forbidden = new Set(model.forbiddenStates ?? []);
  const outgoing = new Map<string, Array<{ to: string; label?: string }>>();
  for (const transition of model.transitions) {
    const list = outgoing.get(transition.from) ?? [];
    list.push({ to: transition.to, ...(transition.label ? { label: transition.label } : {}) });
    outgoing.set(transition.from, list);
  }
  const visited = new Set<string>([model.initial]);
  const queue: Array<{ state: string; trace: string[] }> = [
    { state: model.initial, trace: [model.initial] },
  ];
  let explored = 0;
  while (queue.length > 0) {
    const current = queue.shift()!;
    explored += 1;
    if (forbidden.has(current.state)) {
      return { trace: current.trace, state: current.state, explored };
    }
    for (const next of outgoing.get(current.state) ?? []) {
      if (visited.has(next.to)) continue;
      visited.add(next.to);
      const step = next.label
        ? `${current.state} --${next.label}--> ${next.to}`
        : `${current.state} -> ${next.to}`;
      queue.push({ state: next.to, trace: [...current.trace, step] });
    }
  }
  return { explored };
}

/** Deterministic property evaluation for counterexample fixtures. */
export function evaluateFormalSpec(spec: FormalTaskSpec): EvaluatePropertyResult {
  if (spec.counterexample) {
    const fixture = spec.counterexample;
    return {
      status: "unverified",
      method: "fixture_counterexample",
      reason: "fixture-provided counterexample violates the property",
      counterexample: {
        summary: fixture.summary,
        violatedProperty:
          fixture.violatedProperty ??
          `${spec.property.kind}:${spec.property.name}`,
        trace: [...fixture.trace],
        ...(fixture.expected ? { expected: fixture.expected } : {}),
        ...(fixture.actual ? { actual: fixture.actual } : {}),
      },
    };
  }
  if (spec.model) {
    const result = evaluateFiniteModel(spec);
    if (!result) return { status: "unavailable", method: "none", reason: "no model" };
    if (result.trace && result.state) {
      const summary = `reachable forbidden state "${result.state}"`;
      return {
        status: "unverified",
        method: "model_check",
        reason: `finite model check found a counterexample: ${summary}`,
        counterexample: {
          summary,
          violatedProperty: `${spec.property.kind}:${spec.property.name}`,
          trace: result.trace,
          expected: `states outside forbidden set [${(spec.model.forbiddenStates ?? []).join(", ")}]`,
          actual: `state "${result.state}" is reachable`,
        },
      };
    }
    return {
      status: "verified",
      method: "model_check",
      reason: `finite model check explored ${result.explored} reachable states and found no forbidden state`,
    };
  }
  return {
    status: "unavailable",
    method: "none",
    reason: "spec provides neither a finite model nor a fixture counterexample",
  };
}

function isInside(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

async function git(args: string[], cwd: string, timeout = 30_000): Promise<string> {
  const { stdout } = await pexec("git", args, {
    cwd,
    env: safeEnvironment(),
    timeout,
    maxBuffer: 8 * 1024 * 1024,
  });
  return stdout;
}

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

async function applyFixInsideWorktree(
  spec: FormalTaskSpec,
  worktreePath: string,
): Promise<void> {
  const fix = spec.fix;
  if (!fix) throw new Error("spec has no fix");
  if (fix.files) {
    for (const [relPath, content] of Object.entries(fix.files)) {
      if (isAbsolute(relPath)) {
        throw new Error(`fix path must be relative: ${relPath}`);
      }
      const target = resolve(worktreePath, relPath);
      if (!isInside(worktreePath, target) || target === resolve(worktreePath)) {
        throw new Error(`fix path escapes isolated worktree: ${relPath}`);
      }
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, content, "utf8");
    }
  }
  if (fix.patch && fix.patch.trim().length > 0) {
    const patchDir = await mkdtemp(join(tmpdir(), "dirgha-formal-patch-"));
    const patchPath = join(patchDir, "fix.patch");
    try {
      await writeFile(patchPath, fix.patch, "utf8");
      await git(["apply", "--whitespace=nowarn", patchPath], worktreePath);
    } finally {
      await rm(patchDir, { recursive: true, force: true }).catch(() => {});
    }
  }
}

export interface DraftFixOptions {
  repo?: string;
  keepWorktree?: boolean;
}

async function buildDraftFix(
  spec: FormalTaskSpec,
  options: DraftFixOptions,
): Promise<FormalDraftFix> {
  const approvalBase: FormalDraftFix["approval"] = {
    required: true,
    status: "pending",
    tool: FORMAL_FIX_APPROVAL_TOOL,
    target: `formal:${spec.id}:pending`,
  };
  if (!spec.fix) {
    return {
      status: "unavailable",
      reason: "spec does not include a fix (files or patch)",
      approval: approvalBase,
      autoPushed: false,
    };
  }
  const repoInput = resolve(options.repo ?? process.cwd());
  let repoRoot: string;
  let baseCommit: string;
  try {
    repoRoot = (await git(["rev-parse", "--show-toplevel"], repoInput)).trim();
    baseCommit = (await git(["rev-parse", "HEAD"], repoRoot)).trim();
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return {
      status: "unavailable",
      reason: `isolated worktree unavailable: not a git repository with a HEAD commit (${detail.split("\n")[0]})`,
      approval: approvalBase,
      autoPushed: false,
    };
  }

  const worktreePath = join(tmpdir(), `dirgha-formal-wt-${randomUUID()}`);
  let worktreeCreated = false;
  try {
    await git(["worktree", "add", "--detach", worktreePath, "HEAD"], repoRoot);
    worktreeCreated = true;
    await applyFixInsideWorktree(spec, worktreePath);
    await git(["add", "-A"], worktreePath);
    const patch = await git(["diff", "--cached", "--no-color", "--binary"], worktreePath);
    if (patch.trim().length === 0) {
      return {
        status: "unavailable",
        reason: "fix produced no changes in the isolated worktree",
        approval: approvalBase,
        autoPushed: false,
      };
    }
    const patchSha256 = sha256(patch);
    const target = `formal:${spec.id}:${patchSha256.slice(0, 16)}`;
    let removed = false;
    let keptPath: string | undefined;
    if (options.keepWorktree) {
      keptPath = worktreePath;
    } else {
      await git(["worktree", "remove", "--force", worktreePath], repoRoot).catch(() => {});
      await rm(worktreePath, { recursive: true, force: true }).catch(() => {});
      await git(["worktree", "prune"], repoRoot).catch(() => {});
      removed = true;
    }
    return {
      status: "draft",
      summary: spec.fix.summary,
      patch,
      patchSha256,
      baseCommit,
      worktree: {
        isolated: true,
        ...(keptPath ? { path: keptPath } : {}),
        removed,
      },
      approval: {
        required: true,
        status: "pending",
        tool: FORMAL_FIX_APPROVAL_TOOL,
        target,
      },
      autoPushed: false,
    };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return {
      status: "unavailable",
      reason: `draft fix failed in isolated worktree: ${detail.split("\n")[0]}`,
      approval: approvalBase,
      autoPushed: false,
    };
  } finally {
    if (worktreeCreated && !options.keepWorktree) {
      await rm(worktreePath, { recursive: true, force: true }).catch(() => {});
    }
  }
}

export interface RunCounterexampleOptions extends DraftFixOptions {
  now?: () => string;
}

/**
 * Evaluate a spec for a counterexample and draft an approval-gated fix patch
 * inside an isolated git worktree. Never commits, pushes or mutates the
 * source repository working tree.
 */
export async function runFormalCounterexample(
  spec: FormalTaskSpec,
  options: RunCounterexampleOptions = {},
): Promise<FormalCounterexampleArtifact> {
  const evaluation = evaluateFormalSpec(spec);
  const draftFix =
    evaluation.status === "unverified"
      ? await buildDraftFix(spec, options)
      : undefined;
  const now = options.now ?? (() => new Date().toISOString());
  return {
    kind: FORMAL_COUNTEREXAMPLE_KIND,
    taskId: spec.id,
    property: spec.property,
    status: evaluation.status,
    verified: evaluation.status === "verified",
    method: evaluation.method,
    reason: evaluation.reason,
    ...(evaluation.counterexample ? { counterexample: evaluation.counterexample } : {}),
    ...(draftFix ? { draftFix } : {}),
    generatedAt: now(),
  };
}

export interface ApplyFormalFixOptions {
  repo?: string;
}

/**
 * Apply a draft fix patch to a repository working tree only when the supplied
 * approval is explicitly approved and binds this tool, target and patch
 * digest. Never commits or pushes.
 */
export async function applyFormalFix(
  artifact: FormalCounterexampleArtifact,
  approval: FormalFixApproval | undefined | null,
  options: ApplyFormalFixOptions = {},
): Promise<FormalApplyResult> {
  if (!artifact || artifact.kind !== FORMAL_COUNTEREXAMPLE_KIND) {
    return { applied: false, autoPushed: false, error: "invalid_artifact" };
  }
  const draft = artifact.draftFix;
  if (!draft || draft.status !== "draft" || !draft.patch) {
    return { applied: false, autoPushed: false, error: "no_draft_fix" };
  }
  if (!approval || approval.status !== "approved") {
    return {
      applied: false,
      target: draft.approval.target,
      autoPushed: false,
      error: "approval_required",
    };
  }
  if (approval.tool !== FORMAL_FIX_APPROVAL_TOOL) {
    return {
      applied: false,
      target: draft.approval.target,
      autoPushed: false,
      error: "approval_tool_mismatch",
    };
  }
  if (approval.target !== draft.approval.target) {
    return {
      applied: false,
      target: draft.approval.target,
      autoPushed: false,
      error: "approval_target_mismatch",
    };
  }
  if (draft.patchSha256 && sha256(draft.patch) !== draft.patchSha256) {
    return {
      applied: false,
      target: draft.approval.target,
      autoPushed: false,
      error: "patch_digest_mismatch",
    };
  }
  const repoInput = resolve(options.repo ?? process.cwd());
  const patchDir = await mkdtemp(join(tmpdir(), "dirgha-formal-apply-"));
  const patchPath = join(patchDir, "fix.patch");
  try {
    await git(["rev-parse", "--show-toplevel"], repoInput);
    await writeFile(patchPath, draft.patch, "utf8");
    await git(["apply", "--check", "--whitespace=nowarn", patchPath], repoInput);
    await git(["apply", "--whitespace=nowarn", patchPath], repoInput);
    return {
      applied: true,
      target: draft.approval.target,
      ...(approval.approvalId ? { approvalId: approval.approvalId } : {}),
      autoPushed: false,
    };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return {
      applied: false,
      target: draft.approval.target,
      autoPushed: false,
      error: "patch_apply_failed",
      detail: detail.split("\n")[0],
    };
  } finally {
    await rm(patchDir, { recursive: true, force: true }).catch(() => {});
  }
}
