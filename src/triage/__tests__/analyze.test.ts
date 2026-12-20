import { describe, expect, it } from "vitest";
import { analyzeCiLog } from "../index.js";

describe("analyzeCiLog", () => {
  it("parses GitHub Actions step logs, groups duplicate annotations and redacts secrets", () => {
    const log = [
      "2026-12-19T10:00:00.000Z ##[group]Run npm test",
      "2026-12-19T10:00:01.000Z src/main.ts(3,13): error TS2304: Cannot find name 'add'.",
      "2026-12-19T10:00:01.000Z ##[error]src/main.ts(3,13): error TS2304: Cannot find name 'add'.",
      "2026-12-19T10:00:01.000Z ##[error]Process completed with exit code 1.",
      "2026-12-19T10:00:01.000Z token: ghp_abcdefghijklmnopqrstuvwxyz123456",
      "2026-12-19T10:00:01.000Z ##[endgroup]",
    ].join("\n");

    const result = analyzeCiLog(log);
    expect(result.status).toBe("diagnosed");
    expect(result.failingStep).toBe("npm test");
    expect(result.diagnoses).toHaveLength(1);
    const d = result.diagnoses[0]!;
    expect(d.errorClass).toBe("type");
    expect(d.file).toBe("src/main.ts");
    expect(d.line).toBe(3);
    expect(d.column).toBe(13);
    expect(d.code).toBe("TS2304");
    expect(d.symbol).toBe("add");
    expect(d.occurrences).toBe(2);
    expect(d.step).toBe("npm test");
    expect(d.confidence).toBeGreaterThan(0.9);
    expect(d.excerpts.length).toBeGreaterThan(0);
    expect(d.excerpts.length).toBeLessThanOrEqual(3);
    expect(d.excerpts.join("\n")).toContain("Cannot find name 'add'");
    expect(result.stats.totalLines).toBe(6);
    expect(result.stats.parsedSignals).toBe(2);
    expect(result.stats.groupedSignals).toBe(1);
  });

  it("redacts secret values from excerpts without hiding the diagnosis", () => {
    const log = [
      "##[group]Run deploy",
      "Error: failed to authenticate with token=super-secret-value-123",
      "##[error]Process completed with exit code 1.",
    ].join("\n");
    const result = analyzeCiLog(log);
    expect(result.status).toBe("diagnosed");
    const text = JSON.stringify(result);
    expect(text).not.toContain("super-secret-value-123");
    expect(text).toContain("[REDACTED]");
    expect(result.stats.redacted).toBe(true);
  });

  it("parses Python tracebacks and pytest failures", () => {
    const traceback = [
      "Traceback (most recent call last):",
      '  File "app/calc.py", line 12, in divide',
      "    return a / b",
      "NameError: name 'b' is not defined",
    ].join("\n");
    const tb = analyzeCiLog(traceback);
    expect(tb.status).toBe("diagnosed");
    const d = tb.diagnoses[0]!;
    expect(d.errorClass).toBe("runtime");
    expect(d.file).toBe("app/calc.py");
    expect(d.line).toBe(12);
    expect(d.code).toBe("NameError");
    expect(d.symbol).toBe("b");

    const pytest = [
      "FAILED tests/test_calc.py::test_divide - AssertionError: expected 2",
      "=== 1 failed, 2 passed in 0.12s ===",
    ].join("\n");
    const pt = analyzeCiLog(pytest);
    expect(pt.status).toBe("diagnosed");
    expect(pt.diagnoses[0]!.errorClass).toBe("test");
    expect(pt.diagnoses[0]!.file).toBe("tests/test_calc.py");
    expect(pt.diagnoses[0]!.symbol).toBe("test_divide");
    expect(pt.diagnoses[0]!.message).toContain("AssertionError");
  });

  it("parses JavaScript test failures, lint diagnostics and build/dependency errors", () => {
    const js = [
      "##[group]Run vitest",
      "FAIL  src/sum.test.ts > adds numbers",
      " × adds numbers",
      "AssertionError: expected 3 to be 4",
    ].join("\n");
    const jsResult = analyzeCiLog(js);
    expect(jsResult.status).toBe("diagnosed");
    expect(jsResult.diagnoses.some((d) => d.errorClass === "test")).toBe(true);
    expect(jsResult.diagnoses.some((d) => d.file === "src/sum.test.ts")).toBe(true);
    expect(jsResult.diagnoses.some((d) => d.message.includes("expected 3 to be 4"))).toBe(true);

    const lint = "src/app.py:4:1: E501 line too long (120 > 88 characters)";
    const lintResult = analyzeCiLog(lint);
    expect(lintResult.status).toBe("diagnosed");
    expect(lintResult.diagnoses[0]!.errorClass).toBe("lint");
    expect(lintResult.diagnoses[0]!.code).toBe("E501");
    expect(lintResult.diagnoses[0]!.file).toBe("src/app.py");

    const build = "Module not found: Error: Can't resolve './missing' in '/repo/src'";
    const buildResult = analyzeCiLog(build);
    expect(buildResult.status).toBe("diagnosed");
    expect(buildResult.diagnoses[0]!.errorClass).toBe("dependency");
    expect(buildResult.diagnoses[0]!.symbol).toBe("./missing");
  });

  it("groups repeated identical errors and bounds the number of groups", () => {
    const lines: string[] = [];
    for (let i = 0; i < 30; i += 1) {
      lines.push(`src/f${i}.ts(${i + 1},1): error TS2304: Cannot find name 'missing${i}'.`);
    }
    const result = analyzeCiLog(lines.join("\n"), { maxDiagnoses: 5 });
    expect(result.status).toBe("diagnosed");
    expect(result.diagnoses).toHaveLength(5);
    expect(result.stats.groupedSignals).toBe(30);
    expect(result.stats.truncatedGroups).toBe(25);
  });

  it("is deterministic across repeated runs", () => {
    const log = [
      "src/a.ts(1,1): error TS2322: Type 'string' is not assignable to type 'number'.",
      "src/b.ts:2:3 - error TS2304: Cannot find name 'x'.",
    ].join("\n");
    expect(analyzeCiLog(log)).toEqual(analyzeCiLog(log));
  });

  it("returns honest unknown for unparseable, empty, or marker-only logs", () => {
    const prose = analyzeCiLog("the build had a bad day\nnothing specific to report");
    expect(prose.status).toBe("unknown");
    expect(prose.diagnoses).toEqual([]);
    expect(prose.reason).toBe("no_recognized_ci_failure_patterns");
    expect(prose.summary).toContain("unable to diagnose");

    const empty = analyzeCiLog("   \n");
    expect(empty.status).toBe("unknown");
    expect(empty.reason).toBe("empty_log");

    const markerOnly = analyzeCiLog("##[error]Process completed with exit code 1.");
    expect(markerOnly.status).toBe("unknown");
    expect(markerOnly.reason).toBe("failure_marker_without_diagnosable_error");
  });

  it("strips ANSI escapes before parsing", () => {
    const log = "\u001b[31msrc/x.ts(7,2): error TS1005: ';' expected.\u001b[0m";
    const result = analyzeCiLog(log);
    expect(result.status).toBe("diagnosed");
    expect(result.diagnoses[0]!.file).toBe("src/x.ts");
    expect(result.diagnoses[0]!.line).toBe(7);
  });
});
