import { execFile } from "node:child_process";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { findSubcommand } from "../index.js";
import { monitorSubcommand } from "../monitor.js";
import type { FixApproval, FixProposal, ProposalArtifact } from "../../../monitor/index.js";

const pexec = promisify(execFile);
const FIXTURE_REPO = fileURLToPath(
  new URL("../../../../fixtures/monitor/seed-repo", import.meta.url),
);
const FIXTURE_LOG = fileURLToPath(
  new URL("../../../../fixtures/monitor/logs/production.log", import.meta.url),
);

async function git(args: string[], cwd: string): Promise<void> {
  await pexec("git", args, {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Monitor CLI Test",
      GIT_AUTHOR_EMAIL: "monitor-cli@example.invalid",
      GIT_COMMITTER_NAME: "Monitor CLI Test",
      GIT_COMMITTER_EMAIL: "monitor-cli@example.invalid",
    },
  });
}

async function runMonitor(
  args: string[],
  cwd: string,
): Promise<{ code: number; out: string; err: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const outSpy = vi
    .spyOn(process.stdout, "write")
    .mockImplementation((chunk: unknown) => {
      out.push(String(chunk));
      return true;
    });
  const errSpy = vi
    .spyOn(process.stderr, "write")
    .mockImplementation((chunk: unknown) => {
      err.push(String(chunk));
      return true;
    });
  try {
    const code = await monitorSubcommand.run(args, { cwd });
    return { code, out: out.join(""), err: err.join("") };
  } finally {
    outSpy.mockRestore();
    errSpy.mockRestore();
  }
}

describe("dirgha monitor CLI", () => {
  let root: string;
  let repo: string;
  let worktreeRoot: string;
  let auditFile: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "dirgha-monitor-cli-"));
    repo = join(root, "repo");
    await cp(FIXTURE_REPO, repo, { recursive: true });
    await pexec("git", ["init", "-q"], { cwd: repo });
    await git(["add", "."], repo);
    await git(["commit", "-q", "-m", "seed fixture repo"], repo);
    worktreeRoot = join(root, "worktrees");
    auditFile = join(root, "audit.jsonl");
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  it("registers the monitor verb and prints help", async () => {
    expect(await findSubcommand("monitor")).toBe(monitorSubcommand);
    expect(monitorSubcommand.name).toBe("monitor");
    const help = await runMonitor(["--help"], repo);
    expect(help.code).toBe(0);
    expect(help.out).toContain("triage --file <log>");
    expect(help.out).toContain("auto-push is disabled");
  });

  it("triages logs as deterministic redacted JSON", async () => {
    const res = await runMonitor(["triage", "--file", FIXTURE_LOG, "--json"], repo);
    expect(res.code).toBe(0);
    const report = JSON.parse(res.out) as {
      status: string;
      summary: { groups: number; occurrences: number; bursts: number; suppressedDuplicates: number };
      groups: Array<{ rootCause: string; occurrenceCount: number }>;
    };
    expect(report.status).toBe("ok");
    expect(report.summary).toEqual({
      groups: 7,
      occurrences: 15,
      bursts: 9,
      suppressedDuplicates: 6,
      bySeverity: { critical: 0, error: 12, warning: 2, info: 1, debug: 0 },
    });
    expect(report.groups[0].rootCause).toContain("reading 'delayMs'");
    expect(res.out).not.toContain("oncall.engineer@example.com");
    expect(res.out).not.toContain("sk-live-canary-abcdef123456");

    const again = await runMonitor(["triage", "--file", FIXTURE_LOG, "--json"], repo);
    expect(again.out).toBe(res.out);
  });

  it("triages unparseable input honestly", async () => {
    const bad = join(root, "bad.log");
    await writeFile(bad, "{not json for leak@example.com\n", "utf8");
    const res = await runMonitor(["triage", "--file", bad, "--json"], repo);
    expect(res.code).toBe(0);
    const report = JSON.parse(res.out) as { status: string; warnings: string[] };
    expect(report.status).toBe("no_parseable_events");
    expect(report.warnings.join(" ")).toContain("no parseable log events");
    expect(res.out).not.toContain("leak@example.com");
  });

  it("proposes, approves, applies, and refuses push", async () => {
    const artifactPath = join(root, "proposals.json");
    const propose = await runMonitor(
      [
        "propose",
        "--file",
        FIXTURE_LOG,
        "--repo",
        repo,
        "--out",
        artifactPath,
        "--worktree-root",
        worktreeRoot,
        "--audit-file",
        auditFile,
        "--json",
      ],
      repo,
    );
    expect(propose.code).toBe(0);
    const artifact = JSON.parse(await readFile(artifactPath, "utf8")) as ProposalArtifact;
    expect(artifact.proposals).toHaveLength(2);
    const retry = artifact.proposals.find(
      (p) => p.ruleId === "js-undefined-retry-delay",
    ) as FixProposal;
    expect(retry.state).toBe("draft_awaiting_approval");
    expect(retry.verification.status).toBe("passed");

    const proposalPath = join(root, "proposal.json");
    await writeFile(proposalPath, JSON.stringify(retry, null, 2), "utf8");
    const approvalPath = join(root, "approval.json");
    const approve = await runMonitor(
      [
        "approve",
        proposalPath,
        "--approver",
        "oncall-lead",
        "--out",
        approvalPath,
        "--json",
      ],
      repo,
    );
    expect(approve.code).toBe(0);
    const approval = JSON.parse(await readFile(approvalPath, "utf8")) as FixApproval;
    expect(approval.decision).toBe("approved");
    expect(approval.patchSha256).toBe(retry.patchSha256);

    const apply = await runMonitor(
      [
        "apply",
        proposalPath,
        "--approval",
        approvalPath,
        "--repo",
        repo,
        "--audit-file",
        auditFile,
        "--json",
      ],
      repo,
    );
    expect(apply.code).toBe(0);
    const applyRes = JSON.parse(apply.out) as { applied: boolean; pushed: boolean };
    expect(applyRes.applied).toBe(true);
    expect(applyRes.pushed).toBe(false);
    expect(await readFile(join(repo, "src/retry.js"), "utf8")).toContain(
      "cfg.retry?.delayMs ?? 1000",
    );

    const push = await runMonitor(["push"], repo);
    expect(push.code).toBe(1);
    expect(push.err).toContain("never pushes");
    const pushJson = await runMonitor(["push", "--json"], repo);
    expect(pushJson.code).toBe(1);
    expect(JSON.parse(pushJson.out)).toMatchObject({ pushed: false });

    const auditLines = (await readFile(auditFile, "utf8")).trim().split("\n");
    const kinds = auditLines.map((l) => (JSON.parse(l) as { kind: string }).kind);
    expect(kinds).toContain("monitor.fix.proposed");
    expect(kinds).toContain("monitor.fix.applied");
    expect(auditLines.join("\n")).not.toContain("oncall.engineer@example.com");
  });

  it("rejects apply without approval and lists rules", async () => {
    const proposalPath = join(root, "missing-approval.json");
    await writeFile(proposalPath, "{}", "utf8");
    const apply = await runMonitor(
      ["apply", proposalPath, "--json"],
      repo,
    );
    expect(apply.code).toBe(1);
    expect(JSON.parse(apply.out).error).toContain("--approval");

    const rules = await runMonitor(["rules", "--json"], repo);
    expect(rules.code).toBe(0);
    const parsed = JSON.parse(rules.out) as { rules: Array<{ id: string }> };
    expect(parsed.rules.map((r) => r.id)).toContain("js-undefined-retry-delay");
  });
});
