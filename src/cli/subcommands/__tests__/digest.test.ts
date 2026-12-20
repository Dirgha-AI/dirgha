/**
 * Offline tests for `dirgha digest` (alias `chief-of-staff`): fixture output,
 * JSON/text counts and links, unavailable-source honesty, `--file`, `--since`,
 * `--previous`, and the opt-in schedule (off by default).
 */

import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { findSubcommand } from "../index.js";
import { digestSubcommand } from "../digest.js";
import { CLI_HELP } from "../../help-text.js";

async function runDigest(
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
    const code = await digestSubcommand.run(args, { cwd });
    return { code, out: out.join(""), err: err.join("") };
  } finally {
    outSpy.mockRestore();
    errSpy.mockRestore();
  }
}

describe("dirgha digest CLI", () => {
  let home: string;
  let cwd: string;
  let oldHome: string | undefined;
  let oldUserProfile: string | undefined;
  let oldEnabled: string | undefined;
  let oldInterval: string | undefined;

  const schedulePath = (): string => join(home, ".dirgha", "chief-of-staff", "schedule.json");

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "dirgha-digest-cli-home-"));
    cwd = await mkdtemp(join(tmpdir(), "dirgha-digest-cli-cwd-"));
    oldHome = process.env.HOME;
    oldUserProfile = process.env.USERPROFILE;
    oldEnabled = process.env.DIRGHA_DIGEST_SCHEDULE_ENABLED;
    oldInterval = process.env.DIRGHA_DIGEST_INTERVAL_MINUTES;
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    delete process.env.DIRGHA_DIGEST_SCHEDULE_ENABLED;
    delete process.env.DIRGHA_DIGEST_INTERVAL_MINUTES;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    if (oldHome === undefined) delete process.env.HOME;
    else process.env.HOME = oldHome;
    if (oldUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = oldUserProfile;
    if (oldEnabled === undefined) delete process.env.DIRGHA_DIGEST_SCHEDULE_ENABLED;
    else process.env.DIRGHA_DIGEST_SCHEDULE_ENABLED = oldEnabled;
    if (oldInterval === undefined) delete process.env.DIRGHA_DIGEST_INTERVAL_MINUTES;
    else process.env.DIRGHA_DIGEST_INTERVAL_MINUTES = oldInterval;
    await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    await rm(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  it("registers digest with the chief-of-staff alias and prints help", async () => {
    expect(await findSubcommand("digest")).toBe(digestSubcommand);
    expect(await findSubcommand("chief-of-staff")).toBe(digestSubcommand);
    expect(digestSubcommand.name).toBe("digest");
    expect(digestSubcommand.aliases).toEqual(["chief-of-staff"]);
    expect(CLI_HELP).toContain("digest [--json]");

    const help = await runDigest(["--help"], cwd);
    expect(help.code).toBe(0);
    expect(help.out).toContain("usage: dirgha digest");
    expect(help.out).toContain("dirgha digest --fixture");
    expect(help.out).toContain("dirgha digest schedule");
  });

  it("renders the built-in fixture in text and JSON with exact counts and links", async () => {
    const json = await runDigest(["--fixture", "--json"], cwd);
    expect(json.code).toBe(0);
    const digest = JSON.parse(json.out) as {
      summary: Record<string, unknown>;
      pullRequests: { items: Array<{ id: string; url: string }> };
      decisionsNeeded: Array<{ id: string; url: string | null }>;
    };
    expect(digest.summary).toMatchObject({
      openPullRequests: 3,
      activeRuns: 3,
      pendingApprovals: 2,
      budgetSpentCents: 4800,
      budgetTotalCents: 5000,
      openQuestions: 3,
      blockers: 4,
      decisionsNeeded: 5,
      unavailableSources: [],
    });
    expect(digest.pullRequests.items[0]).toMatchObject({
      id: "PR-142",
      url: "https://example.test/dirgha/pull/142",
    });
    expect(digest.decisionsNeeded[0]?.id).toBe("ap_20261219_02");
    expect(digest.decisionsNeeded[0]?.url).toBe(
      "https://example.test/approvals/ap_20261219_02",
    );

    const text = await runDigest(["--fixture"], cwd);
    expect(text.code).toBe(0);
    expect(text.out).toContain("Chief of Staff Digest — 2026-12-19T12:00:00.000Z");
    expect(text.out).toContain("Open PRs: 3");
    expect(text.out).toContain("Deltas since 2026-12-18T12:00:00.000Z:");
    expect(text.out).toContain("https://example.test/dirgha/pull/142");
    expect(text.out).toContain("https://example.test/approvals/ap_20261219_02");
    expect(text.out).toContain("Blockers: 4");
    expect(text.out).toContain("Decisions needed: 5");
  });

  it("reports every source unavailable when no fixture or file is provided", async () => {
    const json = await runDigest(["--json"], cwd);
    expect(json.code).toBe(0);
    const digest = JSON.parse(json.out) as {
      sources: Record<string, { status: string; reason: string | null }>;
      summary: Record<string, unknown>;
    };
    for (const name of ["pullRequests", "agentRuns", "approvals", "usage", "questions"]) {
      expect(digest.sources[name]).toEqual({
        status: "unavailable",
        reason: "no source adapter configured; use --fixture or --file",
      });
    }
    expect(digest.summary.openPullRequests).toBeNull();
    expect(digest.summary.blockers).toBeNull();
    expect(digest.summary.unavailableSources).toEqual([
      "pullRequests",
      "agentRuns",
      "approvals",
      "usage",
      "questions",
    ]);

    const text = await runDigest([], cwd);
    expect(text.code).toBe(0);
    expect(text.out).toContain("Open PRs: unavailable");
    expect(text.out).toContain("Blockers: unavailable");
    expect(text.out).toContain("unavailable — no source adapter configured; use --fixture or --file");
  });

  it("reads --file, filters with --since, and computes deltas with --previous", async () => {
    const fixturePath = join(cwd, "sources.json");
    await writeFile(
      fixturePath,
      JSON.stringify({
        generatedAt: "2026-12-19T12:00:00.000Z",
        sources: {
          pullRequests: {
            status: "ok",
            data: [
              {
                id: "PR-1",
                title: "Older open PR",
                url: "https://example.test/dirgha/pull/1",
                state: "open",
                updatedAt: "2026-12-18T10:00:00.000Z",
              },
              {
                id: "PR-2",
                title: "Newer open PR",
                url: "https://example.test/dirgha/pull/2",
                state: "open",
                updatedAt: "2026-12-19T10:00:00.000Z",
              },
            ],
          },
        },
      }),
      "utf8",
    );

    const full = await runDigest(["--file", fixturePath, "--json"], cwd);
    expect(full.code).toBe(0);
    const fullDigest = JSON.parse(full.out) as {
      summary: Record<string, unknown>;
      pullRequests: { items: Array<{ id: string }> };
    };
    expect(fullDigest.summary.openPullRequests).toBe(2);
    expect(fullDigest.summary.activeRuns).toBeNull();

    const since = await runDigest(
      ["--file", fixturePath, "--since", "2026-12-19T00:00:00.000Z", "--json"],
      cwd,
    );
    expect(since.code).toBe(0);
    const sinceDigest = JSON.parse(since.out) as {
      window: { since: string | null };
      pullRequests: { items: Array<{ id: string }> };
    };
    expect(sinceDigest.window.since).toBe("2026-12-19T00:00:00.000Z");
    expect(sinceDigest.pullRequests.items.map((item) => item.id)).toEqual(["PR-2"]);

    const previousPath = join(cwd, "previous.json");
    await writeFile(
      previousPath,
      JSON.stringify({
        kind: "dirgha.chief-of-staff.digest",
        generatedAt: "2026-12-18T12:00:00.000Z",
        summary: {
          openPullRequests: 1,
          activeRuns: null,
          pendingApprovals: 1,
          budgetSpentCents: 100,
          openQuestions: 2,
        },
      }),
      "utf8",
    );
    const delta = await runDigest(
      ["--file", fixturePath, "--previous", previousPath, "--json"],
      cwd,
    );
    expect(delta.code).toBe(0);
    const deltaDigest = JSON.parse(delta.out) as {
      deltas: Record<string, unknown>;
    };
    expect(deltaDigest.deltas).toMatchObject({
      status: "ok",
      baselineAt: "2026-12-18T12:00:00.000Z",
      openPullRequests: 1,
      activeRuns: null,
      pendingApprovals: null,
      budgetSpentCents: null,
      openQuestions: null,
    });
  });

  it("keeps the schedule off by default and persists explicit enable/disable", async () => {
    const status = await runDigest(["schedule", "--json"], cwd);
    expect(status.code).toBe(0);
    expect(JSON.parse(status.out)).toEqual({
      enabled: false,
      intervalMinutes: 1440,
      lastRunAt: null,
      nextRunAt: null,
    });
    expect(existsSync(schedulePath())).toBe(false);

    const human = await runDigest(["schedule", "status"], cwd);
    expect(human.code).toBe(0);
    expect(human.out).toContain("Chief of Staff digest schedule: off");
    expect(human.out).toContain("opt-in, default off");

    const enabled = await runDigest(
      ["schedule", "enable", "--interval", "60", "--json"],
      cwd,
    );
    expect(enabled.code).toBe(0);
    const enabledConfig = JSON.parse(enabled.out) as {
      enabled: boolean;
      intervalMinutes: number;
      nextRunAt: string | null;
    };
    expect(enabledConfig.enabled).toBe(true);
    expect(enabledConfig.intervalMinutes).toBe(60);
    expect(enabledConfig.nextRunAt).not.toBeNull();
    expect(existsSync(schedulePath())).toBe(true);
    const stored = JSON.parse(await readFile(schedulePath(), "utf8")) as Record<string, unknown>;
    expect(stored).toMatchObject({ version: 1, enabled: true, intervalMinutes: 60 });

    const persisted = await runDigest(["schedule", "status", "--json"], cwd);
    expect(JSON.parse(persisted.out)).toMatchObject({ enabled: true, intervalMinutes: 60 });

    const disabled = await runDigest(["schedule", "disable", "--json"], cwd);
    expect(disabled.code).toBe(0);
    expect(JSON.parse(disabled.out)).toMatchObject({ enabled: false, intervalMinutes: 60 });

    const invalid = await runDigest(
      ["schedule", "enable", "--interval", "2"],
      cwd,
    );
    expect(invalid.code).toBe(1);
    expect(invalid.err).toContain("between 5 and 10080");

    process.env.DIRGHA_DIGEST_SCHEDULE_ENABLED = "1";
    const envOptIn = await runDigest(["schedule", "status", "--json"], cwd);
    expect(JSON.parse(envOptIn.out)).toMatchObject({ enabled: true, intervalMinutes: 60 });
  });

  it("reports usage and input errors with a non-zero exit", async () => {
    const unknownFixture = await runDigest(["--fixture", "nope"], cwd);
    expect(unknownFixture.code).toBe(1);
    expect(unknownFixture.err).toContain('Unknown fixture "nope"');

    const both = await runDigest(["--fixture", "--file", "x.json"], cwd);
    expect(both.code).toBe(1);
    expect(both.err).toContain("either --file or --fixture");

    const badOption = await runDigest(["--bogus"], cwd);
    expect(badOption.code).toBe(1);
    expect(badOption.err).toContain('Unknown option "--bogus"');

    const badFixturePath = join(cwd, "bad.json");
    await writeFile(badFixturePath, JSON.stringify({ sources: { prs: [] } }), "utf8");
    const badFixture = await runDigest(["--file", badFixturePath], cwd);
    expect(badFixture.code).toBe(1);
    expect(badFixture.err).toContain('unknown source "prs"');

    const badSince = await runDigest(["--fixture", "--since", "not-a-date"], cwd);
    expect(badSince.code).toBe(1);
    expect(badSince.err).toContain("--since must be an ISO-8601 timestamp");
  });
});
