/**
 * Worktree arena: run the same task in N isolated child workspaces, collect
 * each candidate's result and diff, pick a winner deterministically from a
 * caller-provided rubric/score, and apply the winner to the parent only via
 * an explicit approval call.
 *
 * The parent worktree is never touched while candidates run. Loser
 * workspaces are cleaned up once the winner is selected; the winner stays
 * available until `applyWinner({ approved: true })` or `cleanup()`.
 */

import { applyBack } from "../fleet/apply-back.js";
import type { ApplyResult, ApplyStrategy } from "../fleet/types.js";
import type {
  IsolatedChildHandle,
  IsolatedChildReport,
  IsolatedSubagentRequest,
  IsolatedSubagentRuntime,
} from "./isolation.js";
import {
  collectWorkspaceDiff,
  type IsolatedWorkspace,
} from "./workspace.js";

export interface ArenaVariant {
  id: string;
  /** Optional prompt override; defaults to the shared task. */
  prompt?: string;
  system?: string;
  model?: string;
  maxTurns?: number;
}

export type ArenaVariantInput = string | ArenaVariant;

export interface ArenaCandidate {
  id: string;
  variant: ArenaVariant;
  report: IsolatedChildReport;
  workspace: IsolatedWorkspace;
  diff: string;
  changedFiles: string[];
  score: number;
}

export interface ArenaOptions {
  runtime: IsolatedSubagentRuntime;
  /** Task given to every candidate (unless a variant overrides prompt). */
  task: string;
  variants: ArenaVariantInput[];
  /**
   * Rubric/score function. Higher wins. May be async. Default: completed
   * candidates with a non-empty diff score 1000 + changed file count,
   * completed empty-diff score 1, failed/cancelled score 0.
   */
  score?: (candidate: ArenaCandidate) => number | Promise<number>;
  /** Extra request fields forwarded to every child. */
  request?: Partial<IsolatedSubagentRequest>;
  /** Cancel signal for the whole arena run. */
  signal?: AbortSignal;
}

export interface ArenaApplyOptions {
  /** Must be exactly true; opt-in gate for touching the parent worktree. */
  approved: boolean;
  strategy?: ApplyStrategy;
  message?: string;
  /** Clean up the winner workspace after a successful apply (default true). */
  cleanupWinner?: boolean;
}

export interface ArenaApplyOutcome {
  applied: boolean;
  reason?: string;
  result?: ApplyResult;
}

export interface ArenaResult {
  task: string;
  candidates: ArenaCandidate[];
  winner: ArenaCandidate | null;
  reason: string;
  /** Workspace ids whose directories were removed after selection. */
  losersCleaned: string[];
  /** Explicit, approval-gated apply to the parent worktree. */
  applyWinner(options: ArenaApplyOptions): Promise<ArenaApplyOutcome>;
  /** Remove all remaining candidate workspaces (winner included). */
  cleanup(): Promise<void>;
  /** Remove loser workspaces only (idempotent). */
  cleanupLosers(): Promise<void>;
}

function normalizeVariant(input: ArenaVariantInput, index: number): ArenaVariant {
  if (typeof input === "string") {
    return { id: input.trim() || `variant-${index + 1}` };
  }
  const id = input.id.trim() || `variant-${index + 1}`;
  return { ...input, id };
}

function defaultScore(candidate: ArenaCandidate): number {
  if (candidate.report.status !== "completed") return 0;
  if (!candidate.diff.trim()) return 1;
  return 1000 + candidate.changedFiles.length;
}

/**
 * Select a winner deterministically: highest score, then earliest variant
 * order, then lexicographic id. Candidates that did not complete are
 * ineligible unless every candidate failed (then winner is null).
 */
export function selectArenaWinner(
  candidates: ArenaCandidate[],
): ArenaCandidate | null {
  const eligible = candidates.filter((c) => c.report.status === "completed");
  if (eligible.length === 0) return null;
  const order = new Map(candidates.map((c, i) => [c.id, i]));
  return [...eligible].sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    const ai = order.get(a.id) ?? Number.MAX_SAFE_INTEGER;
    const bi = order.get(b.id) ?? Number.MAX_SAFE_INTEGER;
    if (ai !== bi) return ai - bi;
    return a.id.localeCompare(b.id);
  })[0]!;
}

export async function runArena(opts: ArenaOptions): Promise<ArenaResult> {
  if (!Array.isArray(opts.variants) || opts.variants.length === 0) {
    throw new Error("runArena requires at least one variant");
  }
  const variants = opts.variants.map(normalizeVariant);
  const ids = new Set<string>();
  for (const v of variants) {
    if (ids.has(v.id)) throw new Error(`duplicate arena variant id: ${v.id}`);
    ids.add(v.id);
  }

  const handles: IsolatedChildHandle[] = [];
  try {
    for (let i = 0; i < variants.length; i++) {
      const variant = variants[i]!;
      handles.push(
        await opts.runtime.spawn({
          ...opts.request,
          prompt: variant.prompt ?? opts.task,
          system: variant.system ?? opts.request?.system,
          model: variant.model ?? opts.request?.model,
          maxTurns: variant.maxTurns ?? opts.request?.maxTurns,
          retainWorkspace: true,
        }),
      );
    }
  } catch (err) {
    for (const h of handles) h.cancel("arena_spawn_failed");
    await Promise.allSettled(handles.map((h) => h.report));
    throw err;
  }

  const cancelArena = () => {
    for (const h of handles) h.cancel("arena_cancelled");
  };
  if (opts.signal) {
    if (opts.signal.aborted) cancelArena();
    else opts.signal.addEventListener("abort", cancelArena, { once: true });
  }

  let result: ArenaResult | undefined;
  try {
    const reports = await Promise.all(handles.map((h) => h.report));
    const candidates: ArenaCandidate[] = [];
    for (let i = 0; i < variants.length; i++) {
      const variant = variants[i]!;
      const handle = handles[i]!;
      const report = reports[i]!;
      const workspace = handle.workspace!;
      let diff = "";
      let changedFiles: string[] = [];
      if (report.status === "completed") {
        try {
          const captured = await collectWorkspaceDiff(workspace);
          diff = captured.diff;
          changedFiles = captured.changedFiles;
        } catch {
          /* non-git or already removed: empty diff */
        }
      }
      const candidate: ArenaCandidate = {
        id: variant.id,
        variant,
        report,
        workspace,
        diff,
        changedFiles,
        score: 0,
      };
      candidates.push(candidate);
    }

    const scorer = opts.score ?? defaultScore;
    for (const candidate of candidates) {
      const raw = await scorer(candidate);
      candidate.score = Number.isFinite(raw) ? raw : 0;
    }

    const winner = selectArenaWinner(candidates);
    const losers = candidates.filter((c) => c !== winner);
    const cleaned: string[] = [];

    result = {
      task: opts.task,
      candidates,
      winner,
      reason: winner
        ? `winner ${winner.id} scored ${winner.score}`
        : "no candidate completed",
      losersCleaned: cleaned,
      async cleanupLosers() {
        for (const loser of losers) {
          if (loser.workspace.cleaned) continue;
          await loser.workspace.cleanup();
          if (!cleaned.includes(loser.id)) cleaned.push(loser.id);
        }
      },
      async cleanup() {
        await result!.cleanupLosers();
        if (winner && !winner.workspace.cleaned) {
          await winner.workspace.cleanup();
        }
      },
      async applyWinner(applyOpts: ArenaApplyOptions): Promise<ArenaApplyOutcome> {
        if (applyOpts.approved !== true) {
          return { applied: false, reason: "explicit approval required" };
        }
        if (!winner) {
          return { applied: false, reason: "no winner to apply" };
        }
        const ws = winner.workspace;
        if (ws.kind !== "git-worktree" || !ws.branch || !ws.repoRoot || !ws.baseCommit) {
          return {
            applied: false,
            reason: "winner workspace is not a git worktree; cannot apply diff",
          };
        }
        if (ws.cleaned) {
          return { applied: false, reason: "winner workspace already cleaned" };
        }
        const applyResult = await applyBack(
          {
            path: ws.path,
            branch: ws.branch,
            repoRoot: ws.repoRoot,
            baseCommit: ws.baseCommit,
          },
          {
            strategy: applyOpts.strategy ?? "3way",
            message:
              applyOpts.message ??
              `arena: apply ${winner.id} (${opts.task.slice(0, 40)})`,
          },
        );
        if (applyResult.success && (applyOpts.cleanupWinner ?? true)) {
          await ws.cleanup();
        }
        return { applied: applyResult.success, result: applyResult };
      },
    };

    // Losers are always cleaned after selection; the winner remains until
    // explicit apply or cleanup().
    await result.cleanupLosers();
    return result;
  } catch (err) {
    for (const h of handles) h.cancel("arena_failed");
    await Promise.allSettled(handles.map((h) => h.report));
    for (const h of handles) {
      if (h.workspace && !h.workspace.cleaned) {
        await h.workspace.cleanup().catch(() => {});
      }
    }
    throw err;
  } finally {
    opts.signal?.removeEventListener("abort", cancelArena);
  }
}
