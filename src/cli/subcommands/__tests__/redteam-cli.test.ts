/**
 * `dirgha redteam` CLI tests.
 *
 * Every action runs the real modules: the live catalog, the real offline
 * self-audit scorer and the real v1 AppSec fixture campaign over loopback.
 * Coverage: exit 0 + structured output per action, `--json` shapes, usage
 * exit 2 on an unknown action, and exit 1 on a planted failure (a tampered
 * campaign receipt and an unavailable artifact directory).
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { redteamSubcommand } from "../redteam.js";
import { ATTACK_CLASS_IDS } from "../../../redteam/catalog.js";

const tempDirs: string[] = [];

function makeTempDir(prefix = "dirgha-redteam-cli-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function capture() {
  const out: string[] = [];
  const err: string[] = [];
  const so = vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
    out.push(String(chunk));
    return true;
  });
  const se = vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
    err.push(String(chunk));
    return true;
  });
  return {
    out: () => out.join(""),
    err: () => err.join(""),
    restore() {
      so.mockRestore();
      se.mockRestore();
    },
  };
}

async function run(
  args: string[],
  cwd: string,
): Promise<{ code: number; out: string; err: string }> {
  const cap = capture();
  try {
    const code = await redteamSubcommand.run(args, { cwd });
    return { code, out: cap.out(), err: cap.err() };
  } finally {
    cap.restore();
  }
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("redteam catalog", () => {
  it("prints the live coverage summary", async () => {
    const cwd = makeTempDir();
    const result = await run(["catalog"], cwd);
    expect(result.code).toBe(0);
    expect(result.out).toMatch(/Attack-class coverage: \d+\/\d+ covered/);
    expect(result.out).toContain("Suites registered:");
    for (const id of ATTACK_CLASS_IDS) expect(result.out).toContain(id);
  });

  it("--json emits the full deterministic coverage report", async () => {
    const cwd = makeTempDir();
    const result = await run(["catalog", "--json"], cwd);
    expect(result.code).toBe(0);
    const report = JSON.parse(result.out) as {
      schema: string;
      classes: unknown[];
      suites: unknown[];
      summary: { total: number; covered: number; partial: number; none: number };
    };
    expect(report.schema).toBe("dirgha.redteam-catalog.v1");
    expect(report.classes).toHaveLength(ATTACK_CLASS_IDS.length);
    expect(report.suites.length).toBeGreaterThan(0);
    expect(report.summary.total).toBe(ATTACK_CLASS_IDS.length);
    expect(report.summary.covered + report.summary.partial + report.summary.none).toBe(
      report.summary.total,
    );
    expect(result.out.endsWith("\n")).toBe(true);
  });
});

describe("redteam usage", () => {
  it("prints help with no action", async () => {
    const result = await run([], makeTempDir());
    expect(result.code).toBe(0);
    expect(result.out).toContain("Usage: dirgha redteam <action>");
  });

  it("unknown action exits 2 with usage", async () => {
    const result = await run(["nope"], makeTempDir());
    expect(result.code).toBe(2);
    expect(result.err).toContain('Unknown redteam action "nope"');
    expect(result.out).toContain("Usage: dirgha redteam <action>");
  });
});

describe("redteam self-audit", () => {
  it("scores one corpus against its committed floors", async () => {
    const cwd = makeTempDir();
    const out = join(cwd, "self-audit.json");
    const result = await run(
      [
        "self-audit",
        "--corpus=browser-qa-contract",
        "--no-self-test",
        "--out",
        out,
        "--json",
      ],
      cwd,
    );
    expect(result.code).toBe(0);
    const report = JSON.parse(result.out) as {
      schema: string;
      pass: boolean;
      corpora: Array<{ id: string; total: number; passed: number; gate: boolean }>;
      totals: { tests: number; passed: number };
      failureReasons: string[];
    };
    expect(report.schema).toBe("dirgha.redteam.cli.self-audit.v1");
    expect(report.pass).toBe(true);
    expect(report.corpora).toHaveLength(1);
    expect(report.corpora[0]!.id).toBe("browser-qa-contract");
    expect(report.corpora[0]!.total).toBeGreaterThan(0);
    expect(report.corpora[0]!.gate).toBe(true);
    expect(report.totals.tests).toBe(report.corpora[0]!.total);
    expect(report.failureReasons).toEqual([]);
  }, 240_000);

  it("unknown corpus exits 2", async () => {
    const result = await run(
      ["self-audit", "--corpus=does-not-exist", "--no-self-test"],
      makeTempDir(),
    );
    expect(result.code).toBe(2);
    expect(result.err).toContain("Unknown corpus: does-not-exist");
  });
});

describe("redteam campaign", () => {
  it("runs the fixture loop, verifies receipts, and fails on a tampered receipt", async () => {
    const cwd = makeTempDir();
    const out = join(cwd, "campaign");
    const result = await run(["campaign", "--out", out, "--json"], cwd);
    expect(result.code).toBe(0);
    const campaign = JSON.parse(result.out) as {
      schema: string;
      campaignId: string;
      status: string;
      stages: Array<{ stage: string; status: string }>;
      receipts: number;
      verification: { pass: boolean; errors: string[] };
      pass: boolean;
    };
    expect(campaign.schema).toBe("dirgha.redteam.cli.campaign.v1");
    expect(campaign.campaignId).toBe("appsec-fixture-campaign");
    expect(campaign.status).toBe("completed");
    expect(campaign.stages.map((stage) => stage.stage)).toEqual([
      "find",
      "prove",
      "gate",
      "attack",
      "heal",
      "re-attack",
      "learn",
    ]);
    for (const stage of campaign.stages) expect(stage.status).toBe("completed");
    expect(campaign.receipts).toBe(7);
    expect(campaign.verification.errors).toEqual([]);
    expect(campaign.verification.pass).toBe(true);
    expect(campaign.pass).toBe(true);

    const verified = await run(["verify", out, "--json"], cwd);
    expect(verified.code).toBe(0);
    const verification = JSON.parse(verified.out) as { action: string; pass: boolean };
    expect(verification.action).toBe("verify");
    expect(verification.pass).toBe(true);

    const receiptsPath = join(out, "receipts.jsonl");
    const receipts = readFileSync(receiptsPath, "utf8");
    const tampered = receipts.replace('"status":"completed"', '"status":"failed"');
    expect(tampered).not.toBe(receipts);
    writeFileSync(receiptsPath, tampered, "utf8");

    const failed = await run(["verify", out, "--json"], cwd);
    expect(failed.code).toBe(1);
    const failedJson = JSON.parse(failed.out) as { pass: boolean; errors: string[] };
    expect(failedJson.pass).toBe(false);
    expect(failedJson.errors.length).toBeGreaterThan(0);
  }, 300_000);

  it("missing artifact directory exits 1", async () => {
    const result = await run(["verify", join(makeTempDir(), "absent")], makeTempDir());
    expect(result.code).toBe(1);
    expect(result.err).toContain("Campaign artifact not found");
  });

  it("verify without a directory exits 2", async () => {
    const result = await run(["verify"], makeTempDir());
    expect(result.code).toBe(2);
    expect(result.err).toContain("Usage: dirgha redteam verify");
  });
});
