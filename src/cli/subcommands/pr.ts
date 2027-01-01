/**
 * `dirgha pr` — stacked pull requests, guided diff review, bounded autofix
 * and the one-command ship loop.
 *
 * Subcommands:
 *   dirgha pr stack status [--base=<branch>] [--from=<file>] [--json]
 *   dirgha pr stack restack [--apply] [--base=<branch>] [--from=<file>] [--json]
 *   dirgha pr review [--step] [--base=<branch>] [--head=<branch>]
 *                    [--diff=<file>] [--annotations=<file>]
 *                    [--out=<file>] [--md=<file>] [--json]
 *                    [--post] [--pr=<n>] [--dry-run] [--inline]
 *                    [--approve | --request-changes] [--reviewer=<name>]
 *                    [--as-agent=<name>] [--head-sha=<full reviewed SHA>]
 *   dirgha pr merge ...  delegate to the deterministic merge check/apply gate
 *   dirgha pr from-issue <n> [--base=<branch>] [--branch=<name>]
 *                           [--issue-file=<file>] [--apply] [--json]
 *   dirgha pr open [--base=<branch>] [--head=<branch>] [--title=<t>]
 *                  [--body=<b>] [--summary=<s>] [--apply] [--json]
 *   dirgha pr autofix (--from=<review.json> | --base=<branch> [--annotations=<file>])
 *                     [--model=<m>] [--max-attempts=<n>] [--apply] [--yes]
 *                     [--out=<file>] [--json]
 *   dirgha pr ship [--base=<branch>] [--head=<branch>] [--title=<t>]
 *                  [--body=<b>] [--summary=<s>] [--annotations=<file>]
 *                  [--no-post] [--apply] [--json]
 *
 * Every command that changes a remote or the working tree is dry-run by
 * default: `pr open`, `pr autofix` and `pr ship` plan and print the exact
 * argv without pushing, opening a PR, writing a patch or posting a comment
 * until `--apply` is passed. `pr review --post` posts only when `--post` is
 * passed (add `--dry-run` to print the command instead).
 */

import { readFile, writeFile } from 'node:fs/promises';
import { stdin, stdout, stderr } from 'node:process';
import { createInterface } from 'node:readline/promises';
import type { Subcommand, SubcommandCtx } from './index.js';
import { parseFlags } from '../flags.js';
import {
  DEFAULT_ROUTING_RULES,
  planMergeTrain,
  routePullRequest,
  type MergeTrainInput,
  type RoutingRule,
} from '../../pr/routing.js';
import { runPrReceipt } from './pr-receipt.js';
import { execCommandRunner, type CommandRunner } from '../../git/runner.js';
import { draftPullRequest, submitPullRequest } from '../../git/pr.js';
import { loadConfig } from '../config.js';
import { redactSecretsInText } from '../../security/builtin-secret-scanner.js';
import { ProviderRegistry } from '../../providers/index.js';
import {
  applyPatchWithGit,
  appendReviewAttribution,
  buildModelReviewPrompt,
  buildPrReviewReceiptPayload,
  buildReviewArtifact,
  createIssueBranch,
  draftIssuePr,
  fetchIssue,
  IssueDraftError,
  parseIssueDetails,
  type IssueDetails,
  type IssueGhRunner,
  type IssueGitRunner,
  collectReviewDiff,
  createModelFixProposer,
  createModelReReview,
  defaultGhRunner,
  deriveStacks,
  fetchPullRequests,
  formatCommand,
  formatProposalDiff,
  parsePullRequestRecords,
  parseUnifiedDiff,
  postPullRequestComment,
  buildInlineReviewComments,
  submitPullRequestReview,
  type PostCommentResult,
  type PrReviewer,
  type GhRunner,
  type ReviewSubmissionResult,
  renderReviewMarkdown,
  renderShipResult,
  importExternalFindings,
  parseTriageSpec,
  applyFindingTriage,
  type ImportedFindings,
  type FindingTriageTransition,
  renderStackStatus,
  resolvePullRequestNumber,
  restackStacks,
  runAutofixLoop,
  runModelReview as runBugFinderReview,
  runSecurityReview,
  runShip,
  type CompleteFn,
  signPrReviewReceipt,
  type FindingInput,
  type ReviewArtifact,
  type StackPullRequest,
} from '../../pr/index.js';
import { loadReviewCriteria, reviewClientFromEnv, runModelReview } from '../../pr/review-adapter.js';
import { providerForRef, type WorkItem } from '../../work/index.js';
import { prFixSubcommand } from './pr-fix.js';
import { mergeSubcommand } from './merge.js';

function printPrHelp(): void {
  stdout.write(`Usage: dirgha pr <command> [options]

Stacked pull requests, guided diff review, bounded autofix and ship.

Commands:
  <number> [--dry-run] [--no-launch] [--json]
      Fetch and check out a pull request branch (gh pr checkout), then launch
      the interactive agent in the current directory. --no-launch stops after
      the checkout; --dry-run prints the checkout without running it.
  stack status [--base=<branch>] [--from=<file>] [--json]
      Show PR stacks oldest -> newest with per-PR state.
  stack restack [--apply] [--base=<branch>] [--from=<file>] [--json]
      Rebase each child PR branch onto its parent's updated tip.
      Dry-run by default; --apply refuses dirty worktrees and stops on conflict.
  route --files=<a,b> [--author=<who>] [--owners=<json>] [--json]
      Deterministically route changed files to reviewers and required
      approvers (author excluded; unmatched files reported; no forge call).
  train --plan=<file.json> [--json]
      Print a non-executing ordered merge-train plan (conflicts, checks and
      approval gaps block or order entries; nothing is merged).
  review [--step] [--base=<branch>] [--head=<ref>] [--diff=<file>]
         [--annotations=<file>] [--out=<file>] [--md=<file>] [--json]
         [--post] [--pr=<n>] [--dry-run] [--inline]
         [--approve | --request-changes] [--reviewer=<name>]
         [--as-agent=<name>] [--head-sha=<full reviewed SHA>]
         [--model=<m>] [--bug-finder=<m>] [--max-findings=<n>]
         [--security] [--security-external]
         [--import=<sarif|json>] [--triage=<F1=dismissed,F2=acknowledged>]
      Walk the diff hunk by hunk, accept annotations, and emit a deterministic
      JSON + Markdown review artifact with globally indexed review steps.
      --import merges external findings from a SARIF 2.1.0 log or JSON list
      (attributed to the tool, filtered to files the diff touches). --triage
      moves findings between open, resolved, dismissed and acknowledged; only
      open high/critical findings block a merge. --post defaults to the
      original single PR comment (including --out findings, which cannot
      become inline). --inline submits one native review and fails if any
      finding is not on a hunk line. --approve or --request-changes submits
      that formal review event; these options imply native review submission
      and require --post. Live submission requires --head-sha=<full reviewed
      commit SHA>. It resolves --base and --head (or the current branch) to
      immutable commits before generating the diff, and refuses if the
      reviewed endpoints do not match the PR's current remote base and head.
      An arbitrary --diff file may be reviewed or formally dry-run but cannot
      be submitted live because its commit provenance cannot be verified.
      Inline comments are versioned PR code comments, not pre-existing
      GitHub server comments. --dry-run does not call the forge.
      --as-agent=<name> visibly attributes a CLI-authored review as an agent
      (including each inline comment and a signed review receipt); the forge's
      authenticated account remains unchanged. --reviewer=<name> identifies a
      human review; models record model/provider attribution automatically.
      --model runs the model review adapter (requires DIRGHA_REVIEW_BASE_URL or
      OPENAI_BASE_URL and DIRGHA_REVIEW_MODEL). --bug-finder runs a model-backed
      bug finder over the diff through the provider registry and adds findings
      with source: model (never auto-applied); --bug-finder --dry-run prints
      the prompt without calling the model. --security runs the built-in
      secret scanner and redacts guided patches; --security-external also
      runs local external scanners and keeps findings on added diff lines.
  merge --pr=<n> --review=<file> [--reviewer=<name>] [--apply] [--json]
      Alias for 'dirgha merge check', the deterministic merge gate. Dry-run by
      default; --apply squash-merges only when every deterministic gate passes.
      See 'dirgha merge --help' for independent-review, policy and receipt options.

  from-issue <n> [--base=<branch>] [--branch=<name>] [--issue-file=<file>]
               [--apply] [--json]
      Draft a branch name and PR title/body (with Closes #<n>) from an issue
      read with gh issue view or --issue-file=<json>. Dry-run by default;
      --apply creates the branch with git switch -c and prints next steps.
  open [--base=<branch>] [--head=<branch>] [--title=<t>] [--body=<b>]
       [--summary=<s>] [--apply] [--json]
      Draft a pull request from the branch's commits and diffstat. Dry-run by
      default; --apply runs gh pr create.
  autofix (--from=<review.json> | --base=<branch> [--annotations=<file>])
          [--model=<m>] [--max-attempts=<n>] [--apply] [--yes]
          [--out=<file>] [--json]
      Ask the model for a bounded unified-diff fix per finding, re-review
      after every accepted patch, and never commit or push. Preview by
      default; --apply writes a patch only after approval (--yes or the
      interactive prompt).
  ship [--base=<branch>] [--head=<branch>] [--title=<t>] [--body=<b>]
       [--summary=<s>] [--annotations=<file>] [--no-post] [--apply] [--json]
      One command for the PR loop: push -> open -> review -> post. Dry-run by
      default; --apply performs the steps. Never merges.
  receipt <create|verify|dossier> [options]
      Signed, offline-verifiable PR receipts (pr.review, pr.merge.decision,
      pr.dossier). Run 'dirgha pr receipt help'.
  fix --artifact <review.json> [--proposals <file> | --proposer model]
      [--approve <all|ids>] [--apply] [--max-attempts <n>] [--json]
      Bounded autofix for review findings with an approval gate (dry-run by
      default). Run 'dirgha pr fix --help'.
`);
}

async function loadPullRequests(
  flags: Record<string, string | boolean>,
  cwd: string,
): Promise<StackPullRequest[]> {
  if (typeof flags.from === 'string') {
    let raw: unknown;
    try {
      raw = JSON.parse(await readFile(flags.from, 'utf8'));
    } catch (error) {
      throw new Error(
        `Could not read pull-request metadata from '${flags.from}': ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    return parsePullRequestRecords(raw);
  }
  return fetchPullRequests(defaultGhRunner, cwd);
}

async function readAnnotations(flags: Record<string, string | boolean>): Promise<FindingInput[]> {
  if (typeof flags.annotations !== 'string') return [];
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(flags.annotations, 'utf8'));
  } catch (error) {
    throw new Error(
      `Could not read annotations from '${flags.annotations}': ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!Array.isArray(raw)) throw new Error('Annotations file must contain a JSON array.');
  return raw as FindingInput[];
}

async function readReviewArtifact(path: string): Promise<ReviewArtifact> {
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(path, 'utf8'));
  } catch (error) {
    throw new Error(
      `Could not read review artifact from '${path}': ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!raw || typeof raw !== 'object' || !Array.isArray((raw as { findings?: unknown }).findings)) {
    throw new Error(`'${path}' is not a review artifact (missing findings array).`);
  }
  return raw as ReviewArtifact;
}

function createModelComplete(model: string): CompleteFn {
  const registry = new ProviderRegistry();
  const provider = registry.forModel(model);
  return async (prompt, options) => {
    const messages: Array<{ role: 'system' | 'user'; content: string }> = [];
    if (options?.system) messages.push({ role: 'system', content: options.system });
    messages.push({ role: 'user', content: prompt });
    let text = '';
    for await (const event of provider.stream({
      model,
      messages,
      maxTokens: options?.maxTokens ?? 2048,
    })) {
      if (event.type === 'text_delta') text += event.delta;
      else if (event.type === 'error') throw new Error(event.message);
    }
    return text;
  };
}

async function runStack(
  argv: string[],
  flags: Record<string, string | boolean>,
  cwd: string,
): Promise<number> {
  const sub = argv[0];
  if (!sub || sub === 'help' || sub === '--help' || sub === '-h') {
    printPrHelp();
    return sub ? 0 : 1;
  }
  if (sub !== 'status' && sub !== 'restack') {
    stderr.write(`Unknown pr stack command '${sub}'.\n`);
    return 1;
  }
  try {
    const prs = await loadPullRequests(flags, cwd);
    const allChains = deriveStacks(prs);
    const chains =
      typeof flags.base === 'string'
        ? allChains.filter((chain) => chain.base === flags.base)
        : allChains;

    if (sub === 'status') {
      if (flags.json) {
        stdout.write(`${JSON.stringify({ stacks: chains }, null, 2)}\n`);
      } else {
        stdout.write(renderStackStatus(chains));
      }
      return 0;
    }

    const result = await restackStacks({
      chains,
      gitRunner: execCommandRunner,
      cwd,
      apply: flags.apply === true,
    });
    if (flags.json) {
      stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } else {
      for (const step of result.steps) {
        const detail = step.detail ? ` — ${step.detail}` : '';
        stdout.write(`  [${step.status}] ${step.branch} -> ${step.target}${detail}\n`);
      }
      stdout.write(`${result.message}\n`);
    }
    return result.stoppedAt ? 1 : 0;
  } catch (error) {
    stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}

export async function runReview(
  flags: Record<string, string | boolean>,
  cwd: string,
  deps: { complete?: CompleteFn; ghRunner?: GhRunner; gitRunner?: CommandRunner } = {},
): Promise<number> {
  try {
    for (const flag of ['approve', 'request-changes', 'inline']) {
      if (flags[flag] !== undefined && flags[flag] !== true) {
        throw new Error(`--${flag} is a switch and takes no value.`);
      }
    }
    if (flags['as-agent'] !== undefined &&
      (typeof flags['as-agent'] !== 'string' || flags['as-agent'] === 'true' ||
        !flags['as-agent'].trim() || /[\r\n]/.test(flags['as-agent']))) {
      throw new Error('--as-agent requires a non-empty, single-line <name>.');
    }
    if (flags.reviewer !== undefined &&
      (typeof flags.reviewer !== 'string' || !flags.reviewer.trim() || /[\r\n]/.test(flags.reviewer))) {
      throw new Error('--reviewer requires a non-empty, single-line <name>.');
    }
    if (flags.approve === true && flags['request-changes'] === true) {
      throw new Error('--approve and --request-changes are mutually exclusive.');
    }
    if ((flags.approve === true || flags['request-changes'] === true || flags.inline === true) && flags.post !== true) {
      throw new Error('--inline, --approve and --request-changes require --post.');
    }
    const formalReview = flags.inline === true || flags.approve === true || flags['request-changes'] === true;
    if (formalReview && flags['dry-run'] !== true && !/^[0-9a-f]{40}$/i.test(String(flags['head-sha'] ?? ''))) {
      throw new Error('Live inline/formal review submission requires --head-sha=<full reviewed commit SHA>.');
    }
    if (formalReview && flags['dry-run'] !== true && flags.diff !== undefined) {
      throw new Error(
        'Live formal reviews require a Git-collected diff with verified base/head provenance; --diff is supported for offline review and --dry-run.',
      );
    }
    const ghRunner = deps.ghRunner ?? defaultGhRunner;
    const base = typeof flags.base === 'string' ? flags.base : 'main';
    const headFlag = typeof flags.head === 'string' ? flags.head : undefined;

    let diffText: string;
    let head: string;
    let reviewedBaseSha: string | undefined;
    let reviewedHeadSha: string | undefined;
    if (typeof flags.diff === 'string') {
      diffText = await readFile(flags.diff, 'utf8');
      head = headFlag ?? 'worktree';
    } else {
      const collected = await collectReviewDiff({
        gitRunner: deps.gitRunner ?? execCommandRunner,
        cwd,
        base,
        head: headFlag,
      });
      diffText = collected.diffText;
      head = collected.head;
      reviewedBaseSha = collected.baseSha;
      reviewedHeadSha = collected.headSha;
    }
    if (
      formalReview && flags['dry-run'] !== true &&
      reviewedHeadSha?.toLowerCase() !== String(flags['head-sha']).toLowerCase()
    ) {
      throw new Error(
        'The Git head used to generate the diff does not match --head-sha; generate the review from the exact reviewed commit.',
      );
    }

    const annotations = await readAnnotations(flags);
    if (flags.import === true) {
      throw new Error('--import requires a file value (SARIF 2.1.0 or JSON).');
    }
    if (flags.triage === true) {
      throw new Error('--triage requires a value (for example --triage=F1=dismissed).');
    }
    let imported: ImportedFindings | undefined;
    if (typeof flags.import === 'string') {
      const touched = new Set<string>();
      for (const file of parseUnifiedDiff(diffText)) {
        for (const candidate of [file.path, file.oldPath, file.newPath]) {
          if (candidate) touched.add(candidate.replace(/^\.\//, ''));
        }
      }
      imported = importExternalFindings(await readFile(flags.import, 'utf8'), touched);
      annotations.push(...imported.findings);
      if (flags.json !== true) {
        stderr.write(
          `Imported ${imported.findings.length} ${imported.format.toUpperCase()} finding(s)${imported.tool ? ` from ${imported.tool}` : ''}${imported.skipped > 0 ? `, ${imported.skipped} skipped (outside the diff)` : ''}\n`,
        );
      }
    }
    if (typeof flags.triage === 'string') parseTriageSpec(flags.triage);
    if (typeof flags.security === 'string' && flags.security !== 'true') {
      throw new Error('--security is a switch and takes no value.');
    }
    if (typeof flags['security-external'] === 'string' && flags['security-external'] !== 'true') {
      throw new Error('--security-external is a switch and takes no value.');
    }
    const securityFlag = flags.security === true || flags.security === 'true';
    const securityExternal =
      flags['security-external'] === true || flags['security-external'] === 'true';
    const stepMode = flags.step === true;
    const interactive = stepMode && !flags.json && Boolean(stdin.isTTY);
    if (stepMode && !flags.json) {
      const hunks: Array<{ file: string; hunk: number; patch: string }> = [];
      for (const file of parseUnifiedDiff(diffText)) {
        for (const hunk of file.hunks) {
          hunks.push({ file: file.path, hunk: hunk.index, patch: hunk.patch });
        }
      }
      const rl = interactive ? createInterface({ input: stdin, output: stdout }) : undefined;
      try {
        for (let i = 0; i < hunks.length; i += 1) {
          const entry = hunks[i]!;
          stdout.write(`\n── Step ${i + 1}/${hunks.length} · ${entry.file} · hunk ${entry.hunk} ──\n`);
          stdout.write(`${securityFlag || securityExternal ? redactSecretsInText(entry.patch) : entry.patch}\n`);
          if (rl) {
            const answer = (await rl.question('Annotation JSON (Enter to skip): ')).trim();
            if (answer) {
              try {
                const parsed = JSON.parse(answer) as FindingInput;
                annotations.push(parsed);
              } catch {
                stderr.write('Invalid annotation JSON; skipped.\n');
              }
            }
          }
        }
      } finally {
        rl?.close();
      }
    }

    if (flags['bug-finder'] === true) {
      throw new Error('--bug-finder requires a value (for example --bug-finder=<provider/model>).');
    }
    if (flags['max-findings'] === true) {
      throw new Error('--max-findings requires a value.');
    }
    const bugFinderFlag = typeof flags['bug-finder'] === 'string' ? flags['bug-finder'] : undefined;
    if (bugFinderFlag !== undefined && bugFinderFlag.trim() === '') {
      throw new Error('--bug-finder requires a non-empty value.');
    }

    let securityReview:
      | {
          builtin: { findings: number; scannedFiles: number; scannedLines: number };
          external?: {
            requested: string[];
            completed: string[];
            skipped: string[];
            failed: string[];
            findings: number;
            warnings: string[];
          };
        }
      | undefined;
    if (securityFlag || securityExternal) {
      const result = await runSecurityReview({
        diffText,
        ...(securityExternal ? { external: { cwd } } : {}),
      });
      annotations.push(...result.findings);
      securityReview = {
        builtin: result.builtin,
        ...(result.external ? { external: result.external } : {}),
      };
      if (flags.json !== true) {
        const externalNote = result.external
          ? `; external: ${result.external.completed.join(', ') || 'none completed'}${
              result.external.skipped.length > 0 ? `, skipped: ${result.external.skipped.join(', ')}` : ''
            }${result.external.failed.length > 0 ? `, failed: ${result.external.failed.join(', ')}` : ''}${
              result.external.warnings.length > 0
                ? `, ${result.external.warnings.length} warning(s)`
                : ''
            }`
          : '';
        stderr.write(
          `Security review: ${result.findings.length} finding(s) across ${result.builtin.scannedLines} added line(s) in ${result.builtin.scannedFiles} file(s)${externalNote}\n`,
        );
        for (const warning of result.external?.warnings ?? []) {
          stderr.write(`  security warning: ${warning}\n`);
        }
      }
    }

    let modelReview:
      | {
          model: string;
          findings: number;
          dropped: Array<{ index?: number; reason: string }>;
          truncated: boolean;
        }
      | undefined;
    if (bugFinderFlag !== undefined) {
      const maxFindings =
        typeof flags['max-findings'] === 'string' ? Number(flags['max-findings']) : undefined;
      if (maxFindings !== undefined && (!Number.isInteger(maxFindings) || maxFindings < 1)) {
        throw new Error('--max-findings must be a positive integer.');
      }
      if (flags['dry-run'] === true) {
        const built = buildModelReviewPrompt(
          diffText,
          maxFindings !== undefined ? { maxFindings } : {},
        );
        const withPost = flags.post === true;
        const target = withPost ? stderr : stdout;
        if (flags.json === true && !withPost) {
          target.write(
            `${JSON.stringify(
              { dryRun: true, model: bugFinderFlag, system: built.system, prompt: built.prompt, truncated: built.truncated },
              null,
              2,
            )}\n`,
          );
        } else {
          target.write(
            `Dry run: model review prompt for ${bugFinderFlag} (nothing was sent).\n\n[system]\n${built.system}\n\n[user]\n${built.prompt}\n`,
          );
        }
        if (!withPost) return 0;
      } else {
        const complete = deps.complete ?? createModelComplete(bugFinderFlag);
        const result = await runBugFinderReview({
          diffText,
          complete,
          ...(maxFindings !== undefined ? { maxFindings } : {}),
        });
        annotations.push(...result.findings);
        modelReview = {
          model: bugFinderFlag,
          findings: result.findings.length,
          dropped: result.dropped,
          truncated: result.truncated,
        };
        if (flags.json !== true) {
          stderr.write(
            `Model review (${bugFinderFlag}): ${result.findings.length} finding(s)${result.dropped.length > 0 ? `, ${result.dropped.length} dropped` : ''}${result.truncated ? ' (diff truncated)' : ''}\n`,
          );
        }
      }
    }

    const workItemRef = typeof flags['work-item'] === 'string' ? flags['work-item'] : undefined;
    let workItem: WorkItem | undefined;
    if (workItemRef) {
      const resolved = providerForRef(workItemRef, undefined, { cwd });
      workItem = await resolved.provider.get(resolved.id);
    }
    const modelName = typeof flags.model === 'string' ? flags.model : undefined;
    let artifact;
    let reviewer: PrReviewer;
    if (modelName) {
      const configured = reviewClientFromEnv(process.env, { model: modelName });
      if (!configured) {
        throw new Error('--model requires DIRGHA_REVIEW_BASE_URL (or OPENAI_BASE_URL) and DIRGHA_REVIEW_MODEL.');
      }
      const criteria = await loadReviewCriteria(cwd, typeof flags.criteria === 'string' ? flags.criteria : undefined);
      const reviewed = await runModelReview({
        diffText,
        base,
        head,
        workItem,
        criteria,
        client: configured.client,
        reviewer: modelName,
        model: configured.model,
        provider: configured.provider,
      });
      artifact =
        annotations.length > 0
          ? buildReviewArtifact({
              diffText,
              base,
              head,
              ...(reviewedBaseSha ? { baseSha: reviewedBaseSha } : {}),
              ...(reviewedHeadSha ? { headSha: reviewedHeadSha } : {}),
              findings: [...annotations, ...reviewed.findings],
            })
          : {
              ...reviewed.artifact,
              ...(reviewedBaseSha ? { baseSha: reviewedBaseSha } : {}),
              ...(reviewedHeadSha ? { headSha: reviewedHeadSha } : {}),
            };
      reviewer = reviewed.reviewer;
    } else {
      artifact = buildReviewArtifact({
        diffText,
        base,
        head,
        ...(reviewedBaseSha ? { baseSha: reviewedBaseSha } : {}),
        ...(reviewedHeadSha ? { headSha: reviewedHeadSha } : {}),
        findings: annotations,
      });
      reviewer = { kind: 'human', name: typeof flags.reviewer === 'string' ? flags.reviewer : 'human' };
    }
    if (typeof flags['as-agent'] === 'string') {
      if (flags.reviewer !== undefined) throw new Error('Use --as-agent=<name> or --reviewer=<name>, not both.');
      reviewer = { ...reviewer, kind: 'agent', name: flags['as-agent'] };
    }
    if (typeof flags.triage === 'string') {
      const transitions: FindingTriageTransition[] = parseTriageSpec(flags.triage);
      artifact = applyFindingTriage(artifact, transitions);
    }
    if (securityFlag || securityExternal) {
      for (const step of artifact.steps) {
        step.patch = step.patch
          .split('\n')
          .map((line) => redactSecretsInText(line))
          .join('\n');
      }
    }
    if (typeof flags['receipt-out'] === 'string') {
      if (typeof flags.key !== 'string' || typeof flags['key-id'] !== 'string') {
        throw new Error('--receipt-out requires --key <private.pem> and --key-id <id>.');
      }
      const payload = buildPrReviewReceiptPayload({
        artifact,
        workItem: workItem
          ? {
              source: workItem.source,
              id: workItem.externalId,
              external_id: workItem.externalId,
              title: workItem.title,
              ...(workItem.url ? { url: workItem.url } : {}),
            }
          : undefined,
        repo: typeof flags.repo === 'string' ? flags.repo : undefined,
        baseSha: reviewedBaseSha,
        headSha: reviewedHeadSha ?? (typeof flags['head-sha'] === 'string' ? flags['head-sha'] : undefined),
        reviewer,
        costUsd: typeof flags['cost-usd'] === 'string' ? Number(flags['cost-usd']) : undefined,
      });
      const receipt = signPrReviewReceipt(payload, await readFile(flags.key, 'utf8'), { keyId: flags['key-id'] });
      await writeFile(flags['receipt-out'], `${JSON.stringify(receipt, null, 2)}\n`, 'utf8');
    }
    const jsonText = `${JSON.stringify(artifact, null, 2)}\n`;
    const markdown = formalReview || typeof flags['as-agent'] === 'string'
      ? appendReviewAttribution(renderReviewMarkdown(artifact), reviewer)
      : renderReviewMarkdown(artifact);

    let postResult: PostCommentResult | ReviewSubmissionResult | undefined;
    if (flags.post === true) {
      const explicitPr = typeof flags.pr === 'string' ? Number(flags.pr) : undefined;
      if (explicitPr !== undefined && (!Number.isInteger(explicitPr) || explicitPr < 1)) {
        throw new Error('--pr must be a positive integer.');
      }
      const dryRun = flags['dry-run'] === true;
      if (formalReview) {
        const pr = explicitPr ?? (dryRun ? 0 : await resolvePullRequestNumber(ghRunner, cwd));
        const event = flags.approve === true
          ? 'APPROVE'
          : flags['request-changes'] === true
            ? 'REQUEST_CHANGES'
            : 'COMMENT';
        postResult = await submitPullRequestReview(ghRunner, cwd, {
          pr,
          body: markdown,
          event,
          comments: flags.inline === true ? buildInlineReviewComments(artifact, reviewer) : [],
          expectedBaseRef: base,
          expectedBaseSha: reviewedBaseSha,
          expectedHeadSha: typeof flags['head-sha'] === 'string' ? flags['head-sha'] : undefined,
          reviewer,
          ...(typeof flags.repo === 'string' ? { repo: flags.repo } : {}),
          dryRun,
        });
      } else if (dryRun && explicitPr === undefined) {
        postResult = {
          posted: false,
          dryRun: true,
          pr: 0,
          command: ['pr', 'comment', '<pr>', '--body-file', '<body.md>'],
          detail: 'pass --pr=<n> to resolve the number',
        };
      } else {
        const pr = await resolvePullRequestNumber(ghRunner, cwd, explicitPr);
        postResult = await postPullRequestComment(ghRunner, cwd, {
          pr,
          body: markdown,
          dryRun,
        });
      }
    }

    const wroteJson = typeof flags.out === 'string';
    const wroteMd = typeof flags.md === 'string';
    if (wroteJson) await writeFile(flags.out as string, jsonText, 'utf8');
    if (wroteMd) await writeFile(flags.md as string, markdown, 'utf8');

    if (flags.json) {
      if (postResult || modelReview || securityReview || imported) {
        stdout.write(
          `${JSON.stringify(
            {
              artifact,
              ...(securityReview ? { securityReview } : {}),
              ...(modelReview ? { modelReview } : {}),
              ...(imported ? { imported: { format: imported.format, tool: imported.tool ?? null, findings: imported.findings.length, skipped: imported.skipped } } : {}),
              ...(postResult ? { post: postResult } : {}),
            },
            null,
            2,
          )}\n`,
        );
      } else {
        stdout.write(jsonText);
      }
    } else if (!(wroteJson && wroteMd)) {
      stdout.write(markdown);
    }
    if (postResult) {
      if ('submitted' in postResult) {
        stderr.write(
          postResult.submitted
            ? `Submitted ${postResult.event} review to PR #${postResult.pr} on ${postResult.headSha} with ${postResult.inlineComments} inline comment(s).\n`
            : `Dry run: would submit ${postResult.event} review to PR #${postResult.pr || '<current>'} with ${postResult.inlineComments} inline comment(s); gh ${postResult.command.join(' ')}. No forge calls were made.\n`,
        );
      } else if (postResult.posted) {
        stderr.write(
          `Posted review comment to PR #${postResult.pr}${postResult.detail ? `: ${postResult.detail}` : ''}\n`,
        );
      } else {
        stderr.write(
          `Dry run: would run gh ${postResult.command.join(' ')} (drop --dry-run to post).\n`,
        );
      }
    }
    return 0;
  } catch (error) {
    stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}

export async function runFromIssue(
  flags: Record<string, string | boolean>,
  positionals: string[],
  cwd: string,
  deps: {
    ghRunner?: IssueGhRunner;
    gitRunner?: IssueGitRunner;
    readFile?: (path: string) => Promise<string>;
  } = {},
): Promise<number> {
  try {
    if (flags['issue-file'] === true) {
      throw new IssueDraftError('--issue-file requires a value.');
    }
    if (flags.branch === true) {
      throw new IssueDraftError('--branch requires a value.');
    }
    if (flags.base === true) {
      throw new IssueDraftError('--base requires a value.');
    }
    if (typeof flags.apply === 'string' && flags.apply !== 'true') {
      throw new IssueDraftError('--apply is a switch and takes no value.');
    }
    const issueFile = typeof flags['issue-file'] === 'string' ? flags['issue-file'] : undefined;
    if (issueFile !== undefined && positionals[0] !== undefined) {
      throw new IssueDraftError('Pass either an issue number or --issue-file, not both.');
    }
    let issue: IssueDetails;
    if (issueFile !== undefined) {
      const text = await (deps.readFile ?? ((path: string) => readFile(path, 'utf8')))(issueFile);
      let parsed: unknown;
      try {
        parsed = JSON.parse(text) as unknown;
      } catch {
        throw new IssueDraftError(`Issue file '${issueFile}' is not valid JSON.`);
      }
      issue = parseIssueDetails(parsed);
    } else {
      const issueArg = positionals[0];
      const number = Number(issueArg);
      if (!issueArg || !Number.isInteger(number) || number < 1) {
        throw new IssueDraftError(
          'Usage: dirgha pr from-issue <number> [--base=<branch>] [--branch=<name>] [--issue-file=<file>] [--apply] [--json]',
        );
      }
      issue = await fetchIssue(deps.ghRunner ?? defaultGhRunner, cwd, number);
    }
    const draft = draftIssuePr(issue, {
      ...(typeof flags.base === 'string' ? { base: flags.base } : {}),
      ...(typeof flags.branch === 'string' ? { branch: flags.branch } : {}),
    });
    const apply = (flags.apply === true || flags.apply === 'true') && flags['dry-run'] !== true;
    let branchCreated: { created: boolean; detail: string } | undefined;
    if (apply) {
      branchCreated = await createIssueBranch(deps.gitRunner ?? execCommandRunner, cwd, draft.branch);
    }
    if (flags.json === true) {
      stdout.write(
        `${JSON.stringify(
          {
            issue,
            draft,
            applied: apply,
            ...(branchCreated ? { branchCreated } : {}),
          },
          null,
          2,
        )}\n`,
      );
      return 0;
    }
    stdout.write(`Issue #${issue.number}: ${issue.title}\n`);
    stdout.write(`Branch: ${draft.branch} (base ${draft.base})\n`);
    stdout.write(`PR title: ${draft.title}\n\n${draft.body}\n`);
    if (apply) {
      stdout.write(`Applied: ${branchCreated!.detail}\n`);
      stdout.write(`Next steps:\n${draft.nextSteps.map((step) => `  ${step}`).join('\n')}\n`);
    } else {
      stdout.write('Dry run: nothing was created. Commands that would run:\n');
      stdout.write(`  git switch -c ${draft.branch}\n`);
      stdout.write(`Next steps:\n${draft.nextSteps.map((step) => `  ${step}`).join('\n')}\n`);
      stdout.write('Re-run with --apply to create the branch.\n');
    }
    return 0;
  } catch (error) {
    stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}

async function runOpen(
  flags: Record<string, string | boolean>,
  cwd: string,
): Promise<number> {
  try {
    const base = typeof flags.base === 'string' ? flags.base : 'main';
    const draft = await draftPullRequest({
      cwd,
      base,
      branch: typeof flags.head === 'string' ? flags.head : undefined,
      title: typeof flags.title === 'string' ? flags.title : undefined,
      body: typeof flags.body === 'string' ? flags.body : undefined,
      summary: typeof flags.summary === 'string' ? flags.summary : undefined,
      gitRunner: execCommandRunner,
    });
    const apply = flags.apply === true && flags['dry-run'] !== true;
    if (!apply) {
      if (flags.json === true) {
        stdout.write(`${JSON.stringify({ dryRun: true, draft }, null, 2)}\n`);
      } else {
        stdout.write(
          `Dry run: would open a pull request for '${draft.head}' -> '${draft.base}'.\n\nTitle: ${draft.title}\n\n${draft.body}\n\nCommand: gh ${formatCommand(draft.command)}\n\nRe-run with --apply to open it.\n`,
        );
      }
      return 0;
    }
    const result = await submitPullRequest(draft, defaultGhRunner, { cwd, dryRun: false });
    if (result.dryRun) throw new Error('submitPullRequest returned a dry-run result during --apply.');
    if (flags.json === true) {
      stdout.write(`${JSON.stringify({ dryRun: false, url: result.url, draft }, null, 2)}\n`);
    } else {
      stdout.write(`Opened pull request: ${result.url}\n`);
    }
    return 0;
  } catch (error) {
    stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}

async function runAutofix(
  flags: Record<string, string | boolean>,
  cwd: string,
): Promise<number> {
  try {
    let artifact: ReviewArtifact;
    if (typeof flags.from === 'string') {
      artifact = await readReviewArtifact(flags.from);
    } else if (typeof flags.base === 'string' || typeof flags.head === 'string') {
      const base = typeof flags.base === 'string' ? flags.base : 'main';
      const collected = await collectReviewDiff({
        gitRunner: execCommandRunner,
        cwd,
        base,
        head: typeof flags.head === 'string' ? flags.head : undefined,
      });
      artifact = buildReviewArtifact({
        diffText: collected.diffText,
        base,
        head: collected.head,
        baseSha: collected.baseSha,
        headSha: collected.headSha,
        findings: await readAnnotations(flags),
      });
    } else {
      throw new Error(
        'pr autofix needs --from <review.json> or --base <branch> (with optional --annotations <file>).',
      );
    }

    const config = await loadConfig(cwd);
    const model = typeof flags.model === 'string' ? flags.model : config.model;
    const maxAttempts =
      typeof flags['max-attempts'] === 'string' ? Number(flags['max-attempts']) : 3;
    if (!Number.isInteger(maxAttempts) || maxAttempts < 1) {
      throw new Error('--max-attempts must be a positive integer.');
    }
    const apply = flags.apply === true && flags['dry-run'] !== true;
    const yes = flags.yes === true;
    const complete = createModelComplete(model);
    const proposer = createModelFixProposer({ complete, cwd });
    const reReview = createModelReReview({ complete, cwd });
    const interactive = apply && !yes && flags.json !== true && Boolean(stdin.isTTY);
    const rl = interactive ? createInterface({ input: stdin, output: stdout }) : undefined;
    const approve = async (proposal: { findingId: string }, finding: { id: string; file: string; line: number }) => {
      if (!apply) return false;
      if (yes) return true;
      if (!rl) return false;
      const answer = (
        await rl.question(`Apply this patch for ${finding.id} (${finding.file}:${finding.line})? [y/N] `)
      )
        .trim()
        .toLowerCase();
      return answer === 'y' || answer === 'yes';
    };

    try {
      const result = await runAutofixLoop({
        artifact,
        proposer,
        approve,
        reReview,
        gitRunner: execCommandRunner,
        cwd,
        maxAttempts,
        applyPatch: applyPatchWithGit,
        onProposal: (proposal) => {
          if (flags.json !== true) stderr.write(`${formatProposalDiff(proposal)}\n`);
        },
      });
      const report = {
        dryRun: !apply,
        model,
        maxAttempts: result.maxAttempts,
        totalAttempts: result.totalAttempts,
        appliedCount: result.appliedCount,
        reReviews: result.reReviews,
        outcomes: result.outcomes.map((outcome) => ({
          findingId: outcome.findingId,
          status: outcome.status,
          attempts: outcome.attempts.map((attempt) => ({
            attempt: attempt.attempt,
            decision: attempt.decision,
            detail: attempt.detail,
          })),
        })),
        remainingFindings: result.finalArtifact.findings.length,
      };
      const jsonText = `${JSON.stringify(report, null, 2)}\n`;
      if (typeof flags.out === 'string') await writeFile(flags.out, jsonText, 'utf8');
      if (flags.json === true) {
        stdout.write(jsonText);
      } else {
        stdout.write(
          `Autofix ${apply ? 'applied' : 'preview'} (model ${model}, max ${result.maxAttempts} attempt(s) per finding)\n`,
        );
        for (const outcome of result.outcomes) {
          stdout.write(
            `  ${outcome.findingId}  ${outcome.status}  (${outcome.attempts.length} attempt(s))\n`,
          );
        }
        stdout.write(
          `Applied ${result.appliedCount} patch(es); ${result.reReviews} re-review(s); ${result.finalArtifact.findings.length} finding(s) remain.\n`,
        );
        if (!apply) {
          stdout.write(
            'Preview only: nothing was written. Re-run with --apply (and --yes, or answer the prompt) to apply approved patches.\n',
          );
        } else if (!yes && !interactive) {
          stdout.write('No approval given (non-interactive without --yes): nothing was written.\n');
        }
      }
      return 0;
    } finally {
      rl?.close();
    }
  } catch (error) {
    stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}

async function runShipCli(
  flags: Record<string, string | boolean>,
  cwd: string,
): Promise<number> {
  try {
    const annotations = await readAnnotations(flags);
    const result = await runShip({
      cwd,
      base: typeof flags.base === 'string' ? flags.base : undefined,
      head: typeof flags.head === 'string' ? flags.head : undefined,
      title: typeof flags.title === 'string' ? flags.title : undefined,
      body: typeof flags.body === 'string' ? flags.body : undefined,
      summary: typeof flags.summary === 'string' ? flags.summary : undefined,
      apply: flags.apply === true && flags['dry-run'] !== true,
      postReview: flags['no-post'] !== true,
      annotations,
      gitRunner: execCommandRunner,
      ghRunner: defaultGhRunner,
    });
    if (flags.json === true) {
      stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } else {
      stdout.write(renderShipResult(result));
    }
    return 0;
  } catch (error) {
    stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}

async function runRoute(
  flags: Record<string, string | boolean>,
  _cwd: string,
): Promise<number> {
  const filesFlag = typeof flags.files === 'string' ? flags.files : '';
  const files = filesFlag
    .split(',')
    .map((f) => f.trim())
    .filter(Boolean);
  if (files.length === 0) {
    stderr.write("Usage: dirgha pr route --files=<a,b> [--author=<who>] [--owners=<json>] [--json]\n");
    return 1;
  }
  let rules: RoutingRule[] = [...DEFAULT_ROUTING_RULES];
  let owners: Record<string, string[]> | undefined;
  if (typeof flags.owners === 'string') {
    try {
      const parsed: unknown = JSON.parse(flags.owners);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        owners = parsed as Record<string, string[]>;
      } else {
        throw new Error('owners must be a JSON object');
      }
    } catch (error) {
      stderr.write(`Invalid --owners JSON: ${error instanceof Error ? error.message : String(error)}\n`);
      return 1;
    }
  }
  if (typeof flags.rules === 'string') {
    try {
      const parsed: unknown = JSON.parse(flags.rules);
      if (!Array.isArray(parsed)) throw new Error('rules must be a JSON array');
      rules = parsed as RoutingRule[];
    } catch (error) {
      stderr.write(`Invalid --rules JSON: ${error instanceof Error ? error.message : String(error)}\n`);
      return 1;
    }
  }
  const result = routePullRequest({
    files,
    rules,
    ...(owners ? { owners } : {}),
    ...(typeof flags.author === 'string' ? { author: flags.author } : {}),
  });
  if (flags.json === true) {
    stdout.write(JSON.stringify(result, null, 2) + '\n');
  } else {
    stdout.write(`Reviewers: ${result.reviewers.join(', ') || '(none)'}\n`);
    stdout.write(`Required:  ${result.required.join(', ') || '(none)'}\n`);
    stdout.write(`Human approval required: ${result.requiredHuman ? 'yes' : 'no'}\n`);
    if (result.unmatchedFiles.length > 0) {
      stdout.write(`Unmatched files: ${result.unmatchedFiles.join(', ')}\n`);
    }
    if (result.unresolved) stdout.write('UNRESOLVED: no reviewer or required approver for matched files\n');
  }
  return 0;
}

async function runTrain(
  flags: Record<string, string | boolean>,
  cwd: string,
): Promise<number> {
  const planPath =
    typeof flags.plan === 'string' ? flags.plan : typeof flags.from === 'string' ? flags.from : undefined;
  if (!planPath) {
    stderr.write('Usage: dirgha pr train --plan=<file.json> [--json]\n');
    return 1;
  }
  let input: MergeTrainInput;
  try {
    const raw = await readFile(planPath.startsWith('/') ? planPath : `${cwd}/${planPath}`, 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || !Array.isArray((parsed as { prs?: unknown }).prs)) {
      throw new Error('plan must be a JSON object with a prs array');
    }
    input = parsed as MergeTrainInput;
  } catch (error) {
    stderr.write(`Could not read merge-train plan: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
  const plan = planMergeTrain(input);
  if (flags.json === true) {
    stdout.write(JSON.stringify(plan, null, 2) + '\n');
  } else {
    stdout.write(`Merge train: ${plan.ordered.length} ready, ${plan.blocked.length} blocked\n`);
    for (const entry of plan.plan) {
      stdout.write(
        `  ${entry.position !== null ? `#${entry.position} ` : '    '}#${entry.number} ${entry.action} — ${entry.reason}\n`,
      );
    }
  }
  return 0;
}

export interface PrCliDeps {
  reviewGhRunner?: GhRunner;
  reviewGitRunner?: CommandRunner;
  merge?: Subcommand;
  checkoutGhRunner?: GhRunner;
  /** Launch the interactive agent after checkout (overridable in tests). */
  launchAgent?: (cwd: string) => Promise<number>;
}

async function defaultLaunchAgent(cwd: string): Promise<number> {
  const { spawn } = await import('node:child_process');
  const entry = process.argv[1];
  if (!entry) return 1;
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [entry], { cwd, stdio: 'inherit' });
    child.on('exit', (code) => resolve(code ?? 0));
    child.on('error', () => resolve(1));
  });
}

interface PrCheckoutInfo {
  number: number;
  title?: string;
  headRefName?: string;
  url?: string;
  state?: string;
}

async function runPrCheckout(
  rawNumber: string,
  flags: Record<string, string | boolean>,
  cwd: string,
  deps: { ghRunner?: GhRunner; launchAgent?: (cwd: string) => Promise<number> } = {},
): Promise<number> {
  const gh = deps.ghRunner ?? defaultGhRunner;
  const view = await gh(
    ['pr', 'view', rawNumber, '--json', 'number,title,headRefName,url,state'],
    { cwd },
  );
  if (view.exitCode !== 0) {
    stderr.write(
      `dirgha pr: cannot read pull request ${rawNumber}: ${(view.stderr || view.stdout).trim()}\n`,
    );
    return 1;
  }
  let info: PrCheckoutInfo;
  try {
    info = JSON.parse(view.stdout) as PrCheckoutInfo;
  } catch {
    stderr.write(`dirgha pr: unexpected gh output for pull request ${rawNumber}\n`);
    return 1;
  }
  if (flags['dry-run'] === true) {
    stdout.write(
      `Dry run: would run 'gh pr checkout ${rawNumber}' (${info.headRefName ?? 'branch'})${flags['no-launch'] === true ? '' : ' and launch the agent'}.\n`,
    );
    return 0;
  }
  const checkout = await gh(['pr', 'checkout', rawNumber], { cwd });
  if (checkout.exitCode !== 0) {
    stderr.write(
      `dirgha pr: gh pr checkout ${rawNumber} failed: ${(checkout.stderr || checkout.stdout).trim()}\n`,
    );
    return 1;
  }
  const payload = {
    number: info.number,
    title: info.title ?? '',
    branch: info.headRefName ?? '',
    url: info.url ?? '',
    checkedOut: true,
  };
  if (flags.json === true) {
    stdout.write(`${JSON.stringify({ ok: true, data: payload })}\n`);
    return 0;
  }
  stdout.write(
    `Checked out PR #${payload.number}${payload.title ? ` — ${payload.title}` : ''} (branch ${payload.branch}).\n`,
  );
  if (flags['no-launch'] === true) return 0;
  const launch = deps.launchAgent ?? defaultLaunchAgent;
  return launch(cwd);
}

export function createPrSubcommand(deps: PrCliDeps = {}): Subcommand {
  const merge = deps.merge ?? mergeSubcommand;
  return {
    name: 'pr',
    description: 'Stacked pull requests, guided diff review, bounded autofix and ship',
    async run(argv: string[], ctx: SubcommandCtx): Promise<number> {
      const { flags, positionals } = parseFlags(argv);
      const cwd = ctx?.cwd ?? process.cwd();
      if ((flags.help === true || flags.h === true || positionals[0] === 'help') && positionals[0] !== 'merge') {
        printPrHelp();
        return 0;
      }
      if (positionals.length === 0) {
        printPrHelp();
        return 1;
      }
      const sub = positionals[0];
      if (/^\d+$/.test(sub)) {
        return runPrCheckout(sub, flags, cwd, {
          ...(deps.checkoutGhRunner ? { ghRunner: deps.checkoutGhRunner } : {}),
          ...(deps.launchAgent ? { launchAgent: deps.launchAgent } : {}),
        });
      }
      if (sub === 'stack') return runStack(positionals.slice(1), flags, cwd);
      if (sub === 'route') return runRoute(flags, cwd);
      if (sub === 'train') return runTrain(flags, cwd);
      if (sub === 'review') return runReview(flags, cwd, { ghRunner: deps.reviewGhRunner, gitRunner: deps.reviewGitRunner });
      if (sub === 'merge') {
        const mergeIndex = argv.indexOf('merge');
        const args = mergeIndex >= 0 ? argv.slice(mergeIndex + 1) : [];
        return merge.run(args[0] === 'check' ? args : ['check', ...args], ctx);
      }
      if (sub === 'from-issue') return runFromIssue(flags, positionals.slice(1), cwd);
      if (sub === 'open') return runOpen(flags, cwd);
      if (sub === 'autofix') return runAutofix(flags, cwd);
      if (sub === 'ship') return runShipCli(flags, cwd);
      if (sub === 'receipt') return runPrReceipt(positionals.slice(1), flags, cwd);
      if (sub === 'fix') {
        const fixIndex = argv.indexOf('fix');
        return prFixSubcommand.run(
          fixIndex >= 0 ? [...argv.slice(0, fixIndex), ...argv.slice(fixIndex + 1)] : argv,
          ctx,
        );
      }
      stderr.write(`Unknown pr command '${sub}'. Run 'dirgha pr --help'.\n`);
      return 1;
    },
  };
}

export const prSubcommand: Subcommand = createPrSubcommand();
