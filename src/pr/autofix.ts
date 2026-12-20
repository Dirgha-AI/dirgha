/**
 * pr/autofix.ts — bounded autofix loop for review findings.
 *
 * The model/proposer, approval gate, patch applier and re-review are all
 * injected. A proposal is never applied without explicit approval, attempts
 * are bounded per finding, every outcome is recorded, and the loop never
 * commits or pushes (the default applier only runs `git apply`).
 */

import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CommandRunner } from '../git/runner.js';
import { AutofixError, type ReviewArtifact, type ReviewFinding } from './types.js';

export interface FixProposal {
  findingId: string;
  /** Unified diff to apply to the working tree. */
  patch: string;
  explanation?: string;
  confidence?: number;
}

export interface FixContext {
  finding: ReviewFinding;
  attempt: number;
  maxAttempts: number;
  artifact: ReviewArtifact;
}

/** Injectable model adapter: return a patch proposal or null. */
export type FixProposer = (
  finding: ReviewFinding,
  context: FixContext,
) => Promise<FixProposal | null> | FixProposal | null;

/** Explicit human/policy approval gate. Must return true to write. */
export type FixApproval = (
  proposal: FixProposal,
  finding: ReviewFinding,
) => Promise<boolean> | boolean;

export interface PatchApplyResult {
  applied: boolean;
  detail: string;
}

export type PatchApplier = (
  patch: string,
  options: { cwd: string; gitRunner: CommandRunner; tmpDir?: string },
) => Promise<PatchApplyResult>;

export type ReReviewFn = (input: {
  artifact: ReviewArtifact;
  applied: FixProposal[];
}) => Promise<ReviewArtifact> | ReviewArtifact;

export interface AutofixOptions {
  artifact: ReviewArtifact;
  proposer: FixProposer;
  approve: FixApproval;
  reReview: ReReviewFn;
  gitRunner: CommandRunner;
  cwd: string;
  /** Maximum proposal/apply rounds per finding (default 3). */
  maxAttempts?: number;
  applyPatch?: PatchApplier;
  tmpDir?: string;
  /** Optional observer called whenever a proposal is shown to the reviewer. */
  onProposal?: (proposal: FixProposal, finding: ReviewFinding, attempt: number) => void;
}

export interface AutofixAttempt {
  attempt: number;
  decision: 'accepted' | 'rejected' | 'no-proposal' | 'apply-failed' | 'resolved' | 'unresolved';
  proposal?: FixProposal;
  detail?: string;
}

export interface FindingAutofixOutcome {
  findingId: string;
  finding: ReviewFinding;
  status: 'fixed' | 'bounded' | 'rejected' | 'no-proposal' | 'failed';
  attempts: AutofixAttempt[];
  proposals: FixProposal[];
}

export interface AutofixResult {
  outcomes: FindingAutofixOutcome[];
  finalArtifact: ReviewArtifact;
  totalAttempts: number;
  appliedCount: number;
  reReviews: number;
  maxAttempts: number;
}

function findingKey(finding: ReviewFinding): string {
  return [finding.file, finding.line, finding.category, finding.severity, finding.message].join('|');
}

/**
 * Default patch applier: write the patch to a temp file, run `git apply
 * --check` then `git apply`. Never commits, never pushes.
 */
export const applyPatchWithGit: PatchApplier = async (patch, options) => {
  if (typeof patch !== 'string' || patch.trim() === '') {
    return { applied: false, detail: 'Patch proposal is empty.' };
  }
  const root = options.tmpDir ?? tmpdir();
  const dir = await mkdtemp(join(root, 'dirgha-fix-'));
  const file = join(dir, 'proposal.patch');
  try {
    await writeFile(file, patch.endsWith('\n') ? patch : `${patch}\n`, 'utf8');
    const check = await options.gitRunner('git', ['apply', '--check', file], { cwd: options.cwd });
    if (check.exitCode !== 0) {
      return {
        applied: false,
        detail: (check.stderr || check.stdout).trim() || `git apply --check exited ${check.exitCode}`,
      };
    }
    const apply = await options.gitRunner('git', ['apply', file], { cwd: options.cwd });
    if (apply.exitCode !== 0) {
      return {
        applied: false,
        detail: (apply.stderr || apply.stdout).trim() || `git apply exited ${apply.exitCode}`,
      };
    }
    return { applied: true, detail: '' };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
};

/** Render a proposal as a diff block for display/approval. */
export function formatProposalDiff(proposal: FixProposal): string {
  const lines = [`Finding ${proposal.findingId}: proposed patch`];
  if (proposal.explanation) lines.push(proposal.explanation);
  lines.push('', proposal.patch.trimEnd());
  return `${lines.join('\n')}\n`;
}

function validateProposal(proposal: FixProposal, finding: ReviewFinding): void {
  if (!proposal || typeof proposal !== 'object') {
    throw new AutofixError(`Fix proposer returned no proposal object for ${finding.id}.`);
  }
  if (proposal.findingId !== finding.id) {
    throw new AutofixError(
      `Fix proposal targets '${String(proposal.findingId)}' but was requested for '${finding.id}'.`,
    );
  }
  if (typeof proposal.patch !== 'string' || proposal.patch.trim() === '') {
    throw new AutofixError(`Fix proposal for ${finding.id} has an empty patch.`);
  }
}

/**
 * Run the bounded autofix loop. Each accepted proposal is applied to the
 * working tree, then the caller's re-review runs; the finding is fixed when
 * its identity disappears from the re-review artifact.
 */
export async function runAutofixLoop(options: AutofixOptions): Promise<AutofixResult> {
  const maxAttempts = options.maxAttempts ?? 3;
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1) {
    throw new AutofixError('maxAttempts must be a positive integer.');
  }
  const applyPatch = options.applyPatch ?? applyPatchWithGit;
  let artifact = options.artifact;
  const outcomes: FindingAutofixOutcome[] = [];
  const appliedProposals: FixProposal[] = [];
  let totalAttempts = 0;
  let appliedCount = 0;
  let reReviews = 0;

  for (const original of options.artifact.findings) {
    const attempts: AutofixAttempt[] = [];
    const proposals: FixProposal[] = [];
    let current = original;
    let status: FindingAutofixOutcome['status'] = 'bounded';
    let attemptNumber = 0;

    while (attemptNumber < maxAttempts) {
      attemptNumber += 1;
      totalAttempts += 1;
      const proposal = await options.proposer(current, {
        finding: current,
        attempt: attemptNumber,
        maxAttempts,
        artifact,
      });

      if (proposal === null || proposal === undefined) {
        attempts.push({ attempt: attemptNumber, decision: 'no-proposal' });
        status = 'no-proposal';
        break;
      }
      validateProposal(proposal, current);
      proposals.push(proposal);
      options.onProposal?.(proposal, current, attemptNumber);

      const approved = await options.approve(proposal, current);
      if (!approved) {
        attempts.push({ attempt: attemptNumber, decision: 'rejected', proposal });
        status = 'rejected';
        break;
      }

      const applied = await applyPatch(proposal.patch, {
        cwd: options.cwd,
        gitRunner: options.gitRunner,
        tmpDir: options.tmpDir,
      });
      if (!applied.applied) {
        attempts.push({
          attempt: attemptNumber,
          decision: 'apply-failed',
          proposal,
          detail: applied.detail,
        });
        status = 'failed';
        break;
      }

      appliedCount += 1;
      appliedProposals.push(proposal);
      attempts.push({ attempt: attemptNumber, decision: 'accepted', proposal });

      // Re-review after every accepted write; never assume the patch worked.
      artifact = await options.reReview({ artifact, applied: appliedProposals });
      reReviews += 1;
      const stillPresent = artifact.findings.find(
        (finding) => findingKey(finding) === findingKey(current),
      );
      if (!stillPresent) {
        attempts[attempts.length - 1] = {
          attempt: attemptNumber,
          decision: 'resolved',
          proposal,
        };
        status = 'fixed';
        break;
      }
      attempts[attempts.length - 1] = {
        attempt: attemptNumber,
        decision: 'unresolved',
        proposal,
      };
      current = stillPresent;
      if (attemptNumber >= maxAttempts) status = 'bounded';
    }

    outcomes.push({
      findingId: original.id,
      finding: original,
      status,
      attempts,
      proposals,
    });
  }

  return {
    outcomes,
    finalArtifact: artifact,
    totalAttempts,
    appliedCount,
    reReviews,
    maxAttempts,
  };
}
