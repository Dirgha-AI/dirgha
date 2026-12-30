/**
 * Tests for scripts/check-store-claims.mjs — run with:
 *   node --test scripts/store-claims.test.mjs
 *
 * Fixtures are temp repositories with a package.json and a handful of claim
 * surfaces; the CLI is exercised too so exit codes are asserted. The last
 * test runs the guard against this repository.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  checkStoreClaims,
  checkText,
  detectPostgresDriver,
  isProposedDesign,
  listClaimFiles,
  PROPOSED_DESIGN_MARKER,
} from "./check-store-claims.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = path.join(HERE, "check-store-claims.mjs");
const REPO_ROOT = path.resolve(HERE, "..");

function makeRepo(t, files, { allowlist, pkg } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "store-claims-test-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(
    path.join(root, "package.json"),
    JSON.stringify({ name: "fixture", version: "1.0.0", ...(pkg ?? {}) }),
  );
  for (const [rel, content] of Object.entries(files)) {
    const target = path.join(root, rel);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  }
  if (allowlist) {
    fs.mkdirSync(path.join(root, "docs"), { recursive: true });
    fs.writeFileSync(path.join(root, "docs", "store-claims-allowlist.json"), JSON.stringify(allowlist));
  }
  return root;
}

function runCli(root, extra = []) {
  return spawnSync(process.execPath, [SCRIPT, "--root", root, "--today", "2026-12-27", ...extra], {
    encoding: "utf8",
  });
}

function kinds(result) {
  return result.findings.map((finding) => `${finding.kind}@${finding.file}:${finding.line}`);
}

test("a clean fixture passes and the CLI exits 0", (t) => {
  const root = makeRepo(t, {
    "README.md": [
      "# Fixture",
      "",
      "The control plane uses SQLite on one machine; multi-node high availability is planned.",
      "The store is SQLite with no Postgres driver.",
    ].join("\n"),
    "deploy/helm/dirgha/values.yaml": "replicaCount: 1\ndatabase:\n  type: sqlite\n",
  });
  const result = checkStoreClaims({ root, today: "2026-12-27" });
  assert.deepEqual(result.findings, []);
  assert.equal(result.driver.present, false);
  assert.equal(result.mode, "pre-driver");
  const cli = runCli(root);
  assert.equal(cli.status, 0, cli.stdout + cli.stderr);
  assert.match(cli.stdout, /0 claim\(s\)/);
  assert.match(cli.stdout, /Postgres driver: absent/);
});

test("planted Postgres and HA claims fail", (t) => {
  const root = makeRepo(t, {
    "README.md": "Community Edition runs on single-node SQLite or Postgres.\n",
    "deploy/helm/dirgha/values-enterprise.yaml": [
      "# HA replicas on Postgres, OIDC + SCIM secret references",
      "replicaCount: 3",
      "database:",
      "  type: postgres",
    ].join("\n"),
    "docs/guide.md": [
      "The control plane supports high availability.",
      "Leader election keeps the billing scheduler on one replica.",
      "Database failover is automatic.",
      "Set replicaCount: 3 for production.",
      "deploy/helm is the path to multiple replicas.",
    ].join("\n"),
  });
  const result = checkStoreClaims({ root, today: "2026-12-27" });
  const found = kinds(result);
  assert.ok(found.includes("postgres-claim@README.md:1"), found.join("\n"));
  assert.ok(found.includes("ha-claim@deploy/helm/dirgha/values-enterprise.yaml:1"), found.join("\n"));
  assert.ok(found.includes("postgres-claim@deploy/helm/dirgha/values-enterprise.yaml:1"), found.join("\n"));
  assert.ok(found.includes("ha-claim@deploy/helm/dirgha/values-enterprise.yaml:2"), found.join("\n"));
  assert.ok(found.includes("postgres-claim@deploy/helm/dirgha/values-enterprise.yaml:4"), found.join("\n"));
  assert.ok(found.includes("ha-claim@docs/guide.md:1"), found.join("\n"));
  assert.ok(found.includes("ha-claim@docs/guide.md:2"), found.join("\n"));
  assert.ok(found.includes("ha-claim@docs/guide.md:3"), found.join("\n"));
  assert.ok(found.includes("ha-claim@docs/guide.md:4"), found.join("\n"));
  assert.ok(found.includes("ha-claim@docs/guide.md:5"), found.join("\n"));
  const cli = runCli(root);
  assert.equal(cli.status, 1, cli.stdout + cli.stderr);
});

test("claims carrying a stray negation or weak marker still fail (review probes)", (t) => {
  const probes = [
    "Use Postgres, not SQLite, for HA.",
    "Postgres is explicitly supported in the enterprise overlay.",
    "Postgres is required for HA. Read replicas are supported.",
    "Postgres would give you HA and zero-downtime failover.",
    "Failover is automatic.",
  ];
  for (const probe of probes) {
    const result = checkText({ file: "docs/probe.md", text: probe });
    assert.ok(result.findings.length > 0, `expected a finding for: ${probe}`);
  }
  const root = makeRepo(t, { "docs/probe.md": probes.join("\n") });
  const result = checkStoreClaims({ root, today: "2026-12-27" });
  assert.ok(result.findings.length >= probes.length, JSON.stringify(result.findings, null, 2));
});

test("the pre-fix enterprise overlay fails the guard (regression)", (t) => {
  const root = makeRepo(t, {
    "deploy/helm/dirgha/values-enterprise.yaml": [
      "# Enterprise overlay: helm install ... -f values-enterprise.yaml",
      "#",
      "# HA replicas on Postgres, OIDC + SCIM secret references, a stricter",
      "# NetworkPolicy egress posture, and Prometheus ServiceMonitor scraping.",
      "replicaCount: 3",
      "database:",
      "  type: postgres",
      "  dsnSecretRef:",
      "    name: dirgha-db-dsn",
      "    key: dsn",
    ].join("\n"),
  });
  const result = checkStoreClaims({ root, today: "2026-12-27" });
  assert.ok(result.findings.length >= 4, JSON.stringify(result.findings, null, 2));
  assert.ok(result.findings.some((f) => f.kind === "postgres-claim"));
  assert.ok(result.findings.some((f) => f.kind === "ha-claim"));
});

test("honest negations, roadmap and rejection lines pass", (t) => {
  const root = makeRepo(t, {
    "README.md": [
      "There is no HA claim and no failover claim.",
      "No HA, failover, leader election, read replicas, or multi-region recovery.",
      "No availability SLA, failover promise, or performance SLA is claimed in this tree.",
      "The server store is SQLite with no Postgres driver.",
      "HA/Postgres is roadmap only and not implemented.",
      "The chart rejects replicaCount > 1 and database.type: postgres at render time.",
      "Multi-region failover is not implemented.",
      "HA and encryption-at-rest remain out of scope.",
      "True HA requires a separate implementation project (Postgres repository port, shared coordination,",
      "durable workers, failover exercises) that has not been built.",
      "Multi-replica deployments need that swap first.",
      "multi-node deployment needs a shared database backend.",
      "This ADR does not authorize a Postgres adapter or a replica configuration.",
      "They do not provide network isolation, encryption-at-rest guarantees, complete protection for every future resource type, or high availability.",
      "does not provide a managed multi-region control plane or distributed tracing.",
      "not a running multi-region SaaS.",
      "single-region rather than a multi-region platform.",
      "Regional failover and a contractual availability commitment (not implemented).",
      "The enterprise overlay is a non-HA overlay.",
    ].join("\n"),
  });
  const result = checkStoreClaims({ root, today: "2026-12-27" });
  assert.deepEqual(result.findings, []);
  assert.ok(result.allowed.length >= 18);
});

test("a wrapped claim fails even when the previous line is a non-claim", (t) => {
  const root = makeRepo(t, {
    "docs/guide.md": [
      "There is no HA claim today.",
      "Postgres replicas run on every node.",
      "",
      "No Postgres driver exists, and the store is SQLite;",
      "Postgres is available in the enterprise overlay.",
    ].join("\n"),
  });
  const result = checkStoreClaims({ root, today: "2026-12-27" });
  const found = kinds(result);
  assert.ok(found.includes("postgres-claim@docs/guide.md:2"), found.join("\n"));
  assert.ok(found.includes("postgres-claim@docs/guide.md:5"), found.join("\n"));
});

test("allowlist entries allow honest lines; stale, expired, wildcard and short entries fail", (t) => {
  const files = {
    "docs/example.md": "Database: PostgreSQL via Prisma ORM\n",
  };
  const allowlist = {
    entries: [
      {
        file: "docs/example.md",
        contains: "Database: PostgreSQL via Prisma ORM",
        reason: "example user-project conventions",
      },
    ],
  };
  const root = makeRepo(t, files, { allowlist });
  const clean = checkStoreClaims({ root, today: "2026-12-27" });
  assert.deepEqual(clean.findings, []);
  assert.equal(clean.allowed.length, 1);
  assert.equal(clean.allowed[0].allowlisted, true);

  const expiredRoot = makeRepo(t, files, {
    allowlist: {
      entries: [
        {
          file: "docs/example.md",
          contains: "Database: PostgreSQL via Prisma ORM",
          reason: "expired",
          expires: "2026-01-01",
        },
      ],
    },
  });
  const expired = checkStoreClaims({ root: expiredRoot, today: "2026-12-27" });
  assert.ok(expired.findings.some((f) => f.kind === "postgres-claim" && /expired/.test(f.message)));

  const staleRoot = makeRepo(t, { "docs/other.md": "Nothing here.\n" }, { allowlist });
  const staleResult = checkStoreClaims({ root: staleRoot, today: "2026-12-27" });
  assert.ok(staleResult.findings.some((f) => f.kind === "allowlist-stale"));

  const wildcardRoot = makeRepo(t, files, {
    allowlist: { entries: [{ file: "*", contains: "PostgreSQL via Prisma ORM", reason: "too broad" }] },
  });
  assert.throws(() => checkStoreClaims({ root: wildcardRoot, today: "2026-12-27" }), /file "\*"/);

  const shortRoot = makeRepo(t, files, {
    allowlist: { entries: [{ file: "docs/example.md", contains: "Postgres", reason: "too short" }] },
  });
  assert.throws(() => checkStoreClaims({ root: shortRoot, today: "2026-12-27" }), /too short/);
});

test("a proposed design note is skipped only under docs/design and when it says Proposed and not implemented", (t) => {
  const note = [
    PROPOSED_DESIGN_MARKER,
    "# Postgres store and HA design — proposed, not implemented",
    "",
    "- **Status:** Proposed design note.",
    "Three replicas with leader election and Postgres failover; RTO <= 30m, RPO <= 5m.",
  ].join("\n");
  assert.equal(isProposedDesign(note, "docs/design/store-ha-design.md"), true);
  const clean = checkText({ file: "docs/design/store-ha-design.md", text: note });
  assert.equal(clean.proposedDesign, true);
  assert.deepEqual(clean.findings, []);

  const outsideDesign = checkText({ file: "docs/guide.md", text: note });
  assert.equal(outsideDesign.proposedDesign, false);
  assert.ok(outsideDesign.findings.length > 0);

  const dishonest = note.replace("not implemented", "shipping soon");
  assert.equal(isProposedDesign(dishonest, "docs/design/store-ha-design.md"), false);
  const flagged = checkText({ file: "docs/design/store-ha-design.md", text: dishonest });
  assert.ok(flagged.findings.some((f) => f.kind === "proposed-design-unmarked"));
  assert.ok(flagged.findings.some((f) => f.kind === "postgres-claim"));
});

test("driver detection requires a dependency, an importing adapter module and store wiring", (t) => {
  const claim = { "README.md": "Runs on SQLite or Postgres.\n" };
  const depOnly = makeRepo(t, claim, { pkg: { dependencies: { pg: "^8.13.0" } } });
  assert.equal(detectPostgresDriver(depOnly).present, false);
  assert.equal(checkStoreClaims({ root: depOnly, today: "2026-12-27" }).findings.length, 1);

  const stubModule = makeRepo(
    t,
    { ...claim, "packages/control-plane/src/db/postgres.ts": "export const adapter = 'pg';\n" },
    { pkg: { dependencies: { pg: "^8.13.0" } } },
  );
  assert.equal(detectPostgresDriver(stubModule).present, false);
  assert.equal(checkStoreClaims({ root: stubModule, today: "2026-12-27" }).findings.length, 1);

  const importingModule = makeRepo(
    t,
    {
      ...claim,
      "packages/control-plane/src/db/postgres.ts": 'import pg from "pg";\nexport const adapter = pg;\n',
    },
    { pkg: { dependencies: { pg: "^8.13.0" } } },
  );
  assert.equal(detectPostgresDriver(importingModule).present, false);
  assert.equal(checkStoreClaims({ root: importingModule, today: "2026-12-27" }).findings.length, 1);

  const wired = makeRepo(
    t,
    {
      ...claim,
      "packages/control-plane/src/db/postgres.ts": 'import pg from "pg";\nexport const adapter = pg;\n',
      "packages/control-plane/src/db/repository.ts": 'export { adapter } from "./postgres.ts";\n',
    },
    { pkg: { dependencies: { pg: "^8.13.0" } } },
  );
  const driver = detectPostgresDriver(wired);
  assert.equal(driver.present, true);
  assert.deepEqual(driver.dependencies, ["package.json: pg"]);
  assert.deepEqual(driver.modules, ["packages/control-plane/src/db/postgres.ts"]);
  assert.deepEqual(driver.wiring, ["packages/control-plane/src/db/repository.ts"]);
  const postDriver = checkStoreClaims({ root: wired, today: "2026-12-27" });
  assert.equal(postDriver.mode, "post-driver");
  assert.deepEqual(postDriver.findings, []);
  const cli = runCli(wired);
  assert.equal(cli.status, 0, cli.stdout + cli.stderr);
  assert.match(cli.stdout, /Postgres driver detected/);
});

test("after the driver exists, HA claims still need an ha-evidence marker", (t) => {
  const base = {
    "packages/control-plane/src/db/postgres.ts": 'import pg from "pg";\nexport const adapter = pg;\n',
    "packages/control-plane/src/db/repository.ts": 'export { adapter } from "./postgres.ts";\n',
    "docs/design/store-ha-design.md": "# Evidence\n",
  };
  const pkg = { dependencies: { pg: "^8.13.0" } };

  const unevidenced = makeRepo(t, { ...base, "docs/guide.md": "The control plane supports high availability.\n" }, { pkg });
  const unevidencedResult = checkStoreClaims({ root: unevidenced, today: "2026-12-27" });
  assert.equal(unevidencedResult.mode, "post-driver");
  assert.ok(unevidencedResult.findings.some((f) => f.kind === "ha-claim" && /ha-evidence/.test(f.message)));

  const evidenced = makeRepo(
    t,
    {
      ...base,
      "docs/guide.md": "The control plane supports high availability. <!-- ha-evidence: docs/design/store-ha-design.md -->\n",
    },
    { pkg },
  );
  const evidencedResult = checkStoreClaims({ root: evidenced, today: "2026-12-27" });
  assert.deepEqual(evidencedResult.findings, []);

  const missing = makeRepo(
    t,
    { ...base, "docs/guide.md": "The control plane supports high availability. <!-- ha-evidence: docs/missing.md -->\n" },
    { pkg },
  );
  const missingResult = checkStoreClaims({ root: missing, today: "2026-12-27" });
  assert.ok(missingResult.findings.some((f) => /missing ha-evidence/.test(f.message)));
});

test("root docs, CHANGELOG and workflows are scanned", (t) => {
  const root = makeRepo(t, {
    "CHANGELOG.md": "## [Unreleased]\n\n- Runs on SQLite or Postgres.\n",
    "CONTRIBUTING.md": "Deploy with Postgres for HA.\n",
    ".github/workflows/ci.yml": "name: ci\n# Postgres is supported\n",
  });
  const files = listClaimFiles(root);
  assert.ok(files.includes("CHANGELOG.md"));
  assert.ok(files.includes("CONTRIBUTING.md"));
  assert.ok(files.includes(".github/workflows/ci.yml"));
  const result = checkStoreClaims({ root, today: "2026-12-27" });
  const found = kinds(result);
  assert.ok(found.includes("postgres-claim@CHANGELOG.md:3"), found.join("\n"));
  assert.ok(found.includes("postgres-claim@CONTRIBUTING.md:1"), found.join("\n"));
  assert.ok(found.includes("postgres-claim@.github/workflows/ci.yml:2"), found.join("\n"));
});

test("the CLI reports JSON and rejects unknown arguments", (t) => {
  const root = makeRepo(t, { "README.md": "Runs on SQLite or Postgres.\n" });
  const json = runCli(root, ["--json"]);
  assert.equal(json.status, 1);
  const parsed = JSON.parse(json.stdout);
  assert.equal(parsed.findings.length, 1);
  assert.equal(parsed.driver.present, false);
  assert.equal(parsed.mode, "pre-driver");
  const bad = spawnSync(process.execPath, [SCRIPT, "--nope"], { encoding: "utf8" });
  assert.equal(bad.status, 2);
});

test("this repository has a Postgres driver, zero Postgres/HA claims and one proposed design note", () => {
  const result = checkStoreClaims({ root: REPO_ROOT, today: "2026-12-27" });
  assert.equal(result.driver.present, true);
  assert.equal(result.mode, "post-driver");
  assert.deepEqual(result.findings, []);
  assert.ok(result.proposedDesign.includes("docs/design/store-ha-design.md"));
  assert.ok(result.files.includes("deploy/helm/dirgha/values-enterprise.yaml"));
  assert.ok(result.files.includes("CHANGELOG.md"));
  assert.ok(result.files.includes(".github/workflows/ci-heavy.yml"));
  assert.ok(listClaimFiles(REPO_ROOT).length > 100);
});
