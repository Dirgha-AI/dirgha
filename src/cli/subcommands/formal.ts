/**
 * `dirgha formal <check|counterexample|apply>` — formal verifier loop.
 *
 * Subcommands:
 *   dirgha formal check --file <spec.json> [--json] [--timeout-ms N] [--out <file>]
 *   dirgha formal counterexample --file <spec.json> [--json] [--repo <dir>]
 *                                [--out <file>] [--keep-worktree]
 *   dirgha formal apply --artifact <artifact.json> --approval <approval.json>
 *                       [--repo <dir>] [--json]
 *
 * Exit codes: 0 verified / applied, 1 unverified / refused, 2 usage or invalid
 * input, 3 toolchain or artifact unavailable (never treated as pass).
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { existsSync, mkdirSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { stderr, stdout } from "node:process";
import type { Subcommand, SubcommandCtx } from "./index.js";
import { parseFlags } from "../flags.js";
import {
  FormalSpecError,
  applyFormalFix,
  parseFormalTaskSpec,
  runFormalCheck,
  runFormalCounterexample,
  type FormalCheckResult,
  type FormalCounterexampleArtifact,
  type FormalFixApproval,
  type FormalStatus,
} from "../../formal/index.js";

const HELP = `Usage: dirgha formal <check|counterexample|apply> [options]

Formal verifier loop: render a Lean proof task from a fixture spec, run it when
a Lean toolchain is available, or produce a counterexample artifact plus an
approval-gated draft fix patch in an isolated git worktree.

Commands:
  check --file <spec.json> [--json] [--timeout-ms N] [--out <file>]
      Render the theorem stub + proof attempt and run lean when available.
      Status is verified, unverified, or unavailable (exit 3; never pass).
  counterexample --file <spec.json> [--json] [--repo <dir>] [--out <file>]
                 [--keep-worktree]
      Evaluate a finite model or fixture counterexample, write the
      counterexample artifact, and draft a fix patch in an isolated worktree
      with approval pending. Never commits, pushes or edits the source tree.
  apply --artifact <artifact.json> --approval <approval.json> [--repo <dir>]
        [--json]
      Apply a draft fix patch only with an approved record matching the
      artifact target and patch digest. Never commits or pushes.

Exit codes:
  0  verified / applied
  1  unverified / counterexample found / approval refused
  2  usage or invalid input
  3  toolchain or isolated worktree unavailable (never treated as pass)

Options:
  --file <path>          Task spec JSON (dirgha.formal-task.v1)
  --repo <dir>           Repository root for worktree/draft operations
  --timeout-ms <n>       Lean runner timeout in milliseconds (default 30000)
  --out <path>           Write the JSON result/artifact to a file
  --artifact <path>      Counterexample artifact JSON for apply
  --approval <path>      Approval record JSON for apply
  --keep-worktree        Keep the isolated draft worktree for inspection
  --json                 Print machine-readable JSON
  --help, -h             Show this help
`;

function statusExit(status: FormalStatus): number {
  if (status === "verified") return 0;
  if (status === "unavailable") return 3;
  return 1;
}

async function writeOut(path: string, data: unknown): Promise<void> {
  const target = resolve(path);
  const dir = dirname(target);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  await writeFile(target, JSON.stringify(data, null, 2) + "\n", "utf8");
}

async function readJsonFile(path: string): Promise<unknown> {
  const text = await readFile(resolve(path), "utf8");
  return JSON.parse(text) as unknown;
}

function printCheckHuman(result: FormalCheckResult): void {
  stdout.write(`formal check: ${result.taskId}\n`);
  stdout.write(`  property: ${result.property.kind}:${result.property.name}\n`);
  stdout.write(`  status:   ${result.status}\n`);
  stdout.write(`  reason:   ${result.reason}\n`);
  stdout.write(`  files:    ${result.theoremFile}, ${result.attemptFile}\n`);
  if (result.lean) {
    stdout.write(
      `  lean:     exit=${result.lean.exitCode ?? "null"} timedOut=${result.lean.timedOut} durationMs=${result.lean.durationMs}\n`,
    );
  }
}

function printCounterexampleHuman(artifact: FormalCounterexampleArtifact): void {
  stdout.write(`formal counterexample: ${artifact.taskId}\n`);
  stdout.write(`  property: ${artifact.property.kind}:${artifact.property.name}\n`);
  stdout.write(`  status:   ${artifact.status} (${artifact.method})\n`);
  stdout.write(`  reason:   ${artifact.reason}\n`);
  if (artifact.counterexample) {
    stdout.write(`  summary:  ${artifact.counterexample.summary}\n`);
    for (const step of artifact.counterexample.trace) {
      stdout.write(`    - ${step}\n`);
    }
  }
  if (artifact.draftFix) {
    stdout.write(`  draftFix: ${artifact.draftFix.status}\n`);
    if (artifact.draftFix.status === "draft") {
      stdout.write(
        `  approval: pending (${artifact.draftFix.approval.tool}, target=${artifact.draftFix.approval.target})\n`,
      );
      stdout.write(`  autoPush: no\n`);
    } else if (artifact.draftFix.reason) {
      stdout.write(`  reason:   ${artifact.draftFix.reason}\n`);
    }
  }
}

export const formalSubcommand: Subcommand = {
  name: "formal",
  description: "Formal verifier: Lean proof task adapter and approval-gated counterexample draft flow",
  async run(argv: string[], ctx: SubcommandCtx): Promise<number> {
    const { flags, positionals } = parseFlags(argv);
    const sub = positionals[0];
    const asJson = flags.json === true;

    if (!sub || sub === "help" || flags.help === true || flags.h === true) {
      stdout.write(HELP);
      return 0;
    }

    if (sub === "check") {
      const file = typeof flags.file === "string" ? flags.file : undefined;
      if (!file) {
        stderr.write("formal check requires --file <spec.json>\n");
        return 2;
      }
      let spec;
      try {
        spec = parseFormalTaskSpec(await readJsonFile(file));
      } catch (error) {
        const message =
          error instanceof FormalSpecError || error instanceof SyntaxError
            ? error.message
            : error instanceof Error
              ? error.message
              : String(error);
        stderr.write(`formal check: invalid task spec: ${message}\n`);
        return 2;
      }
      const timeoutRaw =
        typeof flags["timeout-ms"] === "string" ? flags["timeout-ms"] : undefined;
      let timeoutMs: number | undefined;
      if (timeoutRaw !== undefined) {
        timeoutMs = Number(timeoutRaw);
        if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
          stderr.write("formal check: --timeout-ms must be a positive number\n");
          return 2;
        }
      }
      const result = await runFormalCheck(spec, { timeoutMs });
      if (typeof flags.out === "string") await writeOut(flags.out, result);
      if (asJson) stdout.write(JSON.stringify(result, null, 2) + "\n");
      else printCheckHuman(result);
      return statusExit(result.status);
    }

    if (sub === "counterexample") {
      const file = typeof flags.file === "string" ? flags.file : undefined;
      if (!file) {
        stderr.write("formal counterexample requires --file <spec.json>\n");
        return 2;
      }
      let spec;
      try {
        spec = parseFormalTaskSpec(await readJsonFile(file));
      } catch (error) {
        const message =
          error instanceof FormalSpecError || error instanceof SyntaxError
            ? error.message
            : error instanceof Error
              ? error.message
              : String(error);
        stderr.write(`formal counterexample: invalid task spec: ${message}\n`);
        return 2;
      }
      const repo =
        typeof flags.repo === "string"
          ? flags.repo
          : typeof flags.cwd === "string"
            ? flags.cwd
            : ctx.cwd;
      const artifact = await runFormalCounterexample(spec, {
        repo,
        keepWorktree: flags["keep-worktree"] === true,
      });
      if (typeof flags.out === "string") await writeOut(flags.out, artifact);
      if (asJson) stdout.write(JSON.stringify(artifact, null, 2) + "\n");
      else printCounterexampleHuman(artifact);
      return statusExit(artifact.status);
    }

    if (sub === "apply") {
      const artifactPath = typeof flags.artifact === "string" ? flags.artifact : undefined;
      const approvalPath = typeof flags.approval === "string" ? flags.approval : undefined;
      if (!artifactPath || !approvalPath) {
        stderr.write("formal apply requires --artifact <artifact.json> and --approval <approval.json>\n");
        return 2;
      }
      let artifact: FormalCounterexampleArtifact;
      let approval: FormalFixApproval;
      try {
        artifact = (await readJsonFile(artifactPath)) as FormalCounterexampleArtifact;
        approval = (await readJsonFile(approvalPath)) as FormalFixApproval;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        stderr.write(`formal apply: invalid input: ${message}\n`);
        return 2;
      }
      const repo =
        typeof flags.repo === "string"
          ? flags.repo
          : typeof flags.cwd === "string"
            ? flags.cwd
            : ctx.cwd;
      const result = await applyFormalFix(artifact, approval, { repo });
      if (asJson) stdout.write(JSON.stringify(result, null, 2) + "\n");
      else if (result.applied) {
        stdout.write(
          `formal apply: applied ${result.target}${result.approvalId ? ` (approval ${result.approvalId})` : ""}; autoPush=no\n`,
        );
      } else {
        stdout.write(`formal apply: refused (${result.error ?? "unknown"}); autoPush=no\n`);
      }
      return result.applied ? 0 : 1;
    }

    stderr.write(`formal: unknown command "${sub}"\n`);
    stderr.write(HELP);
    return 2;
  },
};
