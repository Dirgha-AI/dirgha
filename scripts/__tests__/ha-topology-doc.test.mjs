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
const DOC_PATH = "docs/design/ha-topology.md";
const doc = readFileSync(join(ROOT, DOC_PATH), "utf8");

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
  assert.match(doc, /Proposed design, not implemented/);
  assert.match(doc, /<!-- store-claim: proposed-design -->/);
  assert.match(doc, /store-ha-design\.md/);
  assert.match(doc, /all numbers in this table are \*\*targets\*\*/i);
});

test("every markdown link in the doc resolves to an existing path", async () => {
  const { existsSync } = await import("node:fs");
  const { dirname: pathDirname, resolve: pathResolve } = await import("node:path");
  const links = [...doc.matchAll(/\[[^\]]+\]\(([^)\s]+)\)/g)]
    .map((match) => match[1])
    .filter((target) => !/^(https?:|mailto:|#)/.test(target));
  assert.ok(links.length >= 5, "doc should link to the design note, ADR, drill and runbooks");
  for (const link of links) {
    const target = pathResolve(ROOT, pathDirname(DOC_PATH), link.split("#")[0]);
    assert.ok(existsSync(target), `broken link in HA doc: ${link}`);
  }
});

test("the store-claims gate passes with the proposed-design marker", async () => {
  const { spawnSync } = await import("node:child_process");
  const result = spawnSync(process.execPath, [join(ROOT, "scripts/check-store-claims.mjs"), "--json"], {
    cwd: ROOT,
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stdout + result.stderr);
});

test("the evidence marker points at this test file", () => {
  assert.match(doc, /<!-- evidence: scripts\/__tests__\/ha-topology-doc\.test\.mjs -->/);
});
