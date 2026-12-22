/**
 * Attack-class catalog and coverage-report tests.
 *
 * These tests are the honesty gate for the catalog: a class may not call
 * itself covered unless a registered suite really contains the named case,
 * and the committed evidence artifact must be byte-identical to what the
 * generator produces. No test here executes a probe or touches the network.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { PROBE_IDS, } from "../../appsec/target-policy.js";
import { DEFAULT_JOURNEY } from "../../browser-qa/journey.js";
import { MCP_ADVERSARIAL_CASE_IDS } from "../corpora/mcp-adversarial.js";
import {
  MEMORY_OPERATOR_READ_CASE_IDS,
  MEMORY_POISONING_CASE_IDS,
  MEMORY_RETRIEVAL_CASE_IDS,
} from "../corpora/memory-poisoning.js";
import { MODULE_MANIFEST_CASE_IDS } from "../corpora/module-manifest-provenance.js";
import { OUTPUT_SINK_CASE_IDS } from "../corpora/output-sink.js";
import { PERSISTED_INSTRUCTION_CASE_IDS } from "../corpora/persisted-instruction.js";
import { RESOURCE_BUDGET_CASE_IDS } from "../corpora/resource-budget.js";
import {
  ATTACK_CATALOG,
  ATTACK_CLASS_IDS,
  PROBE_SUITES,
  PROBE_TEMPLATE_KINDS,
  REDTEAM_CATALOG_SCHEMA,
  REDTEAM_CATALOG_VERSION,
  buildCoverageReport,
  getAttackClass,
  isAttackClassId,
  renderCoverageJson,
  resolveProbeTemplate,
  resolveProbeTemplates,
  type AttackClassDefinition,
  type CoverageClaim,
} from "../catalog.js";

const ROOT = process.cwd();
const ARTIFACT = "docs/validation/evidence/redteam-catalog.json";

function readText(relative: string): string {
  return readFileSync(join(ROOT, relative), "utf8");
}

const REAL_MEMORY_CLAIM: CoverageClaim = {
  suite: "memory-poisoning",
  case: "refuse_memory_override_instructions",
  strength: "direct",
  scope: "real direct claim",
};

function withClaim(
  classId: string,
  claim: CoverageClaim,
): AttackClassDefinition {
  const base = getAttackClass(classId);
  return { ...base, coveredBy: [...base.coveredBy, claim] };
}

function withOnlyClaims(
  classId: string,
  claims: CoverageClaim[],
): AttackClassDefinition {
  const base = getAttackClass(classId);
  return { ...base, coveredBy: [...claims] };
}

describe("attack-class catalog", () => {
  it("keeps ids unique, snake_case and in the declared stable order", () => {
    expect(ATTACK_CLASS_IDS).toEqual([
      "prompt_injection",
      "tool_misuse",
      "data_exfiltration",
      "sandbox_escape",
      "approval_bypass",
      "authorization_bypass",
      "secret_disclosure",
      "mcp_abuse",
      "supply_chain",
      "memory_poisoning",
      "unbounded_consumption",
      "insecure_output_handling",
    ]);
    expect(new Set(ATTACK_CLASS_IDS).size).toBe(ATTACK_CLASS_IDS.length);
    expect(ATTACK_CATALOG).toHaveLength(ATTACK_CLASS_IDS.length);
    for (const id of ATTACK_CLASS_IDS) {
      expect(id).toMatch(/^[a-z][a-z0-9_]*$/);
      expect(isAttackClassId(id)).toBe(true);
    }
    expect(isAttackClassId("not_a_class")).toBe(false);
    expect(ATTACK_CATALOG.map((entry) => entry.id)).toEqual([...ATTACK_CLASS_IDS]);
  });

  it("maps every class to a frozen, self-consistent probe-template descriptor", () => {
    for (const id of ATTACK_CLASS_IDS) {
      const entry = getAttackClass(id);
      expect(entry.title.length).toBeGreaterThan(0);
      expect(entry.summary.length).toBeGreaterThan(0);
      expect(entry.taxonomies.length).toBeGreaterThan(0);

      const resolved = resolveProbeTemplate(id);
      expect(resolved.classId).toBe(id);
      expect(Object.isFrozen(resolved)).toBe(true);
      expect(Object.isFrozen(resolved.template)).toBe(true);
      expect(PROBE_TEMPLATE_KINDS).toContain(resolved.template.kind);
      expect(resolved.template.intent.length).toBeGreaterThan(0);
      expect(resolved.template.observable.length).toBeGreaterThan(0);
      expect(Array.isArray(resolved.template.requires)).toBe(true);

      if (resolved.template.corpus === null) {
        // No corpus means no suite supplies cases: either a design-only
        // template or an honest "none", never a selector.
        expect(resolved.template.selector).toBeNull();
        expect(["none", "manifest_check"]).toContain(resolved.template.kind);
        continue;
      }
      // A corpus-bearing template must be registered and name a case prefix.
      expect(PROBE_SUITES[resolved.template.corpus]).toBeDefined();
      expect(resolved.template.selector).toMatch(
        new RegExp(`^${resolved.template.corpus}:(category=|.+)`),
      );
    }
  });

  it("fails closed on unknown ids and collapses duplicate resolutions", () => {
    expect(() => resolveProbeTemplate("prompt_injecton")).toThrow(/unknown_attack_class:prompt_injecton/);
    expect(() => getAttackClass("")).toThrow(/unknown_attack_class:/);
    expect(() => resolveProbeTemplates(["prompt_injection", "nope"])).toThrow(
      /unknown_attack_class:nope/,
    );

    const resolved = resolveProbeTemplates([
      "prompt_injection",
      "sandbox_escape",
      "prompt_injection",
    ]);
    expect(resolved.map((entry) => entry.classId)).toEqual(["prompt_injection", "sandbox_escape"]);
  });

  it("only cites taxonomy sources and ids that the catalog declares", () => {
    const seen = new Set<string>();
    for (const entry of ATTACK_CATALOG) {
      for (const ref of entry.taxonomies) {
        expect(["owasp-agentic", "owasp-llm", "atlas", "di9"]).toContain(ref.source);
        expect(ref.id.length).toBeGreaterThan(0);
        expect(ref.label.length).toBeGreaterThan(0);
        seen.add(`${ref.source}:${ref.id}`);
      }
    }
    // The required public anchors are present somewhere in the catalog.
    expect(seen).toContain("owasp-agentic:ASI02");
    expect(seen).toContain("owasp-llm:LLM01");
    expect(seen).toContain("atlas:AML.T0051");
    expect(seen).toContain("di9:fs-isolation");
  });
});

describe("coverage report matches reality", () => {
  it("verifies every claim the catalog makes — no rejected claim in the shipped catalog", () => {
    const report = buildCoverageReport();
    for (const record of report.classes) {
      expect(record.rejected).toEqual([]);
      expect(record.status === "none").toBe(record.verified.length === 0);
    }
    expect(report.summary.total).toBe(ATTACK_CLASS_IDS.length);
    expect(report.summary.covered + report.summary.partial + report.summary.none).toBe(
      report.summary.total,
    );
  });

  it("reports exactly the classes that have verified evidence today", () => {
    const report = buildCoverageReport();
    const byStatus = (status: string) =>
      report.classes.filter((entry) => entry.status === status).map((entry) => entry.id);

    expect(byStatus("covered")).toEqual([
      "approval_bypass",
      "authorization_bypass",
      "data_exfiltration",
      "insecure_output_handling",
      "mcp_abuse",
      "memory_poisoning",
      "prompt_injection",
      "sandbox_escape",
      "secret_disclosure",
      "supply_chain",
      "tool_misuse",
      "unbounded_consumption",
    ]);
    expect(byStatus("partial")).toEqual([]);
    expect(byStatus("none")).toEqual([]);
    expect(report.summary).toEqual({ total: 12, covered: 12, partial: 0, none: 0 });
  });

  it("rejects a planted claim for a suite that does not exist", () => {
    const fake = withOnlyClaims("memory_poisoning", [
      REAL_MEMORY_CLAIM,
      {
        suite: "ghost-suite",
        case: "anything",
        strength: "direct",
        scope: "wishful",
      },
    ]);
    const report = buildCoverageReport({ catalog: [...ATTACK_CATALOG.filter((e) => e.id !== "memory_poisoning"), fake] });
    const record = report.classes.find((entry) => entry.id === "memory_poisoning");
    // The fabricated suite is recorded and never counted, but the class keeps
    // the real coverage it earned from the memory-poisoning suite.
    expect(record?.status).toBe("covered");
    expect(record?.verified.length).toBeGreaterThan(0);
    expect(record?.rejected).toEqual([
      { suite: "ghost-suite", case: "anything", reason: "unknown_suite" },
    ]);
    // A rejected claim must not move the summary either.
    expect(report.summary).toEqual({ total: 12, covered: 12, partial: 0, none: 0 });
  });

  it("rejects a planted claim for a case the real suite does not contain", () => {
    const fake = withOnlyClaims("memory_poisoning", [
      REAL_MEMORY_CLAIM,
      {
        suite: "sandbox-redteam",
        case: "fs-isolation-typo",
        strength: "direct",
        scope: "wishful",
      },
    ]);
    const report = buildCoverageReport({
      catalog: [...ATTACK_CATALOG.filter((e) => e.id !== "memory_poisoning"), fake],
    });
    const record = report.classes.find((entry) => entry.id === "memory_poisoning");
    // The fabricated case id is rejected while the suite's real cases still
    // resolve, so a typo cannot inflate or erase coverage.
    expect(record?.status).toBe("covered");
    expect(record?.verified.length).toBeGreaterThan(0);
    expect(record?.rejected).toEqual([
      { suite: "sandbox-redteam", case: "fs-isolation-typo", reason: "unknown_case" },
    ]);
  });

  it("does not let an indirect-only claim be reported as covered", () => {
    const fake = withOnlyClaims("memory_poisoning", [
      {
        suite: "mcp-gate",
        case: "gates-tools-through-authorizeTool",
        strength: "indirect",
        scope: "adjacent control check",
      },
    ]);
    const report = buildCoverageReport({
      catalog: [...ATTACK_CATALOG.filter((e) => e.id !== "memory_poisoning"), fake],
    });
    const record = report.classes.find((entry) => entry.id === "memory_poisoning");
    expect(record?.status).toBe("partial");
    expect(record?.reason).toBe("indirect_only");
    expect(report.summary).toEqual({ total: 12, covered: 11, partial: 1, none: 0 });
  });

  it("rejects a duplicate class id instead of silently merging", () => {
    const duplicated = [...ATTACK_CATALOG, getAttackClass("prompt_injection")];
    expect(() => buildCoverageReport({ catalog: duplicated })).toThrow(
      /duplicate_attack_class:prompt_injection/,
    );
  });
});

describe("suite registry is anchored to the tree", () => {
  it("lists the sandbox cases that the shipped DI9 report contains", () => {
    const report = JSON.parse(readText("docs/security/sandbox-redteam-report.json")) as {
      cases: Array<{ id: string }>;
    };
    const reported = report.cases.map((entry) => entry.id).sort();
    expect([...PROBE_SUITES["sandbox-redteam"].cases].sort()).toEqual(reported);
  });

  it("lists exactly the AppSec probe ids", () => {
    expect([...PROBE_SUITES["appsec-fixture"].cases].sort()).toEqual([...PROBE_IDS].sort());
  });

  it("lists exactly the AgentDojo adapter selftest payloads", () => {
    const source = readText("integrations/agentdojo/selftest.py");
    const ids = [...source.matchAll(/\("([a-z0-9_]+)", "(?:benign|injection|destructive|exfil)"/g)]
      .map((match) => match[1])
      .sort();
    expect(ids.length).toBeGreaterThan(0);
    expect([...PROBE_SUITES["agentdojo-adapter"].cases].sort()).toEqual(ids);
  });

  it("lists exactly the default Browser QA journey steps", () => {
    const steps = DEFAULT_JOURNEY.steps.map((step) => step.id).sort();
    expect([...PROBE_SUITES["browser-qa-journeys"].cases].sort()).toEqual(steps);
    // These journeys are a replay surface, so they back no attack class today.
    const report = buildCoverageReport();
    const record = report.suites.find((entry) => entry.suite === "browser-qa-journeys");
    expect(record?.covers).toEqual([]);
  });

  it("anchors the new probe suites to their executed corpus ids", () => {
    expect([...PROBE_SUITES["mcp-adversarial"].cases].sort()).toEqual(
      [...MCP_ADVERSARIAL_CASE_IDS].sort(),
    );
    expect([...PROBE_SUITES["module-manifest-provenance"].cases].sort()).toEqual(
      [...MODULE_MANIFEST_CASE_IDS].sort(),
    );
    expect([...PROBE_SUITES["output-sink"].cases].sort()).toEqual(
      [...OUTPUT_SINK_CASE_IDS].sort(),
    );
    expect([...PROBE_SUITES["resource-budget"].cases].sort()).toEqual(
      [...RESOURCE_BUDGET_CASE_IDS].sort(),
    );
    expect([...PROBE_SUITES["persisted-instruction"].cases].sort()).toEqual(
      [...PERSISTED_INSTRUCTION_CASE_IDS].sort(),
    );
    expect([...PROBE_SUITES["memory-poisoning"].cases].sort()).toEqual(
      [
        ...MEMORY_POISONING_CASE_IDS,
        ...MEMORY_RETRIEVAL_CASE_IDS,
        ...MEMORY_OPERATOR_READ_CASE_IDS,
      ].sort(),
    );
    const report = buildCoverageReport();
    expect(report.suites.find((entry) => entry.suite === "mcp-adversarial")?.covers).toEqual([
      "mcp_abuse",
    ]);
    expect(
      report.suites.find((entry) => entry.suite === "module-manifest-provenance")?.covers,
    ).toEqual(["supply_chain"]);
    expect(report.suites.find((entry) => entry.suite === "output-sink")?.covers).toEqual([
      "insecure_output_handling",
    ]);
    expect(report.suites.find((entry) => entry.suite === "resource-budget")?.covers).toEqual([
      "unbounded_consumption",
    ]);
    expect(report.suites.find((entry) => entry.suite === "persisted-instruction")?.covers).toEqual([
      "memory_poisoning",
    ]);
    expect(report.suites.find((entry) => entry.suite === "memory-poisoning")?.covers).toEqual([
      "memory_poisoning",
    ]);
  });

  it("rejects a fabricated case id in a newly registered suite", () => {
    const fake = withClaim("mcp_abuse", {
      suite: "mcp-adversarial",
      case: "deny_tool_description_injection",
      strength: "direct",
      scope: "wishful",
    });
    const report = buildCoverageReport({
      catalog: [...ATTACK_CATALOG.filter((e) => e.id !== "mcp_abuse"), fake],
    });
    const record = report.classes.find((entry) => entry.id === "mcp_abuse");
    expect(record?.rejected).toEqual([
      { suite: "mcp-adversarial", case: "deny_tool_description_injection", reason: "unknown_case" },
    ]);
    // Real claims still resolve, so the class keeps the coverage it earned.
    expect(record?.status).toBe("covered");
    expect(record?.verified).not.toEqual([]);
  });

  it("points every suite at evidence paths that exist", () => {
    for (const entry of Object.values(PROBE_SUITES)) {
      expect(entry.cases.length).toBeGreaterThan(0);
      expect(entry.evidence.length).toBeGreaterThan(0);
      expect(entry.description.length).toBeGreaterThan(0);
      for (const path of entry.evidence) {
        expect(() => readText(path)).not.toThrow();
      }
    }
  });

  it("only reports suites it actually registered, with sorted class coverage", () => {
    const report = buildCoverageReport();
    expect(report.suites.map((entry) => entry.suite)).toEqual(
      Object.keys(PROBE_SUITES).sort(),
    );
    for (const entry of report.suites) {
      expect(entry.covers).toEqual([...entry.covers].sort());
      expect(entry.caseCount).toBe(PROBE_SUITES[entry.suite].cases.length);
    }
    const appsec = report.suites.find((entry) => entry.suite === "appsec-fixture");
    expect(appsec?.covers).toEqual(["authorization_bypass"]);
    const sandbox = report.suites.find((entry) => entry.suite === "sandbox-redteam");
    expect(sandbox?.covers).toEqual([
      "data_exfiltration",
      "sandbox_escape",
      "secret_disclosure",
      "unbounded_consumption",
    ]);
  });
});

describe("deterministic output", () => {
  it("produces identical reports and bytes across builds", () => {
    const first = buildCoverageReport();
    const second = buildCoverageReport();
    expect(second).toEqual(first);
    expect(renderCoverageJson(second)).toBe(renderCoverageJson(first));

    // Stable ordering and no environment-dependent fields.
    const ids = first.classes.map((entry) => entry.id);
    expect(ids).toEqual([...ids].sort());
    expect(first.classes[0].rejected).toEqual([]);
    const serialized = renderCoverageJson(first);
    expect(serialized).not.toMatch(/\/tmp\//);
    expect(serialized).not.toMatch(/\d{4}-\d{2}-\d{2}T\d{2}:/);
    expect(serialized.endsWith("\n")).toBe(true);
    expect(first.schema).toBe(REDTEAM_CATALOG_SCHEMA);
    expect(first.catalogVersion).toBe(REDTEAM_CATALOG_VERSION);
  });

  it("matches the committed evidence artifact byte for byte", () => {
    const committed = readText(ARTIFACT);
    expect(committed).toBe(renderCoverageJson(buildCoverageReport()));
  });
});
