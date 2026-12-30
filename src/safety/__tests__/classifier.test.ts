import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CLASSIFIER_MAX_IMPORT_BYTES,
  FindingTriageError,
  applyFindingTransition,
  classifyAction,
  combineWithModelAdvisory,
  importFindings,
  type ClassifiedFinding,
} from "../classifier.js";
import { createGuard, type GuardEngine } from "../guard/engine.js";
import { policySubcommand } from "../../cli/subcommands/policy.js";

async function workdir(): Promise<string> {
  return mkdtemp(join(tmpdir(), "dirgha-classifier-"));
}

function guardFor(cwd: string): GuardEngine {
  return createGuard({ cwd, homeDir: join(cwd, ".home") });
}

const sarif = JSON.stringify({
  version: "2.1.0",
  $schema: "https://json.schemastore.org/sarif-2.1.0.json",
  runs: [
    {
      tool: { driver: { name: "example-scan" } },
      results: [
        {
          ruleId: "SEC001",
          level: "error",
          message: { text: "hard-coded credential" },
          locations: [
            {
              physicalLocation: {
                artifactLocation: { uri: "src/config.ts" },
                region: { startLine: 12 },
              },
            },
          ],
        },
        {
          ruleId: "STYLE002",
          level: "warning",
          message: { text: "prefer const" },
        },
      ],
    },
  ],
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("deterministic classifier", () => {
  it("allows a read inside the workspace in observe mode", async () => {
    const cwd = await workdir();
    const result = classifyAction(guardFor(cwd), { tool: "read_file", target: "README.md" });
    expect(result.schema).toBe("dirgha.classifier.result.v1");
    expect(result.mode).toBe("observe");
    expect(result.observe).toBe(true);
    expect(result.verdict).toBe("allow");
    expect(result.allowed).toBe(true);
    expect(result.rationale).toContain("read");
    expect(result.failClosed).toBe(false);
  });

  it("asks for a write inside the workspace", async () => {
    const cwd = await workdir();
    const result = classifyAction(guardFor(cwd), { tool: "write_file", target: "src/app.ts" });
    expect(result.verdict).toBe("ask");
    expect(result.requiresApproval).toBe(true);
    expect(result.ruleIds.length).toBeGreaterThan(0);
  });

  it("denies a write outside the workspace", async () => {
    const cwd = await workdir();
    const result = classifyAction(guardFor(cwd), { tool: "write_file", target: "../escape.txt" });
    expect(result.verdict).toBe("deny");
    expect(result.allowed).toBe(false);
    expect(result.requiresApproval).toBe(false);
  });

  it("fails closed on an unknown tool", async () => {
    const cwd = await workdir();
    const result = classifyAction(guardFor(cwd), { tool: "mystery_tool", target: "anything" });
    expect(result.verdict).toBe("deny");
    expect(result.allowed).toBe(false);
    expect(result.failClosed).toBe(true);
  });

  it("fails closed on malformed input", async () => {
    const cwd = await workdir();
    const engine = guardFor(cwd);
    expect(classifyAction(engine, { tool: "", target: "x" }).verdict).toBe("deny");
    expect(
      classifyAction(engine, { tool: "read_file", target: "x" as string, action: "nope" as never })
        .verdict,
    ).toBe("deny");
    const malformedDiff = classifyAction(engine, {
      tool: "read_file",
      target: "README.md",
      diff: [{ path: "" }],
    });
    expect(malformedDiff.verdict).toBe("deny");
    expect(malformedDiff.failClosed).toBe(true);
  });

  it("fails closed when the policy engine throws", async () => {
    const throwing: GuardEngine = {
      cwd: "/tmp",
      policyVersion: "v1",
      loadedRules: { rules: [], errors: [], failClosed: false, counts: { builtin: 0, user: 0, project: 0, session: 0 } },
      allowedTools: [],
      check() {
        throw new Error("wasm gate unavailable");
      },
      explain() {
        throw new Error("wasm gate unavailable");
      },
      failClosed() {
        throw new Error("wasm gate unavailable");
      },
    };
    const result = classifyAction(throwing, { tool: "read_file", target: "a.txt" });
    expect(result.verdict).toBe("deny");
    expect(result.failClosed).toBe(true);
    expect(result.errors.join(" ")).toContain("engine_error");
  });

  it("takes the strictest verdict across a diff", async () => {
    const cwd = await workdir();
    const result = classifyAction(guardFor(cwd), {
      tool: "apply_patch",
      target: "src/ok.ts",
      diff: [{ path: "src/ok.ts" }, { path: "../outside.ts" }],
    });
    expect(result.verdict).toBe("deny");
  });

  it("enforce mode still reports deny and never auto-approves on error", async () => {
    const cwd = await workdir();
    const engine = guardFor(cwd);
    const denied = classifyAction(engine, {
      tool: "write_file",
      target: "../escape.txt",
      mode: "enforce",
    });
    expect(denied.mode).toBe("enforce");
    expect(denied.observe).toBe(false);
    expect(denied.verdict).toBe("deny");
    const allowed = classifyAction(engine, {
      tool: "read_file",
      target: "README.md",
      mode: "enforce",
    });
    expect(allowed.allowed).toBe(true);
  });

  it("is deterministic across repeated calls", async () => {
    const cwd = await workdir();
    const engine = guardFor(cwd);
    const a = classifyAction(engine, { tool: "write_file", target: "src/a.ts" });
    const b = classifyAction(engine, { tool: "write_file", target: "src/a.ts" });
    expect({ ...a, traceId: undefined }).toEqual({ ...b, traceId: undefined });
  });

  it("model advisory can escalate but never lower or approve unknown", async () => {
    const cwd = await workdir();
    const engine = guardFor(cwd);
    const allowed = classifyAction(engine, { tool: "read_file", target: "README.md" });
    expect(combineWithModelAdvisory(allowed, { verdict: "deny" }).verdict).toBe("deny");
    expect(combineWithModelAdvisory(allowed, { verdict: "ask" }).verdict).toBe("ask");
    expect(combineWithModelAdvisory(allowed, { verdict: "allow" }).verdict).toBe("allow");

    const denied = classifyAction(engine, { tool: "write_file", target: "../escape.txt" });
    expect(combineWithModelAdvisory(denied, { verdict: "allow" }).verdict).toBe("deny");

    const unknown = combineWithModelAdvisory(allowed, { verdict: "unknown" });
    expect(unknown.verdict).toBe("deny");
    expect(unknown.failClosed).toBe(true);
    const error = combineWithModelAdvisory(allowed, { verdict: "error" });
    expect(error.verdict).toBe("deny");
    expect(error.allowed).toBe(false);
  });
});

describe("findings import", () => {
  it("imports SARIF 2.1.0 findings with attribution and stable ids", () => {
    const first = importFindings(sarif, { source: "scan/ci" });
    expect(first.format).toBe("sarif");
    expect(first.imported).toBe(2);
    expect(first.rejected).toEqual([]);
    expect(first.sourceDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(first.findings[0]).toMatchObject({
      source: "scan/ci",
      ruleId: "SEC001",
      severity: "critical",
      message: "hard-coded credential",
      path: "src/config.ts",
      line: 12,
      state: "open",
    });
    expect(first.findings[1]).toMatchObject({ ruleId: "STYLE002", severity: "medium" });
    expect(first.findings[1]!.path).toBeUndefined();
    const second = importFindings(sarif, { source: "scan/ci" });
    expect(second.findings.map((f) => f.id)).toEqual(first.findings.map((f) => f.id));
  });

  it("imports JSON findings and rejects malformed entries individually", () => {
    const raw = JSON.stringify({
      findings: [
        { id: "R1", severity: "high", message: "unsafe eval", path: "src/a.ts", line: 3 },
        { ruleId: "R2", message: "" },
        "not-an-object",
      ],
    });
    const result = importFindings(raw, { source: "local" });
    expect(result.format).toBe("json");
    expect(result.imported).toBe(1);
    expect(result.rejected.map((r) => r.index)).toEqual([1, 2]);
    expect(result.findings[0]).toMatchObject({ ruleId: "R1", severity: "high", line: 3 });
  });

  it("refuses oversized input and missing attribution", () => {
    const huge = "x".repeat(CLASSIFIER_MAX_IMPORT_BYTES + 10);
    expect(() => importFindings(huge, { source: "ci" })).toThrow(FindingTriageError);
    expect(() => importFindings("[]", { source: "  " })).toThrow(FindingTriageError);
    expect(() => importFindings("{not json", { source: "ci" })).toThrow(FindingTriageError);
  });

  it("respects a caller-supplied maxFindings bound", () => {
    const raw = JSON.stringify(
      Array.from({ length: 5 }, (_, i) => ({ ruleId: `R${i}`, message: `m${i}` })),
    );
    const result = importFindings(raw, { source: "ci", maxFindings: 2 });
    expect(result.findings).toHaveLength(2);
    expect(result.rejected.length).toBe(3);
  });
});

describe("finding triage", () => {
  const base = importFindings(sarif, { source: "scan/ci" }).findings;

  it("records actor, reason and history on each legal transition", () => {
    const first = base[0]!;
    const step1 = applyFindingTransition(base, {
      id: first.id,
      to: "acknowledged",
      actor: "reviewer-1",
      reason: "confirmed in triage",
      now: "2026-12-30T00:00:00.000Z",
    });
    expect(step1.updated.state).toBe("acknowledged");
    expect(step1.updated.history).toEqual([
      {
        at: "2026-12-30T00:00:00.000Z",
        actor: "reviewer-1",
        reason: "confirmed in triage",
        from: "open",
        to: "acknowledged",
      },
    ]);
    const step2 = applyFindingTransition(step1.findings, {
      id: first.id,
      to: "resolved",
      actor: "reviewer-2",
      reason: "fixed in patch",
      now: "2026-12-30T01:00:00.000Z",
    });
    expect(step2.updated.state).toBe("resolved");
    expect(step2.updated.history).toHaveLength(2);
  });

  it("never mutates the original findings or their source fields", () => {
    const snapshot = JSON.parse(JSON.stringify(base)) as ClassifiedFinding[];
    const first = base[0]!;
    const { findings } = applyFindingTransition(base, {
      id: first.id,
      to: "dismissed",
      actor: "reviewer-1",
      reason: "false positive",
    });
    expect(base).toEqual(snapshot);
    expect(findings).not.toBe(base);
    const updated = findings.find((f) => f.id === first.id)!;
    expect(updated.source).toBe(first.source);
    expect(updated.sourceDigest).toBe(first.sourceDigest);
    expect(updated.fingerprint).toBe(first.fingerprint);
    expect(updated.message).toBe(first.message);
  });

  it("rejects illegal transitions and missing actor or reason", () => {
    const first = base[0]!;
    expect(() =>
      applyFindingTransition(base, { id: first.id, to: "open", actor: "a", reason: "r" }),
    ).toThrow(FindingTriageError);
    expect(() =>
      applyFindingTransition(base, { id: first.id, to: "acknowledged", actor: "", reason: "r" }),
    ).toThrow(FindingTriageError);
    expect(() =>
      applyFindingTransition(base, { id: first.id, to: "acknowledged", actor: "a", reason: " " }),
    ).toThrow(FindingTriageError);
    expect(() =>
      applyFindingTransition(base, { id: "fnd_missing", to: "acknowledged", actor: "a", reason: "r" }),
    ).toThrow(FindingTriageError);
    const resolved = applyFindingTransition(base, {
      id: first.id,
      to: "resolved",
      actor: "a",
      reason: "r",
    }).findings;
    expect(() =>
      applyFindingTransition(resolved, { id: first.id, to: "acknowledged", actor: "a", reason: "r" }),
    ).toThrow(FindingTriageError);
  });
});

describe("policy classify CLI", () => {
  it("classifies an action as JSON", async () => {
    const cwd = await workdir();
    const write = vi.spyOn(process.stdout, "write").mockReturnValue(true);
    const code = await policySubcommand.run(
      ["classify", "--tool=read_file", "--target=README.md", "--json"],
      { cwd },
    );
    expect(code).toBe(0);
    const parsed = JSON.parse(write.mock.calls.map((c) => String(c[0])).join("")) as {
      verdict: string;
      mode: string;
    };
    expect(parsed.mode).toBe("observe");
    expect(parsed.verdict).toBe("allow");
  });

  it("imports, lists and triages findings in the project store", async () => {
    const cwd = await workdir();
    await mkdir(join(cwd, "reports"), { recursive: true });
    await writeFile(join(cwd, "reports", "scan.sarif"), sarif);
    const out: string[] = [];
    vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => {
      out.push(String(chunk));
      return true;
    });

    expect(
      await policySubcommand.run(
        ["findings", "import", "reports/scan.sarif", "--source=scan/ci", "--json"],
        { cwd },
      ),
    ).toBe(0);
    const imported = JSON.parse(out.join("")) as { imported: number; total: number };
    expect(imported.imported).toBe(2);
    expect(imported.total).toBe(2);

    out.length = 0;
    expect(await policySubcommand.run(["findings", "list", "--json"], { cwd })).toBe(0);
    const listed = JSON.parse(out.join("")) as { findings: ClassifiedFinding[] };
    expect(listed.findings).toHaveLength(2);
    const id = listed.findings[0]!.id;

    out.length = 0;
    expect(
      await policySubcommand.run(
        ["findings", "triage", id, "--to=acknowledged", "--actor=reviewer-1", "--reason=triaged", "--json"],
        { cwd },
      ),
    ).toBe(0);
    expect((JSON.parse(out.join("")) as ClassifiedFinding).state).toBe("acknowledged");

    out.length = 0;
    expect(
      await policySubcommand.run(
        ["findings", "triage", id, "--to=acknowledged", "--actor=reviewer-1", "--reason=again"],
        { cwd },
      ),
    ).toBe(1);
  });
});
