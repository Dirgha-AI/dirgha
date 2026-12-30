/**
 * Tests for scripts/docs-freeze-gate.mjs — run with:
 *   node --test tests/
 */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  applyAllowlist,
  checkDiff,
  checkRepo,
  checkSurface,
  isAllowedMetricPath,
  loadConfig,
  proseLines,
  validateConfig,
} from "../docs-freeze-gate.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = path.join(HERE, "..", "docs-freeze-gate.mjs");
const REAL_CONFIG = path.join(HERE, "..", "..", "config", "docs-freeze.json");

const CATEGORY = "security, control and payment infrastructure for enterprise agents and robots.";
const ONE_LINER = "Every agent action gets a rule, an owner, and a receipt.";

function cleanReadme() {
  return [
    "# Dirgha",
    "",
    `> ${ONE_LINER}`,
    "",
    `Dirgha is ${CATEGORY}`,
    "",
    "One product with modules. Local-first, Apache-2.0.",
    "",
  ].join("\n");
}

function makeRepo(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "docs-freeze-"));
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(root, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }
  return root;
}

function testConfig(overrides = {}) {
  const config = loadConfig(REAL_CONFIG);
  config.repos = {
    dirgha: {
      surfaces: [
        {
          path: "README.md",
          rules: ["banned-word", "em-dash", "category-line", "one-liner", "one-product", "retracted-figure", "competitor-name", "inline-metric"],
        },
      ],
    },
  };
  config.allowlist = [];
  return { ...config, ...overrides };
}

test("the real config validates and covers the three repositories", () => {
  const config = loadConfig(REAL_CONFIG);
  assert.deepEqual(validateConfig(config), []);
  for (const name of ["dirgha", ".github", "dirgha-web"]) assert.ok(config.repos[name], `config has ${name}`);
});

test("validateConfig rejects an unknown rule and a bad pattern", () => {
  const config = testConfig();
  config.repos.dirgha.surfaces[0].rules.push("nonsense");
  assert.match(validateConfig(config).join("\n"), /unknown rule "nonsense"/);
  const bad = testConfig();
  bad.bannedWords.push({ id: "bad", pattern: "(" });
  assert.match(validateConfig(bad).join("\n"), /invalid pattern/);
});

test("a clean narrative surface passes every rule", () => {
  const root = makeRepo({ "README.md": cleanReadme() });
  const result = checkRepo(root, "dirgha", testConfig());
  assert.equal(result.error, null);
  assert.deepEqual(result.findings, []);
});

test("banned words fail on a narrative surface", () => {
  const root = makeRepo({ "README.md": `${cleanReadme()}\nThe platform is seamless.\n` });
  const findings = checkRepo(root, "dirgha", testConfig()).findings;
  assert.ok(findings.some((f) => f.rule === "banned-word" && f.message.includes("platform")));
  assert.ok(findings.some((f) => f.rule === "banned-word" && f.message.includes("seamless")));
});

test("an em dash fails, an en dash is not a finding", () => {
  const root = makeRepo({ "README.md": `${cleanReadme()}\nFast \u2014 local.\nRange 9.8\u201321.8.\n` });
  const findings = checkRepo(root, "dirgha", testConfig()).findings;
  assert.equal(findings.filter((f) => f.rule === "em-dash").length, 1);
});

test("category line missing or duplicated standalone fails", () => {
  const missing = makeRepo({ "README.md": `# Dirgha\n\n> ${ONE_LINER}\n` });
  assert.ok(checkRepo(missing, "dirgha", testConfig()).findings.some((f) => f.rule === "category-line"));
  const twice = makeRepo({ "README.md": `${cleanReadme()}\n${CATEGORY}\n\n${CATEGORY}\n` });
  assert.ok(checkRepo(twice, "dirgha", testConfig()).findings.some((f) => f.rule === "category-line" && f.message.includes("standalone 2")));
});

test("one-liner missing or duplicated standalone fails", () => {
  const missing = makeRepo({ "README.md": `# Dirgha\n\nDirgha is ${CATEGORY}\n` });
  assert.ok(checkRepo(missing, "dirgha", testConfig()).findings.some((f) => f.rule === "one-liner"));
  const twice = makeRepo({ "README.md": `${cleanReadme()}\n> ${ONE_LINER}\n` });
  assert.ok(checkRepo(twice, "dirgha", testConfig()).findings.some((f) => f.rule === "one-liner" && f.message.includes("standalone 2")));
});

test("one-product framing fails on suite wording", () => {
  const root = makeRepo({ "README.md": `${cleanReadme()}\nDirgha Suite brings four products.\n` });
  const findings = checkRepo(root, "dirgha", testConfig()).findings;
  assert.ok(findings.some((f) => f.rule === "one-product"));
});

test("retracted figures fail with percent, metric word and latency context", () => {
  for (const line of ["Precision 93.8% on the corpus.", "Recall 40.1 TPR.", "Gate p50 7.57 \u00b5s.", "Verify 149.78 us.", "Comparator 100 TPR."]) {
    const root = makeRepo({ "README.md": `${cleanReadme()}\n${line}\n` });
    const findings = checkRepo(root, "dirgha", testConfig()).findings;
    assert.ok(findings.some((f) => f.rule === "retracted-figure"), `expected retracted-figure for: ${line}`);
  }
});

test("competitor names fail case-sensitively and package identifiers do not", () => {
  const hit = makeRepo({ "README.md": `${cleanReadme()}\nUnlike Semgrep, Dirgha runs locally.\n` });
  assert.ok(checkRepo(hit, "dirgha", testConfig()).findings.some((f) => f.rule === "competitor-name"));
  const pkg = makeRepo({ "README.md": `${cleanReadme()}\nPinned semgrep-rules pack.\n` });
  assert.ok(!checkRepo(pkg, "dirgha", testConfig()).findings.some((f) => f.rule === "competitor-name"));
});

test("inline metrics fail in README and are allowed under benchmarks/releases", () => {
  const root = makeRepo({ "README.md": `${cleanReadme()}\nOWASP Python 15.7% TPR.\n` });
  assert.ok(checkRepo(root, "dirgha", testConfig()).findings.some((f) => f.rule === "inline-metric"));
  assert.equal(isAllowedMetricPath("benchmarks/releases/v2.2.9.md", testConfig()), true);
  assert.equal(isAllowedMetricPath("README.md", testConfig()), false);
  const allowed = makeRepo({ "README.md": cleanReadme(), "benchmarks/releases/v2.2.9.md": "OWASP Python 15.7% TPR.\n" });
  const config = testConfig();
  config.repos.dirgha.surfaces.push({ path: "benchmarks/releases/v2.2.9.md", rules: ["inline-metric"] });
  assert.deepEqual(checkRepo(allowed, "dirgha", config).findings, []);
});

test("proseLines skips code fences and strips markup", () => {
  const lines = proseLines("```\nconst x = 100%;\n```\n<img width=\"100%\">\n`code 100%`\n");
  assert.equal(lines.length, 3);
  assert.ok(!lines.some((l) => l.text.includes("100%")));
});

test("allowlist suppresses a matching finding, and expired or stale entries fail", () => {
  const root = makeRepo({ "README.md": `${cleanReadme()}\nFast \u2014 local.\n` });
  const config = testConfig();
  config.allowlist = [{ repo: "dirgha", file: "README.md", rule: "em-dash", reason: "test", expires: "2027-01-31" }];
  const findings = checkRepo(root, "dirgha", config).findings;
  const today = "2026-12-28";
  const applied = applyAllowlist(findings, config, today, "dirgha");
  assert.equal(applied.findings.length, 0);
  assert.equal(applied.suppressed, 1);
  const expired = applyAllowlist(findings, config, "2027-02-01", "dirgha");
  assert.ok(expired.findings.some((f) => f.rule === "allowlist-expired"));
  const clean = makeRepo({ "README.md": cleanReadme() });
  const stale = applyAllowlist(checkRepo(clean, "dirgha", config).findings, config, today, "dirgha");
  assert.ok(stale.findings.some((f) => f.rule === "allowlist-stale"));
});

test("diff-aware mode catches an added inline metric outside allowed paths", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "docs-freeze-diff-"));
  fs.writeFileSync(path.join(root, "README.md"), cleanReadme());
  const git = (...args) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8" });
  git("init", "-q");
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "Test");
  git("add", "README.md");
  git("commit", "-q", "-m", "base");
  const base = git("rev-parse", "HEAD").trim();
  fs.appendFileSync(path.join(root, "README.md"), "\nOWASP Python 15.7% TPR on the corpus.\n");
  git("add", "README.md");
  git("commit", "-q", "-m", "add metric");
  const result = checkDiff(root, base, testConfig(), "dirgha");
  assert.equal(result.error, null);
  assert.ok(result.findings.some((f) => f.rule === "inline-metric" && f.file === "README.md"));
  fs.appendFileSync(path.join(root, "benchmarks-releases.md"), "15.7% TPR\n");
  fs.mkdirSync(path.join(root, "benchmarks", "releases"), { recursive: true });
  fs.writeFileSync(path.join(root, "benchmarks", "releases", "v2.2.9.md"), "15.7% TPR\n");
  git("add", "benchmarks/releases/v2.2.9.md");
  git("commit", "-q", "-m", "allowed metric");
  const allowed = checkDiff(root, base, testConfig(), "dirgha");
  assert.ok(!allowed.findings.some((f) => f.file === "benchmarks/releases/v2.2.9.md"));
});

test("the CLI exits 0 on a clean fixture and 1 on a planted finding", () => {
  const root = makeRepo({ "README.md": cleanReadme() });
  const config = path.join(root, "config.json");
  fs.writeFileSync(config, JSON.stringify(testConfig(), null, 2));
  const clean = spawnSync(process.execPath, [SCRIPT, "--repo", root, "--name", "dirgha", "--config", config], { encoding: "utf8" });
  assert.equal(clean.status, 0, clean.stdout + clean.stderr);
  fs.appendFileSync(path.join(root, "README.md"), "\nThe platform is seamless.\n");
  const dirty = spawnSync(process.execPath, [SCRIPT, "--repo", root, "--name", "dirgha", "--config", config], { encoding: "utf8" });
  assert.equal(dirty.status, 1);
  assert.match(dirty.stdout, /banned-word/);
  const json = spawnSync(process.execPath, [SCRIPT, "--repo", root, "--name", "dirgha", "--config", config, "--json"], { encoding: "utf8" });
  assert.equal(JSON.parse(json.stdout).clean, false);
});
