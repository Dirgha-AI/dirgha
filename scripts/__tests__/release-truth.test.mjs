/**
 * Tests for scripts/release-truth.mjs — run with:
 *   node --test scripts/__tests__/release-truth.test.mjs
 *
 * Fixtures are temp repositories with a package.json, a module manifest, the
 * security and trust pack, and a generated evidence index. Each test plants
 * one kind of drift and asserts the gate names it.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { checkReleaseTruth } from "../release-truth.mjs";
import { buildEvidenceIndex, renderEvidenceIndex } from "../evidence-index.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = path.join(HERE, "..", "release-truth.mjs");
const REPO_ROOT = path.resolve(HERE, "..", "..");
const EVIDENCE = "scripts/__tests__/release-truth.test.mjs";

const MODULE_SCHEMA = JSON.stringify({
  $defs: {
    module: {
      required: [
        "id",
        "displayName",
        "repoAlias",
        "status",
        "version",
        "source",
        "verifiedAt",
        "license",
        "install",
        "detect",
      ],
      properties: { status: { enum: ["built-in", "bundled", "separate"] } },
    },
  },
});

const MANIFEST = {
  schema: "dirgha.modules.v1",
  updatedAt: "2026-12-27",
  modules: [
    {
      id: "dirgha",
      displayName: "Dirgha",
      repoAlias: "dirgha",
      role: "The computer",
      status: "built-in",
      version: "2.2.8",
      source: "package.json",
      verifiedAt: "2026-12-27",
      license: "Apache-2.0",
      install: "npm install -g @dirgha/code",
      detect: { kind: "builtin" },
    },
    {
      id: "guard",
      displayName: "Dirgha Guard (Lokahi)",
      repoAlias: "lokahi",
      role: "Policy engine",
      status: "bundled",
      version: "1.3.3",
      source: "docs/compatibility/manifest-2026-12-27.json: products.lokahi.packageVersion",
      verifiedAt: "2026-12-27",
      license: "Apache-2.0",
      install: "pip install lokahi",
      detect: { kind: "none" },
    },
    {
      id: "scan",
      displayName: "Dirgha Scan (Arniko)",
      repoAlias: "arniko",
      role: "Scanner",
      status: "separate",
      version: "0.3.0",
      source: "docs/compatibility/manifest-2026-12-27.json: products.arniko.packageVersion",
      verifiedAt: "2026-12-27",
      license: "Apache-2.0",
      install: "Source install from github.com/Dirgha-AI/arniko; `@dirgha/arniko` 0.3.0 npm package prepared, publish pending",
      detect: { kind: "none" },
    },
    {
      id: "pay",
      displayName: "Dirgha Pay (Abundance)",
      repoAlias: "abundance",
      role: "Spend authority",
      status: "separate",
      version: "0.1.1",
      source: "docs/compatibility/manifest-2026-12-27.json: products.abundance.packageVersion",
      verifiedAt: "2026-12-27",
      license: "Apache-2.0",
      install: "Source install from github.com/Dirgha-AI/abundance; `@dirgha/abundance` not yet published",
      detect: { kind: "none" },
    },
  ],
};

const COMPAT = {
  schema: "dirgha.compatibility.v1",
  releasedAt: "2026-12-27",
  dirgha: { version: "2.2.8", tag: "v2.2.8" },
  products: {
    arniko: { packageVersion: "0.3.0" },
    lokahi: { packageVersion: "1.3.3" },
    abundance: { packageVersion: "0.1.1" },
  },
};

function fixtureFiles() {
  const marker = `<!-- evidence: ${EVIDENCE} -->`;
  return {
    "package.json": JSON.stringify({ name: "fixture", version: "2.2.8" }),
    "package-lock.json": JSON.stringify({
      name: "fixture",
      version: "2.2.8",
      lockfileVersion: 3,
      packages: { "": { version: "2.2.8" } },
    }),
    "CHANGELOG.md": "# Changelog\n\n## [2.2.8] - 2026-12-21\n",
    "design/modules.schema.json": MODULE_SCHEMA,
    "modules.manifest.json": JSON.stringify(MANIFEST, null, 2),
    "docs/compatibility/manifest-2026-12-27.json": JSON.stringify(COMPAT, null, 2),
    "docs/compatibility/README.md": `# Compatibility\n\n${marker}\n\nSee manifest-2026-12-27.json.\n`,
    "docs/MODULES.md": [
      "# Dirgha modules",
      "",
      marker,
      "",
      "Canonical source: modules.manifest.json.",
      "",
      "| ID | Module | Repo alias | Status | Version | Licence | Install hint |",
      "|---|---|---|---|---|---|---|",
      "| `dirgha` | Dirgha | `dirgha` | built-in | 2.2.8 | Apache-2.0 | `npm install -g @dirgha/code` |",
      "| `guard` | Dirgha Guard (Lokahi) | `lokahi` | bundled | 1.3.3 | Apache-2.0 | `pip install lokahi` |",
      "| `scan` | Dirgha Scan (Arniko) | `arniko` | separate | 0.3.0 | Apache-2.0 | source install |",
      "| `pay` | Dirgha Pay (Abundance) | `abundance` | separate | 0.1.1 | Apache-2.0 | source install |",
      "",
    ].join("\n"),
    "docs/RELEASES.md": [
      "# Releases",
      "",
      marker,
      "",
      "Compatibility: docs/compatibility/README.md; module versions: modules.manifest.json.",
      "",
      "Separate modules install from their own package: `pip install lokahi`.",
      "",
    ].join("\n"),
    "docs/evidence-index.config.json": JSON.stringify({ maxOrphans: 0 }),
    "docs/security/OVERVIEW.md": `# Overview\n\n${marker}\n\nScope: \`CHANGELOG.md\`: \`2.2.8\`, 2026-12-21.\n`,
    "docs/security/DATA-FLOW.md": `# Data flow\n\n${marker}\n\nRelease: \`CHANGELOG.md\` 2.2.8.\n`,
    "docs/security/DISCLOSURE.md": `# Disclosure\n\n${marker}\n\n| Current release (see \`CHANGELOG.md\`: \`2.2.8\`, 2026-12-21) <!-- claim: version=2.2.8 --> | Supported. |\n`,
    "docs/security/QUESTIONNAIRE.md": `# Questionnaire\n\n${marker}\n\n*Last reviewed against \`CHANGELOG.md\` 2.2.8 (2026-12-21).*\n`,
    "docs/security/SECURITY-QUESTIONNAIRE.md": `# Security questionnaire\n\n${marker}\n\nScope: \`CHANGELOG.md\` 2.2.8; last reviewed 27 December 2026.\n`,
    "docs/security/SOC2-GAP.md": `# SOC 2 gap\n\n${marker}\n\nGap reading only.\n`,
    "docs/security/BENCHMARK-EVALUATION-PLAN.md": `# Benchmark plan\n\n${marker}\n\nPlan only.\n`,
    "docs/trust/SELF-EVALUATION.md": `# Self-evaluation\n\n${marker}\n\n**Release pointer:** \`CHANGELOG.md\` 2.2.8 (2026-12-21).\n`,
    "docs/trust/SLSA-BUILD-L2.md": `# SLSA\n\n${marker}\n\n**Release pointer:** \`CHANGELOG.md\` 2.2.8 (2026-12-21).\n`,
    "docs/trust/CSA-STAR-L1.md": `# CSA STAR\n\n${marker}\n\n**Release pointer:** \`CHANGELOG.md\` 2.2.8 (2026-12-21).\n`,
    "docs/trust/CSA-STAR-FOR-AI-L1.md": `# CSA STAR for AI\n\n${marker}\n\n**Release pointer:** \`CHANGELOG.md\` 2.2.8 (2026-12-21).\n`,
    ".github/workflows/publish.yml": 'name: Publish\non:\n  push:\n    tags: ["v*"]\n',
    [EVIDENCE]: "// fixture test file backing the security and trust docs\n",
  };
}

function makeRepo(t, overrides = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "release-truth-test-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const files = { ...fixtureFiles(), ...overrides };
  for (const [rel, content] of Object.entries(files)) {
    if (content === null) continue;
    const target = path.join(root, rel);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  }
  const report = buildEvidenceIndex({ root, useGit: false });
  fs.writeFileSync(
    path.join(root, "docs", "EVIDENCE-INDEX.md"),
    renderEvidenceIndex({ ...report, includeCommits: false }),
  );
  return root;
}

function kinds(result) {
  return result.findings.map((finding) => finding.kind);
}

function runCli(root, extra = []) {
  return spawnSync(process.execPath, [SCRIPT, "--root", root, "--no-git", ...extra], {
    encoding: "utf8",
  });
}

test("a clean fixture passes and the CLI exits 0", (t) => {
  const root = makeRepo(t);
  const result = checkReleaseTruth({ root, useGit: false });
  assert.deepEqual(result.findings, []);
  assert.equal(result.ok, true);
  const cli = runCli(root);
  assert.equal(cli.status, 0, cli.stdout + cli.stderr);
  assert.match(cli.stdout, /release-truth: ok \(Dirgha 2\.2\.8\)/);
});

test("stale release pointers fail: DISCLOSURE marker, QUESTIONNAIRE footer, trust pointer", (t) => {
  const root = makeRepo(t, {
    "docs/security/DISCLOSURE.md": `# Disclosure\n\n<!-- evidence: ${EVIDENCE} -->\n\n| Current release (see \`CHANGELOG.md\`: \`2.2.3\`, 2026-12-19) <!-- claim: version=2.2.3 --> | Supported. |\n`,
    "docs/security/QUESTIONNAIRE.md": `# Questionnaire\n\n<!-- evidence: ${EVIDENCE} -->\n\n*Last reviewed against \`CHANGELOG.md\` 2.1.15 (2026-12-16).*\n`,
    "docs/trust/SELF-EVALUATION.md": `# Self-evaluation\n\n<!-- evidence: ${EVIDENCE} -->\n\n**Release pointer:** \`CHANGELOG.md\` 2.2.7 (2026-12-21).\n`,
  });
  const result = checkReleaseTruth({ root, useGit: false });
  assert.equal(result.ok, false);
  const found = kinds(result);
  assert.ok(found.includes("pointer-drift"));
  assert.ok(found.includes("version-drift"));
  assert.ok(found.includes("docs-truth:version"));
  const files = result.findings.map((finding) => finding.file);
  assert.ok(files.includes("docs/security/DISCLOSURE.md"));
  assert.ok(files.includes("docs/security/QUESTIONNAIRE.md"));
  assert.ok(files.includes("docs/trust/SELF-EVALUATION.md"));
  const cli = runCli(root);
  assert.equal(cli.status, 1);
  assert.match(cli.stderr, /finding\(s\) at Dirgha 2\.2\.8/);
});

test("stale negative claims fail: quorum, retention sweep, no telemetry", (t) => {
  const root = makeRepo(t, {
    "SECURITY.md": "# Security\n\nmulti-steward and k-of-n approval are not shipped.\n",
    "docs/security/SOC2-GAP.md": `# SOC 2 gap\n\n<!-- evidence: ${EVIDENCE} -->\n\nNo automatic retention for most control-plane tables.\n`,
    "README.md": "# Readme\n\nNo telemetry is sent.\n",
  });
  const result = checkReleaseTruth({ root, useGit: false });
  const stale = result.findings.filter((finding) => finding.kind === "stale-claim");
  assert.equal(stale.length, 3);
  assert.ok(stale.some((finding) => finding.file === "SECURITY.md"));
  assert.ok(stale.some((finding) => finding.file === "docs/security/SOC2-GAP.md"));
  assert.ok(stale.some((finding) => finding.file === "README.md"));
});

test("retracted figures fail, while a confidence interval is not a retracted figure", (t) => {
  const root = makeRepo(t, {
    "README.md": "# Readme\n\nPrecision is 93.8% on real repositories.\n",
    "docs/eval-harness.md": `# Eval harness\n\n${`<!-- evidence: ${EVIDENCE} -->`}\n\n- pass rate: 2/3 (66.7%, 95% CI 20.8%-93.9%)\n`,
  });
  const result = checkReleaseTruth({ root, useGit: false });
  const retracted = result.findings.filter((finding) => finding.kind === "retracted-figure");
  assert.equal(retracted.length, 1);
  assert.equal(retracted[0].file, "README.md");
  assert.match(retracted[0].message, /93\.8%/);
});

test("manifest drift fails: MODULES.md table version and unpublished install claim", (t) => {
  const root = makeRepo(t, {
    "docs/MODULES.md": fixtureFiles()["docs/MODULES.md"].replace(
      "| `guard` | Dirgha Guard (Lokahi) | `lokahi` | bundled | 1.3.3 |",
      "| `guard` | Dirgha Guard (Lokahi) | `lokahi` | bundled | 1.3.2 |",
    ),
    "docs/RELEASES.md": `${fixtureFiles()["docs/RELEASES.md"]}\n- \`npm install -g\n  @dirgha/arniko\` (Dirgha Scan).\n`,
  });
  const result = checkReleaseTruth({ root, useGit: false });
  const found = kinds(result);
  assert.ok(found.includes("modules-doc"));
  assert.ok(found.includes("install-claim"));
  const install = result.findings.find((finding) => finding.kind === "install-claim");
  assert.match(install.message, /@dirgha\/arniko/);
});

test("compatibility manifest drift fails", (t) => {
  const root = makeRepo(t, {
    "docs/compatibility/manifest-2026-12-27.json": JSON.stringify({
      ...COMPAT,
      dirgha: { version: "2.2.7" },
      products: { ...COMPAT.products, lokahi: { packageVersion: "1.3.2" } },
    }),
  });
  const result = checkReleaseTruth({ root, useGit: false });
  const compat = result.findings.filter((finding) => finding.kind === "compat");
  assert.equal(compat.length, 2);
});

test("publish trigger drift fails when publish.yml triggers on v* and docs say v2.*", (t) => {
  const root = makeRepo(t, {
    "docs/security/OVERVIEW.md": `# Overview\n\n<!-- evidence: ${EVIDENCE} -->\n\nScope: \`CHANGELOG.md\`: \`2.2.8\`, 2026-12-21. On a \`v2.*\`\n  tag: tag must match.\n`,
  });
  const result = checkReleaseTruth({ root, useGit: false });
  const trigger = result.findings.filter((finding) => finding.kind === "trigger-drift");
  assert.equal(trigger.length, 1);
  assert.equal(trigger[0].file, "docs/security/OVERVIEW.md");
});

test("an orphan security document fails", (t) => {
  const root = makeRepo(t, {
    "docs/security/SOC2-GAP.md": "# SOC 2 gap\n\nGap reading only, no evidence marker.\n",
  });
  const result = checkReleaseTruth({ root, useGit: false });
  const orphans = result.findings.filter((finding) => finding.kind === "orphan-security-doc");
  assert.equal(orphans.length, 1);
  assert.equal(orphans[0].file, "docs/security/SOC2-GAP.md");
});

test("unknown arguments exit 2", () => {
  const cli = spawnSync(process.execPath, [SCRIPT, "--bogus"], { encoding: "utf8" });
  assert.equal(cli.status, 2);
  assert.match(cli.stderr, /unknown argument/);
});

test("the repository itself passes release-truth", () => {
  const result = checkReleaseTruth({ root: REPO_ROOT, useGit: false });
  assert.deepEqual(
    result.findings,
    [],
    result.findings.map((finding) => `${finding.file}:${finding.line}: ${finding.kind}: ${finding.message}`).join("\n"),
  );
});
