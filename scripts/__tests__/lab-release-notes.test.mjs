/** Offline tests for the CHANGELOG-driven release notes generator. */

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { extractReleaseNotes, parseChangelogSections, renderReleaseNotes } from "../lab-release-notes.mjs";

const ROOT = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const CHANGELOG = [
  "# Changelog",
  "",
  "## [Unreleased]",
  "",
  "- Pending work.",
  "",
  "## [2.0.0] - 2026-01-02",
  "",
  "### Added",
  "",
  "- Second release.",
  "",
  "## [1.0.0] - 2026-01-01",
  "",
  "- First release.",
  "",
].join("\n");

test("parses version sections in order with dates", () => {
  const sections = parseChangelogSections(CHANGELOG);
  assert.deepEqual(sections.map((section) => [section.version, section.date]), [
    ["Unreleased", null],
    ["2.0.0", "2026-01-02"],
    ["1.0.0", "2026-01-01"],
  ]);
  assert.match(sections[1].body, /Second release\./);
});

test("extracts one version and returns null for unknown versions", () => {
  const notes = extractReleaseNotes(CHANGELOG, "2.0.0");
  assert.equal(notes.version, "2.0.0");
  assert.equal(notes.date, "2026-01-02");
  assert.match(notes.body, /### Added/);
  assert.doesNotMatch(notes.body, /First release/);
  assert.equal(extractReleaseNotes(CHANGELOG, "9.9.9"), null);
});

test("refuses a duplicated version instead of guessing", () => {
  assert.throws(() => extractReleaseNotes(`${CHANGELOG}\n## [2.0.0] - 2026-02-02\n\n- Duplicate.\n`, "2.0.0"), /appears 2 times/);
});

test("renders deterministic Markdown notes", () => {
  const rendered = renderReleaseNotes(extractReleaseNotes(CHANGELOG, "1.0.0"));
  assert.equal(rendered, "# Dirgha Lab 1.0.0 (2026-01-01)\n\n- First release.\n");
  assert.equal(rendered, renderReleaseNotes(extractReleaseNotes(CHANGELOG, "1.0.0")));
});

test("the repository CHANGELOG has notes for its newest release", () => {
  const changelog = readFileSync(resolve(ROOT, "CHANGELOG.md"), "utf8");
  const newest = parseChangelogSections(changelog).find((section) => section.version !== "Unreleased");
  assert.ok(newest, "expected at least one released section");
  const notes = extractReleaseNotes(changelog, newest.version);
  assert.ok(notes);
  assert.ok(renderReleaseNotes(notes).length > newest.version.length);
});
