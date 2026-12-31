/**
 * Tests for docs/operations/HA-TOPOLOGY.md — required sections, target-state
 * labelling and valid evidence marker.
 *
 * See docs/operations/HA-TOPOLOGY.md.
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const doc = readFileSync(join(ROOT, "docs/operations/HA-TOPOLOGY.md"), "utf8");

test("HA topology doc covers components, failure domains, failover, replication and health checks", () => {
  for (const heading of [
    "## Current baseline (shipped)",
    "## Target topology (not yet shipped)",
    "## Failure domains and failover (target state)",
    "## Data replication (target state)",
    "## Health checks (target state)",
    "## Testability",
  ]) {
    assert.ok(doc.includes(heading), `missing section: ${heading}`);
  }
  assert.match(doc, /Status: \*\*target state design\*\*/);
  assert.match(doc, /all numbers in this table are \*\*targets\*\*/i);
});

test("every referenced repository path exists", () => {
  const references = [
    "docs/adr/0001-single-writer-sqlite.md",
    "docs/operations/RTO-RPO-DRILL.md",
    "docs/operations/SLO.md",
    "docs/operations/STATUS-PAGE.md",
    "docs/DB-MIGRATION.md",
    "packages/control-plane/src/health/routes.ts",
    "scripts/backup-control-plane.mjs",
    "scripts/restore-control-plane.mjs",
    "scripts/status-page.mjs",
    "ops/sla-schedule.json",
  ];
  for (const reference of references) {
    assert.ok(existsSync(join(ROOT, reference)), `missing referenced path: ${reference}`);
  }
});

test("the evidence marker points at this test file", () => {
  assert.match(doc, /<!-- evidence: scripts\/__tests__\/ha-topology-doc\.test\.mjs -->/);
});
