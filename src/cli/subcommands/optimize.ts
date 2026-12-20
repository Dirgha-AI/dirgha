/**
 * `dirgha optimize` — performance, DB/schema and infrastructure optimizer loops.
 *
 * Commands emit measured findings and approval-gated draft patches. Nothing is
 * auto-applied, pushed, tagged, or published.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { stderr, stdout } from "node:process";
import {
  applyApprovedDraft,
  auditDatabaseDirectory,
  auditInfraDirectory,
  createApprovalDecision,
  createFixtureBenchmarkRepo,
  disposeHillClimbCampaign,
  fixtureCandidates,
  runHillClimbCampaign,
  type HillClimbCampaignResult,
  type OptimizationDraft,
} from "../../optimize/index.js";
import type { Subcommand, SubcommandCtx } from "./index.js";

const HELP = `Usage: dirgha optimize <command> [options]

Commands:
  bench --fixture [--repetitions N] [--min-improvement 0.02] [--json]
      Run the deterministic fixture benchmark hill-climb campaign. Emits
      measured p50 numbers, rejected claims with reasons, and a draft patch
      awaiting approval.
  bench <repo> --target <relative-path> --candidate <file> [--repetitions N]
               [--min-improvement 0.02] [--json]
      Evaluate one candidate file in an isolated git worktree and emit a
      pending-approval proposal. The target checkout is not modified.
  db <dir> [--json]
      Audit fixture SQL/migration files for missing indexes, full-table scans,
      destructive migrations and unbounded writes; emit a draft migration.
  infra <dir> [--json]
      Audit fixture Kubernetes YAML and Terraform files; emit findings and a
      draft right-sizing patch.
  apply <proposal.json> --approver <name> [--target <dir>] [--json]
      Apply an approved optimizer draft. Requires an explicit approver; never
      pushes, tags, or publishes.

Options:
  --fixture             Use the deterministic built-in fixture repo.
  --repetitions <n>     Benchmark repetitions (default 5, minimum 3).
  --min-improvement <r> Minimum relative improvement (default 0.02).
  --approver <name>     Explicit human approver for \`apply\`.
  --json                Print machine-readable JSON.
  --help, -h            Show this help.
`;

class OptimizeUsageError extends Error {}

interface ParsedOptimizeArgs {
  command?: string;
  positional: string[];
  fixture: boolean;
  json: boolean;
  repetitions: number;
  minImprovement: number;
  target?: string;
  candidate?: string;
  approver?: string;
  errors: string[];
}

function parseArgs(argv: string[]): ParsedOptimizeArgs {
  const parsed: ParsedOptimizeArgs = {
    positional: [],
    fixture: false,
    json: false,
    repetitions: 5,
    minImprovement: 0.02,
    errors: [],
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if (arg === "--help" || arg === "-h") {
      parsed.command = "help";
      return parsed;
    }
    if (arg === "--json") {
      parsed.json = true;
      continue;
    }
    if (arg === "--fixture") {
      parsed.fixture = true;
      continue;
    }
    const readValue = (name: string): string | undefined => {
      const value = argv[++index];
      if (value === undefined || value.startsWith("--")) {
        parsed.errors.push(`${name} requires a value`);
        return undefined;
      }
      return value;
    };
    if (arg === "--repetitions") {
      const value = readValue("--repetitions");
      if (value !== undefined) {
        const n = Number(value);
        if (!Number.isInteger(n) || n < 1 || n > 100) parsed.errors.push("--repetitions must be an integer 1..100");
        else parsed.repetitions = n;
      }
      continue;
    }
    if (arg === "--min-improvement") {
      const value = readValue("--min-improvement");
      if (value !== undefined) {
        const n = Number(value);
        if (!Number.isFinite(n) || n < 0 || n > 1) parsed.errors.push("--min-improvement must be between 0 and 1");
        else parsed.minImprovement = n;
      }
      continue;
    }
    if (arg === "--target") {
      parsed.target = readValue("--target");
      continue;
    }
    if (arg === "--candidate") {
      parsed.candidate = readValue("--candidate");
      continue;
    }
    if (arg === "--approver") {
      parsed.approver = readValue("--approver");
      continue;
    }
    if (arg.startsWith("--")) {
      parsed.errors.push(`unknown option: ${arg}`);
      continue;
    }
    if (parsed.command === undefined) parsed.command = arg;
    else parsed.positional.push(arg);
  }
  return parsed;
}

function renderCampaign(result: HillClimbCampaignResult): string {
  const lines: string[] = [];
  lines.push(`status: ${result.status}`);
  if (result.baseline) {
    lines.push(
      `baseline p50: ${result.baseline.median} ${result.baseline.unit} (repetitions=${result.baseline.repetitions}, mad=${result.baseline.mad})`,
    );
  }
  if (result.error) lines.push(`error: ${result.error}`);
  for (const candidate of result.candidates) {
    if (candidate.accepted && candidate.measured) {
      lines.push(
        `candidate ${candidate.id}: accepted — ${candidate.measured.summary}`,
      );
    } else {
      const summary = candidate.measured?.summary ? ` — ${candidate.measured.summary}` : "";
      lines.push(
        `candidate ${candidate.id}: rejected (${candidate.reason ?? "unknown"})${candidate.error ? `: ${candidate.error}` : ""}${summary}`,
      );
    }
  }
  if (result.proposal) {
    lines.push(`proposal: ${result.proposal.proposalId} (approval ${result.proposal.approval.status})`);
    lines.push("draft patch:");
    lines.push(result.proposal.draft.patch ?? "(no patch)");
    lines.push("never auto-applied or pushed");
  } else {
    lines.push("no verified improvement; no draft proposal emitted");
  }
  return `${lines.join("\n")}\n`;
}

function renderDraftAudit(
  title: string,
  summary: string,
  findings: Array<{
    id: string;
    rule: string;
    severity: string;
    path: string;
    line?: number;
    message: string;
    suggestion?: string;
    suggestedFix?: string;
  }>,
  draft: OptimizationDraft,
): string {
  const lines: string[] = [`${title}: ${summary}`];
  for (const finding of findings) {
    const location = finding.line ? `${finding.path}:${finding.line}` : finding.path;
    lines.push(`- [${finding.severity}] ${finding.rule} ${location}: ${finding.message}`);
    lines.push(`  fix: ${finding.suggestedFix ?? finding.suggestion ?? ""}`);
  }
  lines.push(`draft: ${draft.draftId} (${draft.status}, approval required)`);
  if (draft.content) {
    lines.push("draft content:");
    lines.push(draft.content.trimEnd());
  }
  if (draft.patch) {
    lines.push("draft patch:");
    lines.push(draft.patch.trimEnd());
  }
  lines.push("never auto-applied or pushed");
  return `${lines.join("\n")}\n`;
}

async function runBench(parsed: ParsedOptimizeArgs, ctx: SubcommandCtx): Promise<number> {
  if (parsed.fixture) {
    const tempRoot = await mkdtemp(join(tmpdir(), "dirgha-optimize-fixture-"));
    try {
      const fixture = await createFixtureBenchmarkRepo(join(tempRoot, "repo"));
      const result = await runHillClimbCampaign({
        repoRoot: fixture.repoRoot,
        benchmarkScript: fixture.benchmarkScript,
        candidates: fixtureCandidates(),
        repetitions: parsed.repetitions,
        noisePolicy: { minRelativeImprovement: parsed.minImprovement },
      });
      stdout.write(parsed.json ? `${JSON.stringify(result, null, 2)}\n` : renderCampaign(result));
      await disposeHillClimbCampaign(result, fixture.repoRoot);
      return result.status === "improved" ? 0 : 1;
    } finally {
      await rm(tempRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 }).catch(() => {});
    }
  }

  const repoArg = parsed.positional[0];
  if (!repoArg || !parsed.target || !parsed.candidate) {
    throw new OptimizeUsageError(
      "bench requires --fixture, or <repo> --target <relative-path> --candidate <file>",
    );
  }
  const repoRoot = resolve(ctx.cwd, repoArg);
  const candidateContent = await readFile(resolve(ctx.cwd, parsed.candidate), "utf8");
  const result = await runHillClimbCampaign({
    repoRoot,
    benchmarkScript: "bench.mjs",
    candidates: [
      {
        id: "candidate",
        description: parsed.candidate,
        filePath: parsed.target,
        content: candidateContent,
      },
    ],
    repetitions: parsed.repetitions,
    noisePolicy: { minRelativeImprovement: parsed.minImprovement },
  });
  stdout.write(parsed.json ? `${JSON.stringify(result, null, 2)}\n` : renderCampaign(result));
  return result.status === "improved" ? 0 : 1;
}

export const optimizeSubcommand: Subcommand = {
  name: "optimize",
  aliases: ["perf"],
  description: "Benchmark hill-climb, DB/schema audit, and Kubernetes/Terraform right-sizing drafts",
  async run(argv: string[], ctx: SubcommandCtx): Promise<number> {
    try {
      const parsed = parseArgs(argv);
      if (parsed.errors.length > 0) {
        stderr.write(`${parsed.errors.join("; ")}\n`);
        return 2;
      }
      if (!parsed.command || parsed.command === "help") {
        stdout.write(HELP);
        return 0;
      }

      if (parsed.command === "bench") return await runBench(parsed, ctx);

      if (parsed.command === "db") {
        const dir = parsed.positional[0];
        if (!dir) throw new OptimizeUsageError("db requires <dir>");
        const result = await auditDatabaseDirectory(resolve(ctx.cwd, dir));
        stdout.write(
          parsed.json
            ? `${JSON.stringify(result, null, 2)}\n`
            : renderDraftAudit("DB audit", result.summary, result.findings, result.draft),
        );
        return 0;
      }

      if (parsed.command === "infra") {
        const dir = parsed.positional[0];
        if (!dir) throw new OptimizeUsageError("infra requires <dir>");
        const result = await auditInfraDirectory(resolve(ctx.cwd, dir));
        stdout.write(
          parsed.json
            ? `${JSON.stringify(result, null, 2)}\n`
            : renderDraftAudit("Infra audit", result.summary, result.findings, result.draft),
        );
        return 0;
      }

      if (parsed.command === "apply") {
        const proposalPath = parsed.positional[0];
        if (!proposalPath) throw new OptimizeUsageError("apply requires <proposal.json>");
        if (!parsed.approver || parsed.approver.trim().length === 0) {
          throw new OptimizeUsageError("apply requires --approver <name>");
        }
        const raw = JSON.parse(await readFile(resolve(ctx.cwd, proposalPath), "utf8")) as Record<string, unknown>;
        const draft = (raw.draft && typeof raw.draft === "object" ? raw.draft : raw) as OptimizationDraft;
        const targetRoot =
          parsed.target !== undefined
            ? resolve(ctx.cwd, parsed.target)
            : typeof raw.repoRoot === "string"
              ? raw.repoRoot
              : undefined;
        if (!targetRoot) throw new OptimizeUsageError("apply requires --target <dir> or a proposal with repoRoot");
        const decision = createApprovalDecision(draft, {
          decision: "approved",
          approvedBy: parsed.approver,
          reason: "approved via CLI",
        });
        const result = await applyApprovedDraft(draft, decision, { targetRoot });
        stdout.write(parsed.json ? `${JSON.stringify(result, null, 2)}\n` : `${result.applied ? "applied" : `not applied (${result.error})`}: ${result.target ?? targetRoot} (pushed=${result.pushed})\n`);
        return result.applied ? 0 : 1;
      }

      stderr.write(`unknown optimize command: ${parsed.command}\n`);
      return 2;
    } catch (error) {
      if (error instanceof OptimizeUsageError) {
        stderr.write(`${error.message}\n`);
        return 2;
      }
      const message = error instanceof Error ? error.message : String(error);
      stderr.write(`${message}\n`);
      return 1;
    }
  },
};
