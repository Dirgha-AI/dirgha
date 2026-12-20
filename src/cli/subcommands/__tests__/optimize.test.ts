import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { findSubcommand } from "../index.js";
import { optimizeSubcommand } from "../optimize.js";
import { createOptimizationDraft } from "../../../optimize/index.js";

async function runOptimize(
  args: string[],
  cwd: string,
): Promise<{ code: number; out: string; err: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const outSpy = vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
    out.push(String(chunk));
    return true;
  });
  const errSpy = vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
    err.push(String(chunk));
    return true;
  });
  try {
    const code = await optimizeSubcommand.run(args, { cwd });
    return { code, out: out.join(""), err: err.join("") };
  } finally {
    outSpy.mockRestore();
    errSpy.mockRestore();
  }
}

const tempDirs: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

describe("dirgha optimize CLI", () => {
  it("registers the optimize verb and perf alias and prints help", async () => {
    expect(await findSubcommand("optimize")).toBe(optimizeSubcommand);
    expect(await findSubcommand("perf")).toBe(optimizeSubcommand);
    expect(optimizeSubcommand.name).toBe("optimize");
    const help = await runOptimize(["--help"], process.cwd());
    expect(help.code).toBe(0);
    expect(help.out).toContain("Usage: dirgha optimize");
    expect(help.out).toContain("never");
  });

  it("runs the fixture benchmark campaign and emits measured numbers plus pending proposal", async () => {
    const cwd = await tempDir("dirgha-opt-cli-bench-");
    const result = await runOptimize(["bench", "--fixture", "--repetitions", "3", "--json"], cwd);
    expect(result.code).toBe(0);
    const parsed = JSON.parse(result.out) as {
      status: string;
      baseline: { median: number; p50: number; unit: string };
      rejected: Array<{ id: string; reason: string }>;
      proposal: { approval: { status: string; required: boolean }; draft: { patch: string; pushed: boolean } };
    };
    expect(parsed.status).toBe("improved");
    expect(parsed.baseline.median).toBe(20000);
    expect(parsed.baseline.p50).toBe(20000);
    expect(parsed.baseline.unit).toBe("work-units");
    expect(parsed.rejected.find((entry) => entry.id === "noise")?.reason).toBe("below_noise_threshold");
    expect(parsed.proposal.approval.required).toBe(true);
    expect(parsed.proposal.approval.status).toBe("pending_approval");
    expect(parsed.proposal.draft.patch).toContain("--- a/candidate.mjs");
    expect(parsed.proposal.draft.pushed).toBe(false);
  });

  it("audits DB and infra fixture directories and emits drafts pending approval", async () => {
    const cwd = await tempDir("dirgha-opt-cli-audit-");
    await mkdir(join(cwd, "db"), { recursive: true });
    await writeFile(join(cwd, "db/001.sql"), "SELECT * FROM users;\nDROP TABLE old_users;\n", "utf8");
    const db = await runOptimize(["db", join(cwd, "db"), "--json"], cwd);
    expect(db.code).toBe(0);
    const dbParsed = JSON.parse(db.out) as {
      findings: Array<{ rule: string }>;
      draft: { status: string; approvalRequired: boolean; content: string };
    };
    expect(dbParsed.findings.map((f) => f.rule)).toContain("destructive_migration");
    expect(dbParsed.draft.status).toBe("pending_approval");
    expect(dbParsed.draft.approvalRequired).toBe(true);
    expect(dbParsed.draft.content).toContain("expand-contract");

    await mkdir(join(cwd, "infra"), { recursive: true });
    await writeFile(
      join(cwd, "infra/deploy.yaml"),
      `apiVersion: apps/v1
kind: Deployment
metadata:
  name: api
spec:
  template:
    spec:
      containers:
        - name: api
          image: registry.example.invalid/api:latest
`,
      "utf8",
    );
    const infra = await runOptimize(["infra", join(cwd, "infra"), "--json"], cwd);
    expect(infra.code).toBe(0);
    const infraParsed = JSON.parse(infra.out) as {
      findings: Array<{ rule: string }>;
      draft: { status: string; patch: string };
    };
    expect(infraParsed.findings.map((f) => f.rule)).toContain("k8s_missing_resource_limits");
    expect(infraParsed.findings.map((f) => f.rule)).toContain("k8s_missing_pdb");
    expect(infraParsed.draft.status).toBe("pending_approval");
    expect(infraParsed.draft.patch).toContain("replicas: 2");
  });

  it("requires an explicit approver before applying a draft", async () => {
    const cwd = await tempDir("dirgha-opt-cli-apply-");
    const target = join(cwd, "target");
    await mkdir(target, { recursive: true });
    const draft = createOptimizationDraft({
      draftId: "draft-cli-test",
      title: "CLI apply gate",
      filename: "migration.sql",
      content: "-- draft migration\n",
    });
    const proposalPath = join(cwd, "proposal.json");
    await writeFile(proposalPath, JSON.stringify({ repoRoot: target, draft }), "utf8");

    const denied = await runOptimize(["apply", proposalPath, "--json"], cwd);
    expect(denied.code).toBe(2);
    expect(denied.err).toContain("--approver");
    await expect(readFile(join(target, "migration.sql"), "utf8")).rejects.toThrow();

    const applied = await runOptimize(["apply", proposalPath, "--approver", "reviewer", "--json"], cwd);
    expect(applied.code).toBe(0);
    const parsed = JSON.parse(applied.out) as { applied: boolean; pushed: boolean };
    expect(parsed.applied).toBe(true);
    expect(parsed.pushed).toBe(false);
    expect(await readFile(join(target, "migration.sql"), "utf8")).toBe("-- draft migration\n");
  });
});
