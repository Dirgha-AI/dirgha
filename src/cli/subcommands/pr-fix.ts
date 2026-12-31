/**
 * `dirgha pr fix` — bounded autofix for review findings, with an approval gate.
 *
 * Proposals come from a deterministic JSON file (`--proposals`) or from a
 * model (`--proposer model`, OpenAI-compatible wire). Nothing is written
 * unless `--apply` is passed AND the finding is approved (`--approve all` or
 * `--approve <id,id>`). With `--apply`, every accepted patch is applied with
 * `git apply --check` then `git apply`, and a fresh model review runs after
 * each write to decide whether the finding disappeared. The loop never
 * commits, pushes or touches the network beyond the configured model client.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { stdout, stderr } from 'node:process';
import type { Subcommand, SubcommandCtx } from './index.js';
import { parseFlags } from '../flags.js';
import { execCommandRunner, type CommandRunner } from '../../git/runner.js';
import {
  applyPatchWithGit,
  collectReviewDiff,
  formatProposalDiff,
  runAutofixLoop,
  type AutofixResult,
  type FixProposal,
  type FixProposer,
  type ReviewArtifact,
  type ReviewFinding,
} from '../../pr/index.js';
import {
  reviewClientFromEnv,
  runModelReview,
  type ReviewModelClient,
} from '../../pr/review-adapter.js';

const HELP = `Usage: dirgha pr fix --artifact <review.json> [options]

Bounded autofix for review findings. Dry-run by default: proposals and the
approval decision are printed, nothing is written.

Options:
  --artifact <file>      Review artifact JSON (from \`dirgha pr review\`).
  --proposals <file>     JSON array of {findingId, patch, explanation?, confidence?}.
  --proposer model       Ask the configured review model for a patch per finding
                         (DIRGHA_REVIEW_BASE_URL, DIRGHA_REVIEW_API_KEY, DIRGHA_REVIEW_MODEL).
  --approve <all|ids>    Comma-separated finding ids to approve, or "all".
                         Default: none approved (every proposal is rejected).
                         Approval is per finding id: the patch applied is the
                         one the proposer returns at apply time; each dry-run
                         plan entry prints patch_sha256 so the approved diff
                         can be compared before --apply.
  --apply                Apply approved patches with git apply and re-review.
                         Requires a model client for the re-review.
  --max-attempts <n>     Maximum proposal/apply rounds per finding (default 3).
  --cwd <path>           Repository root (default: current directory).
  --json                 Machine-readable output.
  --help, -h             Show this help.

Exit codes: 0 ok, 1 error or a proposal failed to apply.
`;

export interface PrFixDeps {
  client?: ReviewModelClient;
  model?: string;
  provider?: string;
  runner?: CommandRunner;
}

function isReviewArtifact(value: unknown): value is ReviewArtifact {
  if (!value || typeof value !== 'object') return false;
  const artifact = value as Partial<ReviewArtifact>;
  return artifact.version === 1 && Array.isArray(artifact.findings) && typeof artifact.base === 'string' && typeof artifact.head === 'string';
}

function parseProposalsFile(text: string): Map<string, FixProposal> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    throw new Error('Proposals file is not valid JSON.');
  }
  if (!Array.isArray(parsed)) throw new Error('Proposals file must contain a JSON array.');
  const map = new Map<string, FixProposal>();
  for (const entry of parsed) {
    if (!entry || typeof entry !== 'object') throw new Error('Each proposal must be an object.');
    const record = entry as Record<string, unknown>;
    if (typeof record.findingId !== 'string' || typeof record.patch !== 'string' || record.patch.trim() === '') {
      throw new Error('Each proposal requires findingId and a non-empty patch.');
    }
    map.set(record.findingId, {
      findingId: record.findingId,
      patch: record.patch,
      ...(typeof record.explanation === 'string' ? { explanation: record.explanation } : {}),
      ...(typeof record.confidence === 'number' ? { confidence: record.confidence } : {}),
    });
  }
  return map;
}

function extractPatch(text: string): string | null {
  const fenced = /```(?:diff|patch)?\s*([\s\S]*?)```/i.exec(text);
  const candidate = (fenced ? fenced[1]! : text).trim();
  if (candidate.startsWith('diff --git') || candidate.startsWith('--- ')) return `${candidate}\n`;
  const start = candidate.indexOf('diff --git');
  if (start >= 0) return `${candidate.slice(start).trim()}\n`;
  const dash = candidate.indexOf('--- ');
  if (dash >= 0) return `${candidate.slice(dash).trim()}\n`;
  return null;
}

function modelProposer(client: ReviewModelClient, model: string): FixProposer {
  return async (finding: ReviewFinding): Promise<FixProposal | null> => {
    const system = [
      'You fix one code review finding. Return ONLY a unified diff patch that applies to the current working tree.',
      'Use the exact file paths from the finding. Do not include commentary outside the diff.',
    ].join('\n');
    const user = [
      `Finding ${finding.id}: ${finding.file}:${finding.line} [${finding.severity}/${finding.category}]`,
      finding.message,
      '',
      'Return a unified diff (```diff ... ```).',
    ].join('\n');
    const text = await client.complete({ system, user });
    const patch = extractPatch(text);
    if (!patch) return null;
    return { findingId: finding.id, patch, explanation: `model ${model}` };
  };
}

export function createPrFixSubcommand(deps: PrFixDeps = {}): Subcommand {
  const runner = deps.runner ?? execCommandRunner;

  return {
    name: 'pr fix',
    description: 'Bounded autofix for review findings with an approval gate',
    async run(argv: string[], ctx: SubcommandCtx): Promise<number> {
      const { flags } = parseFlags(argv);
      if (flags.help === true || flags.h === true) {
        stdout.write(HELP);
        return 0;
      }
      const cwd = typeof flags.cwd === 'string' ? flags.cwd : ctx?.cwd ?? process.cwd();
      try {
        if (typeof flags.artifact !== 'string') throw new Error('pr fix requires --artifact <review.json>.');
        const artifactRaw = JSON.parse(await readFile(flags.artifact, 'utf8')) as unknown;
        if (!isReviewArtifact(artifactRaw)) throw new Error('Artifact must be a version-1 review artifact.');
        const artifact = artifactRaw;

        const maxAttempts = typeof flags['max-attempts'] === 'string' ? Number(flags['max-attempts']) : 3;
        if (!Number.isInteger(maxAttempts) || maxAttempts < 1) throw new Error('--max-attempts must be a positive integer.');

        const approveSpec = typeof flags.approve === 'string' ? flags.approve : '';
        const approved = new Set(
          approveSpec
            .split(',')
            .map((entry) => entry.trim())
            .filter(Boolean),
        );
        const isApproved = (proposal: FixProposal): boolean => approved.has('all') || approved.has(proposal.findingId);

        const useModel = flags['proposer'] === 'model';
        const configured = deps.client
          ? { client: deps.client, model: deps.model ?? 'injected', provider: deps.provider ?? 'injected' }
          : reviewClientFromEnv(process.env);
        let proposalsMap: Map<string, FixProposal> | undefined;
        if (typeof flags.proposals === 'string') {
          proposalsMap = parseProposalsFile(await readFile(flags.proposals, 'utf8'));
        } else if (!useModel) {
          throw new Error('pr fix requires --proposals <file> or --proposer model.');
        }
        if (useModel && !configured) {
          throw new Error('--proposer model requires DIRGHA_REVIEW_BASE_URL and DIRGHA_REVIEW_MODEL (and DIRGHA_REVIEW_API_KEY unless local).');
        }

        const proposer: FixProposer = useModel
          ? modelProposer(configured!.client, configured!.model)
          : async (finding) => proposalsMap!.get(finding.id) ?? null;

        const apply = flags.apply === true;
        if (!apply) {
          const plan: Array<{ finding: string; file: string; line: number; severity: string; proposal: FixProposal | null; patch_sha256: string | null; approved: boolean }> = [];
          for (const finding of artifact.findings) {
            const proposal = await proposer(finding, { finding, attempt: 1, maxAttempts, artifact });
            plan.push({
              finding: finding.id,
              file: finding.file,
              line: finding.line,
              severity: finding.severity,
              proposal,
              patch_sha256: proposal ? createHash('sha256').update(proposal.patch).digest('hex') : null,
              approved: proposal ? isApproved(proposal) : false,
            });
          }
          const result = { dry_run: true, artifact: flags.artifact, max_attempts: maxAttempts, plan };
          if (flags.json) stdout.write(`${JSON.stringify(result, null, 2)}\n`);
          else {
            stdout.write(`Dry run: ${plan.length} finding(s), ${plan.filter((entry) => entry.approved).length} approved (pass --apply to write)\n`);
            for (const entry of plan) {
              stdout.write(`  ${entry.finding} ${entry.file}:${entry.line} [${entry.severity}] -> ${entry.proposal ? (entry.approved ? 'approved' : 'not approved') : 'no proposal'}${entry.patch_sha256 ? ` (patch sha256 ${entry.patch_sha256.slice(0, 12)})` : ''}\n`);
              if (entry.proposal) stdout.write(formatProposalDiff(entry.proposal));
            }
          }
          return 0;
        }

        if (!configured) {
          throw new Error('pr fix --apply requires a model client for the re-review (set DIRGHA_REVIEW_* or pass a client).');
        }
        const client = configured.client;
        const model = configured.model;
        const provider = configured.provider;
        const result: AutofixResult = await runAutofixLoop({
          artifact,
          proposer,
          approve: (proposal) => isApproved(proposal),
          reReview: async ({ artifact: current }) => {
            const collected = await collectReviewDiff({
              gitRunner: runner,
              cwd,
              base: current.base,
              head: current.head,
            });
            const reviewed = await runModelReview({
              diffText: collected.diffText,
              base: current.base,
              head: current.head,
              client,
              reviewer: model,
              model,
              provider,
            });
            return {
              ...reviewed.artifact,
              baseSha: collected.baseSha,
              headSha: collected.headSha,
            };
          },
          gitRunner: runner,
          cwd,
          maxAttempts,
          applyPatch: applyPatchWithGit,
        });
        const output = {
          dry_run: false,
          artifact: flags.artifact,
          applied_count: result.appliedCount,
          re_reviews: result.reReviews,
          total_attempts: result.totalAttempts,
          outcomes: result.outcomes.map((outcome) => ({
            finding_id: outcome.findingId,
            status: outcome.status,
            attempts: outcome.attempts.map((attempt) => attempt.decision),
          })),
          final_findings: result.finalArtifact.findings.length,
        };
        if (flags.json) stdout.write(`${JSON.stringify(output, null, 2)}\n`);
        else {
          stdout.write(`Applied ${result.appliedCount} patch(es), ${result.reReviews} re-review(s)\n`);
          for (const outcome of result.outcomes) {
            stdout.write(`  ${outcome.findingId}: ${outcome.status} (${outcome.attempts.map((attempt) => attempt.decision).join(' -> ')})\n`);
          }
        }
        return result.outcomes.some((outcome) => outcome.status === 'failed') ? 1 : 0;
      } catch (error) {
        stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
        return 1;
      }
    },
  };
}

export const prFixSubcommand: Subcommand = createPrFixSubcommand();
