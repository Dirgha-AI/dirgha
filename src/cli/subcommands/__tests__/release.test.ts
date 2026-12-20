/**
 * Offline CLI tests for `dirgha release` (AV12) over a temporary git fixture.
 */

import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { findSubcommand } from "../index.js";
import { releaseSubcommand } from "../release.js";
import { seedStandardRepo, type FixtureRepo } from "../../../release/__tests__/fixture.js";

async function runRelease(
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
    const code = await releaseSubcommand.run(args, { cwd });
    return { code, out: out.join(""), err: err.join("") };
  } finally {
    outSpy.mockRestore();
    errSpy.mockRestore();
  }
}

describe("dirgha release CLI", () => {
  const cleanup: Array<FixtureRepo | string> = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    while (cleanup.length > 0) {
      const entry = cleanup.pop();
      if (!entry) continue;
      const path = typeof entry === "string" ? entry : entry.path;
      await rm(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it("registers the release verb and prints scoped help", async () => {
    expect(await findSubcommand("release")).toBe(releaseSubcommand);
    expect(releaseSubcommand.name).toBe("release");
    const help = await runRelease(["--help"], process.cwd());
    expect(help.code).toBe(0);
    expect(help.out).toContain("dirgha release <plan|approve|execute>");
    expect(help.out).toContain("never tags, pushes or publishes");
  });

  it("runs a dry-run plan with changelog, risks and gated steps", async () => {
    const fixture = await seedStandardRepo();
    cleanup.push(fixture);
    const res = await runRelease(["plan", "--repo", fixture.path, "--json"], fixture.path);
    expect(res.code).toBe(0);
    expect(res.err).toBe("");
    const plan = JSON.parse(res.out) as {
      dryRun: boolean;
      version: { next: string; bump: string };
      changelog: { entries: unknown[]; rendered: string };
      risks: Array<{ id: string }>;
      steps: Array<{ id: string; gated: boolean; action?: string; target?: string }>;
    };
    expect(plan.dryRun).toBe(true);
    expect(plan.version).toMatchObject({ next: "2.0.0", bump: "major" });
    expect(plan.changelog.entries).toHaveLength(3);
    expect(plan.changelog.rendered).toContain("## [2.0.0]");
    expect(plan.risks.map((risk) => risk.id)).toContain("breaking_change");
    expect(plan.steps.find((step) => step.id === "tag")).toMatchObject({
      gated: true,
      action: "tag",
      target: "v2.0.0",
    });
    expect(plan.steps.find((step) => step.id === "push")).toMatchObject({
      gated: true,
      action: "push",
    });
    expect(plan.steps.find((step) => step.id === "publish")).toMatchObject({ gated: true });
    expect(plan.steps.find((step) => step.id === "deploy")).toMatchObject({ gated: true });
    expect(plan.steps.find((step) => step.id === "run-tests")).toMatchObject({ gated: false });
    expect(fixture.tags()).toEqual(["v1.2.0"]);
  });

  it("blocks gated steps without approval and allows only a dry-run after approval", async () => {
    const fixture = await seedStandardRepo();
    cleanup.push(fixture);
    const auditDir = await mkdtemp(join(tmpdir(), "dirgha-release-cli-audit-"));
    cleanup.push(auditDir);

    const blocked = await runRelease(
      ["execute", "--repo", fixture.path, "--step", "tag", "--audit-dir", auditDir, "--json"],
      fixture.path,
    );
    expect(blocked.code).toBe(3);
    const blockedJson = JSON.parse(blocked.out) as {
      status: string;
      allowed: boolean;
      executed: boolean;
      reason: string;
    };
    expect(blockedJson).toMatchObject({
      status: "blocked",
      allowed: false,
      executed: false,
      reason: "approval_required",
    });
    expect(fixture.tags()).toEqual(["v1.2.0"]);

    const approved = await runRelease(
      [
        "approve",
        "--repo",
        fixture.path,
        "--action",
        "tag",
        "--target",
        "v2.0.0",
        "--release-version",
        "2.0.0",
        "--approver",
        "human@example.invalid",
        "--audit-dir",
        auditDir,
        "--json",
      ],
      fixture.path,
    );
    expect(approved.code).toBe(0);
    const record = JSON.parse(approved.out) as { id: string; actionDigest: string };
    expect(record.id).toMatch(/^rel_/);
    expect(record.actionDigest).toMatch(/^[0-9a-f]{64}$/);

    const executed = await runRelease(
      ["execute", "--repo", fixture.path, "--step", "tag", "--audit-dir", auditDir, "--json"],
      fixture.path,
    );
    expect(executed.code).toBe(0);
    const executedJson = JSON.parse(executed.out) as {
      status: string;
      allowed: boolean;
      executed: boolean;
      approvalId: string;
      command: string;
    };
    expect(executedJson).toMatchObject({
      status: "approved_dry_run",
      allowed: true,
      executed: false,
      approvalId: record.id,
    });
    expect(executedJson.command).toContain("git tag -a v2.0.0");
    // Still no tag created; approval only authorizes a dry-run result.
    expect(fixture.tags()).toEqual(["v1.2.0"]);

    const auditFile = join(auditDir, `${new Date().toISOString().slice(0, 10)}.ndjson`);
    expect(existsSync(auditFile)).toBe(true);

    const unknown = await runRelease(
      ["execute", "--repo", fixture.path, "--step", "nope"],
      fixture.path,
    );
    expect(unknown.code).toBe(2);
    expect(unknown.err).toContain("Unknown release step");
  });
});
