/**
 * Independent read-only audit session.
 */

import { afterEach, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  matchWitnessOutput,
  validateAuditReport,
  runIndependentAudit,
  workspaceDigest,
  createAuditSessionTool,
  type AuditSubmission,
} from "../independent-audit.js";
import type { AgentEvent, Provider, StreamRequest } from "../../kernel/types.js";

const dirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "audit-test-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function toolProvider(
  buildInput: (req: StreamRequest) => { name: string; input: Record<string, unknown> },
): Provider & { calls: number } {
  const provider = {
    id: "fake",
    calls: 0,
    supportsTools: () => true,
    supportsThinking: () => false,
    async *stream(req: StreamRequest): AsyncIterable<AgentEvent> {
      provider.calls += 1;
      const step = buildInput(req);
      const id = `audit-call-${provider.calls}`;
      yield { type: "toolcall_start", id, name: step.name };
      yield { type: "toolcall_delta", id, deltaJson: JSON.stringify(step.input) };
      yield { type: "toolcall_end", id, input: step.input };
      yield { type: "usage", inputTokens: 1, outputTokens: 1 };
    },
  };
  return provider;
}

const REQUEST =
  "The config loader must reject missing keys and never silently continue. " +
  "Reproduce with: echo hello-audit";

function validReport(): AuditSubmission {
  return {
    verdict: "fail",
    summary: "missing key handling is not enforced",
    findings: [
      {
        id: "f1",
        severity: "P1",
        title: "missing key accepted",
        quote: "must reject missing keys",
        authority: "git show main:docs/architecture.md",
        witness: {
          command: "echo hello-audit",
          expectedExitCode: 0,
          expectedOutput: "hello-audit",
        },
      },
    ],
  };
}

describe("witness output matcher", () => {
  it("matches a normalised substring first", () => {
    expect(matchWitnessOutput("all  tests   passed", "tests passed")).toEqual({
      matched: true,
      tier: "exact-substring",
    });
  });

  it("matches when at least half of the expected lines appear", () => {
    const result = matchWitnessOutput("alpha line\nbeta line\nother", "alpha line\nbeta line\nmissing line");
    expect(result).toEqual({ matched: true, tier: "line-overlap" });
  });

  it("reconciles numeric counts as the third tier", () => {
    const actual = "summary: 3 passed, 12 total";
    const expected = "12 total / 3 passed";
    const result = matchWitnessOutput(actual, expected);
    expect(result.tier === "count-reconcile" || result.tier === "exact-substring").toBe(true);
    expect(result.matched).toBe(true);
  });

  it("fails when nothing matches", () => {
    expect(matchWitnessOutput("something else", "expected text")).toEqual({
      matched: false,
      tier: "none",
    });
  });
});

describe("report validation", () => {
  it("accepts a report with a verbatim quote and authority outside the change set", () => {
    expect(validateAuditReport(validReport(), { request: REQUEST, changeSet: ["src/config.ts"] })).toEqual([]);
  });

  it("rejects a quote that is not verbatim in the request", () => {
    const report = validReport();
    report.findings[0]!.quote = "invented quote";
    const issues = validateAuditReport(report, { request: REQUEST, changeSet: [] });
    expect(issues.map((issue) => issue.code)).toContain("verbatim_quote");
  });

  it("rejects authority inside the change set", () => {
    const report = validReport();
    report.findings[0]!.authority = "src/config.ts";
    const issues = validateAuditReport(report, { request: REQUEST, changeSet: ["src/config.ts"] });
    expect(issues.map((issue) => issue.code)).toContain("authority_in_changeset");
  });
});

describe("runIndependentAudit", () => {
  it("runs a read-only audit, re-runs witnesses and saves the report", async () => {
    const cwd = tempDir();
    writeFileSync(join(cwd, "notes.txt"), "hello", "utf8");
    const auditsDir = tempDir();
    const provider = toolProvider(() => ({
      name: "submit_report",
      input: validReport() as unknown as Record<string, unknown>,
    }));

    const { report, savedPath } = await runIndependentAudit({
      request: REQUEST,
      cwd,
      provider,
      model: "fake/model",
      changeSet: ["src/config.ts"],
      auditsDir,
      maxTurns: 4,
    });

    expect(report.schema).toBe("dirgha.audit/1");
    expect(report.validation.valid).toBe(true);
    expect(report.verdict).toBe("fail");
    expect(report.witnesses).toHaveLength(1);
    expect(report.witnesses[0]).toMatchObject({ matched: true, exitCode: 0 });
    expect(report.error).toBeUndefined();
    expect(existsSync(savedPath)).toBe(true);
    expect(JSON.parse(readFileSync(savedPath, "utf8")).id).toBe(report.id);
  });

  it("allows one rework round for an invalid report", async () => {
    const cwd = tempDir();
    const auditsDir = tempDir();
    const provider = toolProvider((req) => {
      const alreadyReworked = req.messages.some((message) =>
        JSON.stringify(message.content).includes("failed mechanical validation"),
      );
      if (alreadyReworked) {
        return { name: "submit_report", input: validReport() as unknown as Record<string, unknown> };
      }
      const invalid = validReport();
      invalid.findings[0]!.quote = "not in the request";
      return { name: "submit_report", input: invalid as unknown as Record<string, unknown> };
    });

    const { report } = await runIndependentAudit({
      request: REQUEST,
      cwd,
      provider,
      model: "fake/model",
      auditsDir,
      maxTurns: 4,
    });

    expect(report.reworkRounds).toBe(1);
    expect(report.validation.valid).toBe(true);
    expect(report.error).toBeUndefined();
  });

  it("denies write tools and detects no workspace mutation", async () => {
    const cwd = tempDir();
    const auditsDir = tempDir();
    let call = 0;
    const provider = toolProvider(() => {
      call += 1;
      if (call === 1) {
        return { name: "fs_write", input: { path: "mutated.txt", content: "nope" } };
      }
      return { name: "submit_report", input: validReport() as unknown as Record<string, unknown> };
    });

    const { report } = await runIndependentAudit({
      request: REQUEST,
      cwd,
      provider,
      model: "fake/model",
      auditsDir,
      maxTurns: 4,
    });

    expect(existsSync(join(cwd, "mutated.txt"))).toBe(false);
    expect(report.error).toBeUndefined();
    expect(report.validation.valid).toBe(true);
  });

  it("exposes an opt-in audit_session tool", async () => {
    const cwd = tempDir();
    const auditsDir = tempDir();
    const provider = toolProvider(() => ({
      name: "submit_report",
      input: validReport() as unknown as Record<string, unknown>,
    }));
    const tool = createAuditSessionTool({
      providerFor: () => provider,
      model: "fake/model",
      auditsDir,
    });
    const result = await tool.execute(
      { request: REQUEST, change_set: ["src/config.ts"] },
      {
        cwd,
        env: {},
        sessionId: "audit-tool-test",
        signal: new AbortController().signal,
        sandbox: null,
        sandboxMode: "off",
      } as never,
    );
    expect(result.isError).toBe(false);
    expect((result.metadata as { valid: boolean }).valid).toBe(true);
  });

  it("workspace digest changes when a file changes", async () => {
    const cwd = tempDir();
    writeFileSync(join(cwd, "a.txt"), "one", "utf8");
    const before = await workspaceDigest(cwd);
    writeFileSync(join(cwd, "a.txt"), "two", "utf8");
    const after = await workspaceDigest(cwd);
    expect(before).not.toBe(after);
  });
});

describe("witness and authority guards", () => {
  it("rejects a witness command that is not quoted from the request", () => {
    const report = validReport();
    report.findings[0]!.witness = { command: "rm -rf /tmp/anything", expectedExitCode: 0 };
    const issues = validateAuditReport(report, { request: REQUEST, changeSet: ["src/config.ts"] });
    expect(issues.map((issue) => issue.code)).toContain("witness_not_in_request");
  });

  it("rejects a git-show authority whose path is in the change set", () => {
    const report = validReport();
    report.findings[0]!.authority = "git show main:src/config.ts";
    const issues = validateAuditReport(report, { request: REQUEST, changeSet: ["src/config.ts"] });
    expect(issues.map((issue) => issue.code)).toContain("authority_in_changeset");
  });

  it("normalises authority paths before comparing them with the change set", () => {
    const report = validReport();
    report.findings[0]!.authority = "src/../src/config.ts";
    const issues = validateAuditReport(report, { request: REQUEST, changeSet: ["src/config.ts"] });
    expect(issues.map((issue) => issue.code)).toContain("authority_in_changeset");
  });

  it("rejects a line-numbered authority inside the change set", () => {
    const report = validReport();
    report.findings[0]!.authority = "src/config.ts:42";
    const issues = validateAuditReport(report, { request: REQUEST, changeSet: ["src/config.ts"] });
    expect(issues.map((issue) => issue.code)).toContain("authority_in_changeset");
  });

  it("rejects a witness command that is not on the read-only allowlist", () => {
    const report = validReport();
    report.findings[0]!.witness = { command: "rm -rf tmp", expectedExitCode: 0 };
    const issues = validateAuditReport(report, {
      request: `${REQUEST}; also rm -rf tmp`,
      changeSet: ["src/config.ts"],
    });
    expect(issues.map((issue) => issue.code)).toContain("unsafe_witness_command");
  });

  it("rejects a finding without a valid severity", () => {
    const report = validReport();
    report.findings[0]!.severity = "P9" as never;
    const issues = validateAuditReport(report, { request: REQUEST, changeSet: ["src/config.ts"] });
    expect(issues.map((issue) => issue.code)).toContain("invalid_severity");
  });

  it("accepts a git-show authority outside the change set", () => {
    const report = validReport();
    report.findings[0]!.authority = "git show main:docs/architecture.md";
    const issues = validateAuditReport(report, { request: REQUEST, changeSet: ["src/config.ts"] });
    expect(issues).toEqual([]);
  });
});

describe("witness expectations", () => {
  it("requires both the exit code and the output to match when both are claimed", async () => {
    const cwd = tempDir();
    const auditsDir = tempDir();
    const provider = toolProvider(() => {
      const report = validReport();
      report.findings[0]!.witness = {
        command: "echo hello-audit",
        expectedExitCode: 0,
        expectedOutput: "something-else",
      };
      return { name: "submit_report", input: report as unknown as Record<string, unknown> };
    });
    const { report } = await runIndependentAudit({
      request: REQUEST,
      cwd,
      provider,
      model: "fake/model",
      auditsDir,
      maxTurns: 4,
    });
    expect(report.witnesses[0]).toMatchObject({ matched: false, tier: "none" });
  });

  it("does not run witnesses for an invalid report", async () => {
    const cwd = tempDir();
    const auditsDir = tempDir();
    let calls = 0;
    const provider = toolProvider(() => {
      calls += 1;
      const report = validReport();
      report.findings[0]!.quote = "not in the request";
      return { name: "submit_report", input: report as unknown as Record<string, unknown> };
    });
    const { report } = await runIndependentAudit({
      request: REQUEST,
      cwd,
      provider,
      model: "fake/model",
      auditsDir,
      maxTurns: 4,
    });
    expect(report.error).toBe("INVALID_REPORT");
    expect(report.witnesses).toEqual([]);
    expect(calls).toBeGreaterThan(0);
  });
});
