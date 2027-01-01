/**
 * `dirgha merge` — deterministic merge gate for agent-authored pull requests.
 *
 * Subcommands:
 *   dirgha merge check --pr <number> [--repo <owner/name>] [--review <artifact.json>]
 *                      [--reviewer <name>] [--model <name>] [--risk auto|low|medium|high|very_high]
 *                      [--observe] [--policy allow|refuse|escalate] [--policy-reason <text>]
 *                      [--required-approvals <n>] [--changelog <path>] [--diff <file>]
 *                      [--key <private.pem> --key-id <id>] [--out <receipt.json>]
 *                      [--apply] [--json]
 *
 * `check` is dry-run by default: it evaluates the gate, prints the verdict and
 * (with --key/--key-id) signs a `pr.merge.decision` receipt. `--apply` runs
 * `gh pr merge --squash --match-head-commit <sha>` only when the verdict is
 * `allow`; a refused gate never calls the forge.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { readFile, writeFile } from 'node:fs/promises';
import { stdout, stderr } from 'node:process';
import type { Subcommand, SubcommandCtx } from './index.js';
import { parseFlags } from '../flags.js';
import { execCommandRunner, type CommandRunner } from '../../git/runner.js';
import {
  buildPrMergeDecisionPayload,
  formatRiskSummary,
  reviewArtifactSha256,
  scorePrRisk,
  signPrMergeDecision,
  type ReviewArtifact,
} from '../../pr/index.js';
import {
  evaluateMergeGate,
  type MergeGateInput,
  type PolicyDecision,
  type PrCheck,
  type PrFile,
  type PrReview,
  type RiskTier,
} from '../../merge/index.js';

const HELP = `Usage: dirgha merge check --pr <number> [options]

Deterministic merge gate for agent-authored pull requests. Dry-run by
default: evaluates the gate, prints the verdict and signs a
pr.merge.decision receipt when --key and --key-id are supplied.

Options:
  --pr <number>            Pull request number (required).
  --repo <owner/name>      Repository (default: gh repo view in --cwd).
  --review <file>          Review artifact JSON (from \`dirgha pr review\`).
  --reviewer <name>        Independent reviewer name (must differ from the PR author).
  --model <name>           Reviewer model, recorded in the receipt.
  --risk <tier>            auto | low | medium | high | very_high. Default auto:
                           deterministic score from changed paths and labels.
  --observe                Run the auto-approval rules and record what they
                           would decide in the receipt; the verdict is unchanged.
  --policy <verdict>       allow | refuse | escalate (Dirgha Guard decision).
  --policy-reason <text>   Reason recorded with the policy decision.
  --required-approvals <n> Override the risk-tier default (low 0, medium 1, high 2).
  --changelog <path>       Changelog path that must be touched (default CHANGELOG.md).
  --diff <file>            Diff text (default: gh pr diff).
  --key <private.pem>      Signing key for the pr.merge.decision receipt.
  --key-id <id>            Signing key id.
  --out <receipt.json>     Write the signed receipt to this path.
  --apply                  Merge with gh pr merge --squash --match-head-commit <sha>
                           only when the verdict is allow.
  --json                   Machine-readable output.
  --help, -h               Show this help.

Exit codes: 0 allow, 1 refuse or error.
`;

const RISK_TIERS: readonly RiskTier[] = ['low', 'medium', 'high', 'very_high'];

interface GhPrView {
  number?: number;
  title?: string;
  author?: { login?: string } | string;
  baseRefName?: string;
  headRefOid?: string;
  mergeable?: string;
  isDraft?: boolean;
  statusCheckRollup?: Array<Record<string, unknown>>;
  reviews?: Array<Record<string, unknown>>;
  files?: Array<Record<string, unknown>>;
  labels?: Array<Record<string, unknown> | string>;
}

function parseLabels(raw: GhPrView['labels']): string[] {
  return (raw ?? [])
    .map((entry) => (typeof entry === 'string' ? entry : typeof entry.name === 'string' ? entry.name : ''))
    .filter(Boolean);
}

function parseChecks(raw: GhPrView['statusCheckRollup']): PrCheck[] {
  return (raw ?? []).map((entry) => {
    if (typeof entry.name === 'string') {
      return {
        name: entry.name,
        status: typeof entry.status === 'string' ? entry.status.toLowerCase() : 'completed',
        conclusion: typeof entry.conclusion === 'string' ? entry.conclusion.toLowerCase() : null,
      };
    }
    const state = typeof entry.state === 'string' ? entry.state : '';
    return {
      name: typeof entry.context === 'string' ? entry.context : 'status',
      status: 'completed',
      conclusion: state === 'SUCCESS' ? 'success' : state.toLowerCase() || null,
    };
  });
}

function parseReviews(raw: GhPrView['reviews']): PrReview[] {
  return (raw ?? []).map((entry) => {
    const author =
      typeof entry.author === 'string'
        ? entry.author
        : entry.author && typeof entry.author === 'object' && typeof (entry.author as { login?: string }).login === 'string'
          ? (entry.author as { login: string }).login
          : 'unknown';
    const commit = entry.commit && typeof entry.commit === 'object' ? (entry.commit as { oid?: string }).oid : undefined;
    return {
      author,
      state: typeof entry.state === 'string' ? entry.state : 'PENDING',
      ...(commit ? { commitId: commit } : typeof entry.commitId === 'string' ? { commitId: entry.commitId } : {}),
      ...(typeof entry.submittedAt === 'string' ? { submittedAt: entry.submittedAt } : {}),
    };
  });
}

function parseFiles(raw: GhPrView['files']): PrFile[] {
  return (raw ?? [])
    .filter((entry) => typeof entry.path === 'string')
    .map((entry) => ({
      path: entry.path as string,
      ...(typeof entry.additions === 'number' ? { additions: entry.additions } : {}),
      ...(typeof entry.deletions === 'number' ? { deletions: entry.deletions } : {}),
    }));
}

function isReviewArtifact(value: unknown): value is ReviewArtifact {
  if (!value || typeof value !== 'object') return false;
  const artifact = value as Partial<ReviewArtifact>;
  return artifact.version === 1 && Array.isArray(artifact.findings) && typeof artifact.diffSha256 === 'string';
}

export interface MergeCliDeps {
  runner?: CommandRunner;
}

export function createMergeSubcommand(deps: MergeCliDeps = {}): Subcommand {
  const runner = deps.runner ?? execCommandRunner;

  async function gh(args: string[], cwd: string): Promise<string> {
    const result = await runner('gh', args, { cwd });
    if (result.exitCode !== 0) {
      const detail = (result.stderr || result.stdout).trim();
      throw new Error(`gh ${args.slice(0, 2).join(' ')} failed (exit ${result.exitCode})${detail ? `: ${detail}` : ''}`);
    }
    return result.stdout;
  }

  async function runCheck(flags: Record<string, string | boolean>, cwd: string): Promise<number> {
    const prRaw = typeof flags.pr === 'string' ? flags.pr : '';
    if (!/^\d+$/.test(prRaw)) throw new Error('merge check requires --pr <number>.');
    const pr = Number(prRaw);
    const repoFlag = typeof flags.repo === 'string' ? flags.repo : undefined;
    let repo = repoFlag;
    if (!repo) {
      try {
        repo = (await gh(['repo', 'view', '--json', 'nameWithOwner', '-q', '.nameWithOwner'], cwd)).trim();
      } catch {
        repo = 'unknown/unknown';
      }
    }
    const repoArgs = repoFlag ? ['--repo', repoFlag] : [];
    const viewRaw = await gh(
      [
        'pr',
        'view',
        String(pr),
        ...repoArgs,
        '--json',
        'number,title,author,baseRefName,headRefOid,mergeable,isDraft,statusCheckRollup,reviews,files,labels',
      ],
      cwd,
    );
    let view: GhPrView;
    try {
      view = JSON.parse(viewRaw) as GhPrView;
    } catch {
      throw new Error(`gh pr view returned non-JSON: ${viewRaw.slice(0, 200)}`);
    }
    const headSha = view.headRefOid ?? '';
    const base = view.baseRefName ?? 'main';
    const author =
      typeof view.author === 'string' ? view.author : view.author?.login ?? 'unknown';

    let diffText: string;
    if (typeof flags.diff === 'string') {
      diffText = await readFile(flags.diff, 'utf8');
    } else {
      diffText = await gh(['pr', 'diff', String(pr), ...repoArgs], cwd);
    }

    let reviewArtifact: ReviewArtifact | undefined;
    if (typeof flags.review === 'string') {
      const parsed = JSON.parse(await readFile(flags.review, 'utf8')) as unknown;
      if (!isReviewArtifact(parsed)) throw new Error('--review must be a version-1 review artifact.');
      reviewArtifact = parsed;
    }

    const files = parseFiles(view.files);
    const labels = parseLabels(view.labels);
    if (typeof flags.observe === 'string' && flags.observe !== 'true') {
      throw new Error('--observe is a switch and takes no value.');
    }
    const observeFlag = flags.observe === true || flags.observe === 'true';
    const riskFlag = typeof flags.risk === 'string' ? flags.risk : 'auto';
    if (riskFlag !== 'auto' && !RISK_TIERS.includes(riskFlag as RiskTier)) {
      throw new Error(`--risk must be one of auto, ${RISK_TIERS.join(', ')}.`);
    }
    const riskTier = (riskFlag === 'auto' ? scorePrRisk({ files, labels }).tier : riskFlag) as RiskTier;

    const requiredApprovals =
      typeof flags['required-approvals'] === 'string' ? Number(flags['required-approvals']) : undefined;
    if (requiredApprovals !== undefined && (!Number.isInteger(requiredApprovals) || requiredApprovals < 0)) {
      throw new Error('--required-approvals must be a non-negative integer.');
    }
    let policyDecision: PolicyDecision | undefined;
    if (typeof flags.policy === 'string') {
      if (flags.policy !== 'allow' && flags.policy !== 'refuse' && flags.policy !== 'escalate') {
        throw new Error('--policy must be allow, refuse or escalate.');
      }
      policyDecision = {
        verdict: flags.policy,
        ...(typeof flags['policy-reason'] === 'string' ? { reason: flags['policy-reason'] } : {}),
      };
    }
    const reviewerName = typeof flags.reviewer === 'string' ? flags.reviewer : undefined;
    const input: MergeGateInput = {
      repo,
      pr,
      title: view.title,
      author,
      base,
      headSha,
      mergeable: view.mergeable ?? 'UNKNOWN',
      isDraft: view.isDraft === true,
      checks: parseChecks(view.statusCheckRollup),
      reviews: parseReviews(view.reviews),
      files,
      labels,
      diffText,
      reviewArtifact,
      changelogPath: typeof flags.changelog === 'string' ? flags.changelog : undefined,
      policyDecision,
      independentReviewer: reviewerName
        ? { name: reviewerName, ...(typeof flags.model === 'string' ? { model: flags.model } : {}) }
        : undefined,
      riskTier,
      requiredApprovals,
      observe: observeFlag,
    };
    const evaluation = evaluateMergeGate(input);
    const payload = buildPrMergeDecisionPayload({
      repo,
      pr,
      headSha: evaluation.headSha,
      base,
      verdict: evaluation.verdict,
      gates: evaluation.gates,
      reasons: evaluation.reasons,
      ...(reviewArtifact ? { reviewArtifactSha256: reviewArtifactSha256(reviewArtifact) } : {}),
      approver: reviewerName ?? 'dirgha',
      risk: evaluation.risk,
      ...(evaluation.observe
        ? {
            observe: {
              would_auto_approve: evaluation.observe.wouldAutoApprove,
              rules: evaluation.observe.rules,
            },
          }
        : {}),
    });

    let receipt: unknown;
    if (typeof flags.key === 'string' && typeof flags['key-id'] === 'string') {
      const privateKey = await readFile(flags.key, 'utf8');
      receipt = signPrMergeDecision(payload, privateKey, { keyId: flags['key-id'] });
      if (typeof flags.out === 'string') {
        await writeFile(flags.out, `${JSON.stringify(receipt, null, 2)}\n`, 'utf8');
      }
    } else if (typeof flags.out === 'string') {
      await writeFile(flags.out, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
    }

    let merged = false;
    if (flags.apply === true) {
      if (evaluation.verdict !== 'allow') {
        throw new Error(`Refusing to merge: ${evaluation.reasons.join('; ')}`);
      }
      await gh(
        ['pr', 'merge', String(pr), ...repoArgs, '--squash', '--match-head-commit', evaluation.headSha],
        cwd,
      );
      merged = true;
    }

    const output = {
      dry_run: flags.apply !== true,
      repo,
      pr,
      head_sha: evaluation.headSha,
      verdict: evaluation.verdict,
      required_approvals: evaluation.requiredApprovals,
      risk: evaluation.risk,
      ...(evaluation.observe ? { observe: evaluation.observe } : {}),
      gates: evaluation.gates,
      reasons: evaluation.reasons,
      merged,
      receipt: receipt ?? null,
    };
    if (flags.json) stdout.write(`${JSON.stringify(output, null, 2)}\n`);
    else {
      stdout.write(`${evaluation.verdict.toUpperCase()} PR #${pr} @ ${evaluation.headSha}\n`);
      stdout.write(`  risk: ${formatRiskSummary(evaluation.risk)}\n`);
      for (const gate of evaluation.gates) {
        stdout.write(`  [${gate.status}] ${gate.id}: ${gate.detail}\n`);
      }
      if (evaluation.observe) {
        stdout.write(
          `  observe: would ${evaluation.observe.wouldAutoApprove ? 'auto-approve' : 'not auto-approve'}\n`,
        );
        for (const rule of evaluation.observe.rules) {
          stdout.write(`    [${rule.pass ? 'pass' : 'fail'}] ${rule.id}: ${rule.detail}\n`);
        }
      }
      if (merged) stdout.write(`Merged PR #${pr} with --match-head-commit ${evaluation.headSha}\n`);
      else if (evaluation.verdict === 'allow' && flags.apply !== true) stdout.write('Dry run; pass --apply to merge.\n');
    }
    return evaluation.verdict === 'allow' ? 0 : 1;
  }

  return {
    name: 'merge',
    description: 'Deterministic merge gate for agent-authored pull requests',
    async run(argv: string[], ctx: SubcommandCtx): Promise<number> {
      const { flags, positionals } = parseFlags(argv);
      const cwd = ctx?.cwd ?? process.cwd();
      if (flags.help === true || flags.h === true || positionals.length === 0 || positionals[0] === 'help') {
        stdout.write(HELP);
        return positionals.length === 0 && flags.help !== true && flags.h !== true ? 1 : 0;
      }
      const sub = positionals[0];
      try {
        if (sub === 'check') return await runCheck(flags, cwd);
        stderr.write(`Unknown merge command '${sub}'. Run 'dirgha merge --help'.\n`);
        return 1;
      } catch (error) {
        stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
        return 1;
      }
    },
  };
}

export const mergeSubcommand: Subcommand = createMergeSubcommand();
