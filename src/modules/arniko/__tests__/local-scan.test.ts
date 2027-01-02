/**
 * Tests for the local Arniko scan engine (retired bridge replacement).
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  runArnikoScan,
  scanReportToFindingsDocument,
  toSarifV210,
  type ScannerCommandRunner,
} from "../local-scan.js";
import { validateArnikoFindingsDocument } from "../index.js";
import { ARNIKO_BUILTIN_SCANNER_VERSION, dirghaPackageVersion } from "../scan-profile.js";

const tempDirs: string[] = [];

function makeRepo(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "dirgha-arniko-local-"));
  tempDirs.push(dir);
  for (const [name, content] of Object.entries(files)) {
    writeFileSync(join(dir, name), content, "utf8");
  }
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

// Constructed so static repo scanners do not flag this test file.
const FAKE_AWS_KEY = "AKIA" + "IOSFODNN7EXAMPLE";

const missingRunner: ScannerCommandRunner = {
  async run() {
    return { exitCode: 127, stdout: "", stderr: "ENOENT", notFound: true };
  },
};

function argsAwareRunner(overrides: {
  semgrepStdout?: string;
  gitleaksStdout?: string;
  trivyStdout?: string;
} = {}): ScannerCommandRunner {
  return {
    async run(bin, args) {
      if (args[0] === "--version") {
        const versions: Record<string, string> = {
          gitleaks: "gitleaks 8.21.0",
          semgrep: "semgrep 1.60.0",
          trivy: "trivy 0.50.0",
        };
        return { exitCode: 0, stdout: `${versions[bin] ?? "1.0.0"}\n`, stderr: "" };
      }
      if (bin === "gitleaks") {
        return { exitCode: 1, stdout: overrides.gitleaksStdout ?? "[]", stderr: "" };
      }
      if (bin === "semgrep") {
        return {
          exitCode: 0,
          stdout: overrides.semgrepStdout ?? JSON.stringify({ results: [] }),
          stderr: "",
        };
      }
      return {
        exitCode: 0,
        stdout: overrides.trivyStdout ?? JSON.stringify({ Results: [] }),
        stderr: "",
      };
    },
  };
}

describe("local scan engine honesty", () => {
  it("records skipped_cli_missing with no findings and a null version", async () => {
    const dir = makeRepo({ "app.ts": "export const ok = true;\n" });
    const report = await runArnikoScan({
      targetDir: dir,
      scanners: ["gitleaks", "semgrep"],
      runner: missingRunner,
    });
    expect(report.executedCount).toBe(0);
    expect(report.skippedCount).toBe(2);
    expect(report.failedCount).toBe(0);
    expect(report.results.every((r) => r.version === null)).toBe(true);
  });

  it("records malformed scanner output as failed, never as clean-empty", async () => {
    const dir = makeRepo({ "app.ts": "export const ok = true;\n" });
    const report = await runArnikoScan({
      targetDir: dir,
      scanners: ["semgrep", "gitleaks", "trivy"],
      runner: argsAwareRunner({
        semgrepStdout: "this is not json at all",
        gitleaksStdout: "{broken",
        trivyStdout: "",
      }),
    });
    expect(report.executedCount).toBe(0);
    expect(report.failedCount).toBe(3);
    expect(report.results.every((r) => r.malformed === true)).toBe(true);
    expect(report.totalFindings).toBe(0);

    const document = scanReportToFindingsDocument(report);
    expect(validateArnikoFindingsDocument(document)).toEqual([]);
    expect(document.coverage.failed).toBe(3);
    expect(document.coverage.failedScanners).toEqual(["semgrep", "gitleaks", "trivy"]);
    expect(document.scanners.every((s) => s.failureKind === "malformed_output")).toBe(true);
  });

  it("captures scanner versions for completed external scanners", async () => {
    const dir = makeRepo({ "app.ts": "export const ok = true;\n" });
    const report = await runArnikoScan({
      targetDir: dir,
      scanners: ["gitleaks", "semgrep", "trivy"],
      runner: argsAwareRunner(),
    });
    expect(report.results.map((r) => r.version)).toEqual([
      "gitleaks 8.21.0",
      "semgrep 1.60.0",
      "trivy 0.50.0",
    ]);
    const document = scanReportToFindingsDocument(report);
    expect(validateArnikoFindingsDocument(document)).toEqual([]);
    expect(document.coverage.completed).toBe(3);
  });

  it("defaults to the local profile scanner set from the single definition", async () => {
    const dir = makeRepo({ "app.ts": "export const ok = true;\n" });
    const report = await runArnikoScan({ targetDir: dir, runner: missingRunner });
    expect(report.scannersRequested).toEqual([
      "dirgha-builtin-secrets",
      "gitleaks",
      "semgrep",
      "trivy",
    ]);
    // The built-in scanner always completes, so a default-profile scan on
    // a machine with no external binaries still executed one scanner.
    expect(report.results[0]).toMatchObject({
      scanner: "dirgha-builtin-secrets",
      status: "completed",
      version: ARNIKO_BUILTIN_SCANNER_VERSION,
    });
  });
});

describe("scan report -> findings document conversion", () => {
  it("persists versions, coverage census, and explicit present state", async () => {
    const dir = makeRepo({
      "clean.ts": "export const port = Number(process.env.PORT ?? 3000);\n",
      "leak.ts": `export const k = "${FAKE_AWS_KEY}";\n`,
    });
    const report = await runArnikoScan({
      targetDir: dir,
      scanners: ["dirgha-builtin-secrets", "gitleaks"],
      runner: argsAwareRunner({
        gitleaksStdout: JSON.stringify([
          { RuleID: "generic-api-key", Description: "API key", File: "leak.ts", StartLine: 1 },
        ]),
      }),
    });
    const document = scanReportToFindingsDocument(report);

    expect(validateArnikoFindingsDocument(document)).toEqual([]);
    expect(document.profile).toBe("local");
    expect(document.coverage).toMatchObject({
      requested: 2,
      completed: 2,
      skipped: 0,
      failed: 0,
      skippedScanners: [],
      failedScanners: [],
    });
    expect(document.scanners.find((s) => s.id === "dirgha-builtin-secrets")?.version).toBe(
      dirghaPackageVersion(),
    );
    expect(document.census.filesScannedByBuiltinSecrets).toBeGreaterThanOrEqual(2);
    expect(document.summary.total).toBe(document.findings.length);
    expect(document.summary.total).toBeGreaterThanOrEqual(2);

    for (const finding of document.findings as Array<Record<string, unknown>>) {
      expect(finding.state).toBe("present");
      expect(finding.path).toBeNull();
      expect(finding.stateSupport).toMatchObject({ kind: "scanner_output" });
    }
  });

  it("records skipped scanners in the census instead of dropping them", async () => {
    const dir = makeRepo({ "app.ts": "export const ok = true;\n" });
    const report = await runArnikoScan({
      targetDir: dir,
      scanners: ["dirgha-builtin-secrets", "trivy"],
      runner: missingRunner,
    });
    const document = scanReportToFindingsDocument(report);
    expect(validateArnikoFindingsDocument(document)).toEqual([]);
    expect(document.coverage.skippedScanners).toEqual(["trivy"]);
    expect(document.scanners.find((s) => s.id === "trivy")).toMatchObject({
      status: "skipped",
      version: null,
      skipReason: "cli_missing",
    });
  });
});

describe("SARIF export", () => {
  it("uses the live package version as the driver version, not a stale literal", async () => {
    const dir = makeRepo({ "leak.ts": `export const k = "${FAKE_AWS_KEY}";\n` });
    const report = await runArnikoScan({
      targetDir: dir,
      scanners: ["dirgha-builtin-secrets"],
    });
    const sarif = toSarifV210(report) as {
      runs: Array<{ tool: { driver: { version?: string } }; invocations: Array<{ properties: Record<string, unknown> }> }>;
    };
    expect(sarif.runs[0]?.tool.driver.version).toBe(dirghaPackageVersion());
    expect(sarif.runs[0]?.tool.driver.version).not.toBe("2.1.2");
    expect(sarif.runs[0]?.invocations[0]?.properties.scannerVersion).toBe(
      ARNIKO_BUILTIN_SCANNER_VERSION,
    );
  });

  it("does not report a scanner that never ran as executionSuccessful", async () => {
    const dir = makeRepo({ "leak.ts": `export const k = "${FAKE_AWS_KEY}";\n` });
    const report = await runArnikoScan({ targetDir: dir, runner: missingRunner });
    const sarif = toSarifV210(report) as {
      runs: Array<{ invocations: Array<{ executionSuccessful: boolean; properties: { status: string } }> }>;
    };
    const skipped = sarif.runs.filter((run) => run.invocations[0]?.properties.status === "skipped_cli_missing");
    expect(skipped.length).toBeGreaterThan(0);
    for (const run of skipped) expect(run.invocations[0]?.executionSuccessful).toBe(false);
    const completed = sarif.runs.filter((run) => run.invocations[0]?.properties.status === "completed");
    for (const run of completed) expect(run.invocations[0]?.executionSuccessful).toBe(true);
  });
});
