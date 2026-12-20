/**
 * `dirgha pr` — stacked pull requests and guided diff review.
 *
 * Subcommands:
 *   dirgha pr stack status [--base=<branch>] [--from=<file>] [--json]
 *   dirgha pr stack restack [--apply] [--base=<branch>] [--from=<file>] [--json]
 *   dirgha pr review [--step] [--base=<branch>] [--head=<branch>]
 *                    [--diff=<file>] [--annotations=<file>]
 *                    [--out=<file>] [--md=<file>] [--json]
 *
 * Restack is dry-run unless --apply is passed. Review reads annotations from
 * a JSON file; in an interactive terminal `--step` also prompts after each
 * hunk for an optional annotation JSON line.
 */

import { readFile, writeFile } from 'node:fs/promises';
import { stdin, stdout, stderr } from 'node:process';
import { createInterface } from 'node:readline/promises';
import type { Subcommand, SubcommandCtx } from './index.js';
import { parseFlags } from '../flags.js';
import { execCommandRunner } from '../../git/runner.js';
import {
  buildReviewArtifact,
  collectReviewDiff,
  deriveStacks,
  defaultGhRunner,
  fetchPullRequests,
  parsePullRequestRecords,
  parseUnifiedDiff,
  renderReviewMarkdown,
  renderStackStatus,
  restackStacks,
  type FindingInput,
  type StackPullRequest,
} from '../../pr/index.js';

function printPrHelp(): void {
  stdout.write(`Usage: dirgha pr <command> [options]

Stacked pull requests and guided diff review.

Commands:
  stack status [--base=<branch>] [--from=<file>] [--json]
      Show PR stacks oldest -> newest with per-PR state.
  stack restack [--apply] [--base=<branch>] [--from=<file>] [--json]
      Rebase each child PR branch onto its parent's updated tip.
      Dry-run by default; --apply refuses dirty worktrees and stops on conflict.
  review [--step] [--base=<branch>] [--head=<branch>] [--diff=<file>]
         [--annotations=<file>] [--out=<file>] [--md=<file>] [--json]
      Walk the diff hunk by hunk, accept annotations, and emit a deterministic
      JSON + Markdown review artifact.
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

async function runReview(
  flags: Record<string, string | boolean>,
  cwd: string,
): Promise<number> {
  try {
    const base = typeof flags.base === 'string' ? flags.base : 'main';
    const headFlag = typeof flags.head === 'string' ? flags.head : undefined;

    let diffText: string;
    let head: string;
    if (typeof flags.diff === 'string') {
      diffText = await readFile(flags.diff, 'utf8');
      head = headFlag ?? 'worktree';
    } else {
      const collected = await collectReviewDiff({
        gitRunner: execCommandRunner,
        cwd,
        base,
        head: headFlag,
      });
      diffText = collected.diffText;
      head = collected.head;
    }

    const annotations = await readAnnotations(flags);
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
          stdout.write(`${entry.patch}\n`);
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

    const artifact = buildReviewArtifact({ diffText, base, head, findings: annotations });
    const jsonText = `${JSON.stringify(artifact, null, 2)}\n`;
    const markdown = renderReviewMarkdown(artifact);

    const wroteJson = typeof flags.out === 'string';
    const wroteMd = typeof flags.md === 'string';
    if (wroteJson) await writeFile(flags.out as string, jsonText, 'utf8');
    if (wroteMd) await writeFile(flags.md as string, markdown, 'utf8');

    if (flags.json) stdout.write(jsonText);
    else if (!(wroteJson && wroteMd)) stdout.write(markdown);
    return 0;
  } catch (error) {
    stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}

export const prSubcommand: Subcommand = {
  name: 'pr',
  description: 'Stacked pull requests and guided diff review',
  async run(argv: string[], ctx: SubcommandCtx): Promise<number> {
    const { flags, positionals } = parseFlags(argv);
    const cwd = ctx?.cwd ?? process.cwd();
    if (flags.help === true || flags.h === true) {
      printPrHelp();
      return 0;
    }
    if (positionals.length === 0) {
      printPrHelp();
      return 1;
    }
    const sub = positionals[0];
    if (sub === 'stack') return runStack(positionals.slice(1), flags, cwd);
    if (sub === 'review') return runReview(flags, cwd);
    stderr.write(`Unknown pr command '${sub}'. Run 'dirgha pr --help'.\n`);
    return 1;
  },
};
