/**
 * Benchmark hill-climb campaign in isolated git worktrees.
 *
 * Baseline and candidate measurements run in throwaway detached worktrees, so
 * the target checkout is never modified. Only a candidate whose median clears
 * the noise threshold (and whose checksum still matches) becomes a draft
 * proposal; the proposal stays `pending_approval` and is never auto-applied or
 * pushed.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { promisify } from "node:util";
import { safeEnvironment } from "../utils/env.js";
import {
  compareBenchmark,
  runBenchmarkCommand,
  type BenchmarkComparison,
  type BenchmarkSummary,
  type NoisePolicy,
  type RejectionReason,
} from "./benchmark.js";
import {
  createOptimizationDraft,
  sha256Hex,
  type OptimizationDraft,
} from "./approval.js";

const pexec = promisify(execFile);

export const HILL_CLIMB_PROPOSAL_KIND = "dirgha.optimize.hillclimb";

export interface BenchmarkCandidate {
  id: string;
  description?: string;
  /** Relative path inside the repo whose content is replaced by the candidate. */
  filePath: string;
  content: string;
}

export interface HillClimbOptions {
  repoRoot: string;
  /** Relative path of the benchmark entry script inside the repo. */
  benchmarkScript: string;
  benchmarkArgs?: string[];
  command?: string;
  candidates: BenchmarkCandidate[];
  repetitions?: number;
  noisePolicy?: NoisePolicy;
  /** Parent directory for isolated worktrees; defaults to os.tmpdir(). */
  worktreeRoot?: string;
  timeoutMs?: number;
}

export interface HillClimbCandidateResult {
  id: string;
  accepted: boolean;
  reason?: RejectionReason | "candidate_invalid";
  error?: string;
  measured: BenchmarkComparison | null;
  draftPatch?: string;
  worktreePath?: string;
}

export interface HillClimbProposal {
  kind: typeof HILL_CLIMB_PROPOSAL_KIND;
  proposalId: string;
  repoRoot: string;
  candidateId: string;
  description: string;
  baseline: BenchmarkSummary;
  candidate: BenchmarkSummary;
  comparison: BenchmarkComparison;
  draft: OptimizationDraft;
  approval: {
    required: true;
    status: "pending_approval";
    digest: string;
  };
  applied: false;
  pushed: false;
}

export interface HillClimbCampaignResult {
  status: "improved" | "no_verified_improvement";
  baseline: BenchmarkSummary | null;
  benchmarkScript: string;
  candidates: HillClimbCandidateResult[];
  rejected: Array<{
    id: string;
    reason: string;
    measured: BenchmarkComparison | null;
  }>;
  proposal?: HillClimbProposal;
  approvalRequired: boolean;
  autoApplied: false;
  pushed: false;
  worktreeRoot: string;
  error?: string;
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

async function git(args: string[], cwd: string): Promise<string> {
  const result = await pexec("git", args, { cwd, env: safeEnvironment() });
  return result.stdout;
}

/** Create a detached worktree at `HEAD` in a fresh temp directory. */
export async function createIsolatedWorktree(
  repoRoot: string,
  worktreeRoot: string,
  label: string,
): Promise<string> {
  await mkdir(worktreeRoot, { recursive: true });
  const root = await mkdtemp(join(worktreeRoot, "dirgha-optimize-"));
  const safeLabel = label.replace(/[^A-Za-z0-9_-]+/g, "-").slice(0, 32) || "candidate";
  const path = join(root, `wt-${safeLabel}`);
  await git(["worktree", "add", "--detach", "--quiet", path, "HEAD"], repoRoot);
  return path;
}

/** Remove an isolated worktree and its temp parent; best effort. */
export async function removeIsolatedWorktree(repoRoot: string, worktreePath: string): Promise<void> {
  try {
    await git(["worktree", "remove", "--force", worktreePath], repoRoot);
  } catch {
    await rm(worktreePath, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 }).catch(() => {});
    await git(["worktree", "prune"], repoRoot).catch(() => "");
  }
  const parent = dirname(worktreePath);
  await rm(parent, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 }).catch(() => {});
}

async function benchmarkInWorktree(
  worktreePath: string,
  benchmarkScript: string,
  benchmarkArgs: string[],
  repetitions: number,
  command: string | undefined,
  timeoutMs: number | undefined,
) {
  const scriptPath = resolveInside(worktreePath, benchmarkScript);
  if (!scriptPath) {
    return {
      ok: false as const,
      reason: "benchmark_failed" as const,
      error: "invalid_benchmark_script_path",
      samples: [],
    };
  }
  const args = command ? [...benchmarkArgs] : [scriptPath, ...benchmarkArgs];
  return runBenchmarkCommand({
    command: command ?? process.execPath,
    args,
    cwd: worktreePath,
    repetitions,
    timeoutMs,
  });
}

/**
 * Run a hill-climb campaign: measure the baseline once, evaluate each
 * candidate in its own isolated worktree, keep the best measured improvement
 * as a pending-approval draft proposal, and clean up all other worktrees.
 */
export async function runHillClimbCampaign(
  options: HillClimbOptions,
): Promise<HillClimbCampaignResult> {
  const repetitions = options.repetitions ?? 5;
  const benchmarkArgs = options.benchmarkArgs ?? [];
  const worktreeRoot = await mkdtemp(join(options.worktreeRoot ?? tmpdir(), "dirgha-optimize-campaign-"));
  const results: HillClimbCandidateResult[] = [];
  const rejected: HillClimbCampaignResult["rejected"] = [];
  const cleanup: string[] = [];

  let baselineWorktree: string | null = null;
  try {
    baselineWorktree = await createIsolatedWorktree(options.repoRoot, worktreeRoot, "baseline");
    cleanup.push(baselineWorktree);
    const baselineRun = await benchmarkInWorktree(
      baselineWorktree,
      options.benchmarkScript,
      benchmarkArgs,
      repetitions,
      options.command,
      options.timeoutMs,
    );
    if (!baselineRun.ok) {
      return {
        status: "no_verified_improvement",
        baseline: null,
        benchmarkScript: options.benchmarkScript,
        candidates: [],
        rejected: [],
        approvalRequired: true,
        autoApplied: false,
        pushed: false,
        worktreeRoot,
        error: `baseline_${baselineRun.reason}:${baselineRun.error}`,
      };
    }
    const baseline = baselineRun.summary;

    let best: {
      candidate: BenchmarkCandidate;
      comparison: BenchmarkComparison;
      summary: BenchmarkSummary;
      patch: string;
      worktreePath: string;
    } | null = null;

    for (const candidate of options.candidates) {
      const target = resolveInside(baselineWorktree, candidate.filePath);
      if (!target) {
        const result: HillClimbCandidateResult = {
          id: candidate.id,
          accepted: false,
          reason: "candidate_invalid",
          error: "unsafe_candidate_path",
          measured: null,
        };
        results.push(result);
        rejected.push({ id: candidate.id, reason: "candidate_invalid", measured: null });
        continue;
      }
      let worktreePath: string | null = null;
      try {
        worktreePath = await createIsolatedWorktree(options.repoRoot, worktreeRoot, candidate.id);
        const candidateTarget = resolveInside(worktreePath, candidate.filePath);
        if (!candidateTarget) {
          const result: HillClimbCandidateResult = {
            id: candidate.id,
            accepted: false,
            reason: "candidate_invalid",
            error: "unsafe_candidate_path",
            measured: null,
          };
          results.push(result);
          rejected.push({ id: candidate.id, reason: "candidate_invalid", measured: null });
          await removeIsolatedWorktree(options.repoRoot, worktreePath);
          worktreePath = null;
          continue;
        }
        await mkdir(dirname(candidateTarget), { recursive: true });
        await writeFile(candidateTarget, candidate.content, "utf8");

        const run = await benchmarkInWorktree(
          worktreePath,
          options.benchmarkScript,
          benchmarkArgs,
          repetitions,
          options.command,
          options.timeoutMs,
        );
        if (!run.ok) {
          const result: HillClimbCandidateResult = {
            id: candidate.id,
            accepted: false,
            reason: run.reason,
            error: run.error,
            measured: null,
          };
          results.push(result);
          rejected.push({ id: candidate.id, reason: run.reason, measured: null });
          await removeIsolatedWorktree(options.repoRoot, worktreePath);
          worktreePath = null;
          continue;
        }

        const comparison = compareBenchmark(baseline, run.summary, options.noisePolicy);
        if (!comparison.accepted) {
          const result: HillClimbCandidateResult = {
            id: candidate.id,
            accepted: false,
            reason: comparison.reason,
            measured: comparison,
          };
          results.push(result);
          rejected.push({
            id: candidate.id,
            reason: comparison.reason ?? "no_improvement",
            measured: comparison,
          });
          await removeIsolatedWorktree(options.repoRoot, worktreePath);
          worktreePath = null;
          continue;
        }

        const patch = await git(["diff", "--no-color", "--", candidate.filePath], worktreePath);
        if (patch.trim().length === 0) {
          const result: HillClimbCandidateResult = {
            id: candidate.id,
            accepted: false,
            reason: "candidate_invalid",
            error: "empty_patch",
            measured: comparison,
          };
          results.push(result);
          rejected.push({ id: candidate.id, reason: "candidate_invalid", measured: comparison });
          await removeIsolatedWorktree(options.repoRoot, worktreePath);
          worktreePath = null;
          continue;
        }

        const result: HillClimbCandidateResult = {
          id: candidate.id,
          accepted: true,
          measured: comparison,
          draftPatch: patch,
          worktreePath,
        };
        results.push(result);

        if (best === null || run.summary.median < best.summary.median) {
          if (best !== null) {
            await removeIsolatedWorktree(options.repoRoot, best.worktreePath);
          }
          best = {
            candidate,
            comparison,
            summary: run.summary,
            patch,
            worktreePath,
          };
        } else {
          await removeIsolatedWorktree(options.repoRoot, worktreePath);
          worktreePath = null;
        }
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        const result: HillClimbCandidateResult = {
          id: candidate.id,
          accepted: false,
          reason: "candidate_invalid",
          error: detail.slice(0, 200),
          measured: null,
        };
        results.push(result);
        rejected.push({ id: candidate.id, reason: "candidate_invalid", measured: null });
        if (worktreePath !== null) {
          await removeIsolatedWorktree(options.repoRoot, worktreePath);
          worktreePath = null;
        }
      }
    }

    // Remove baseline and any non-best worktrees before returning.
    for (const path of cleanup) {
      await removeIsolatedWorktree(options.repoRoot, path);
    }
    cleanup.length = 0;
    if (best === null) {
      return {
        status: "no_verified_improvement",
        baseline,
        benchmarkScript: options.benchmarkScript,
        candidates: results,
        rejected,
        approvalRequired: true,
        autoApplied: false,
        pushed: false,
        worktreeRoot,
      };
    }

    const proposalId = `opt-${sha256Hex(
      JSON.stringify({
        candidateId: best.candidate.id,
        filePath: best.candidate.filePath,
        patch: best.patch,
        baseline: baseline.median,
        candidate: best.summary.median,
      }),
    ).slice(0, 12)}`;
    const draft = createOptimizationDraft({
      draftId: `bench-${proposalId}`,
      title: `Benchmark hill-climb: ${best.candidate.description ?? best.candidate.id}`,
      filename: best.candidate.filePath,
      patch: best.patch,
      notes: [
        best.comparison.summary,
        "Draft staged in an isolated worktree; requires explicit approval.",
        "Applying a draft never pushes, tags, or publishes.",
      ],
    });
    const proposal: HillClimbProposal = {
      kind: HILL_CLIMB_PROPOSAL_KIND,
      proposalId,
      repoRoot: options.repoRoot,
      candidateId: best.candidate.id,
      description: best.candidate.description ?? best.candidate.id,
      baseline,
      candidate: best.summary,
      comparison: best.comparison,
      draft,
      approval: {
        required: true,
        status: "pending_approval",
        digest: draft.digest,
      },
      applied: false,
      pushed: false,
    };

    return {
      status: "improved",
      baseline,
      benchmarkScript: options.benchmarkScript,
      candidates: results,
      rejected,
      proposal,
      approvalRequired: true,
      autoApplied: false,
      pushed: false,
      worktreeRoot,
    };
  } finally {
    for (const path of cleanup) {
      await removeIsolatedWorktree(options.repoRoot, path).catch(() => {});
    }
  }
}

/** Remove the campaign temp directory and any retained proposal worktree. */
export async function disposeHillClimbCampaign(
  result: HillClimbCampaignResult,
  repoRoot: string,
): Promise<void> {
  const kept = result.candidates.find((c) => c.id === result.proposal?.candidateId && c.worktreePath);
  if (kept?.worktreePath) {
    await removeIsolatedWorktree(repoRoot, kept.worktreePath).catch(() => {});
  }
  await rm(result.worktreeRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 }).catch(() => {});
}
