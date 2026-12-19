#!/usr/bin/env node
/** Offline black-box tests for scripts/design-drift.mjs. Apache-2.0. */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  flattenTokens,
  fontFamilies,
  normalizeName,
  normalizeValue,
  parseCssTokens,
  resolveAliases,
  valuesEqual,
} from "./design-drift.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const RUNNER = join(REPO_ROOT, "scripts", "design-drift.mjs");
const FIXTURES = join(REPO_ROOT, "scripts", "__tests__", "fixtures", "design-drift");
const fixture = (name) => join(FIXTURES, name);

function run(args) {
  return spawnSync(process.execPath, [RUNNER, ...args], {
    cwd: REPO_ROOT,
    encoding: "utf8",
  });
}

test("flattenTokens reads nested leaves and DTCG $value wrappers", () => {
  const tokens = flattenTokens({
    name: "Root metadata is not a token",
    version: "1.0.0",
    color: { ink: "#191612", dark: { $value: "{color.ink}", $type: "color" } },
    radius: { sm: "8px" },
  });
  assert.deepEqual([...tokens.keys()].sort(), ["color.dark", "color.ink", "radius.sm"]);
  assert.equal(tokens.get("color.dark"), "{color.ink}");
});

test("resolveAliases follows references and leaves dangling ones visible", () => {
  const resolved = resolveAliases(
    new Map([
      ["color.ink", "#191612"],
      ["color.dark", "{color.ink}"],
      ["color.ghost", "{color.missing}"],
    ]),
  );
  assert.equal(resolved.get("color.dark"), "#191612");
  assert.equal(resolved.get("color.ghost"), "{color.missing}");
});

test("parseCssTokens keeps the first declaration and strips comments", () => {
  const tokens = parseCssTokens(`
    /* --commented: #fff; */
    :root { --ink: #191612; --radius-sm: 8px; }
    @media (prefers-color-scheme: dark) { :root { --ink: #f4efe4; } }
  `);
  assert.equal(tokens.get("ink"), "#191612");
  assert.equal(tokens.get("radius-sm"), "8px");
  assert.equal(tokens.has("commented"), false);
});

test("normalizeName gives camelCase, kebab-case and snake_case one spelling", () => {
  assert.equal(normalizeName("fontSizeBase"), "font.size.base");
  assert.equal(normalizeName("--font-size-base"), "font.size.base");
  assert.equal(normalizeName("font_size_base"), "font.size.base");
});

test("normalizeValue canonicalises colours and whitespace", () => {
  assert.equal(normalizeValue("#FFF"), "#ffffff");
  assert.equal(normalizeValue("#F4EFE4"), "#f4efe4");
  assert.equal(normalizeValue("rgb(25, 22, 18)"), "#191612");
  assert.equal(normalizeValue("  1px    solid   #D8CDBC "), "1px solid #d8cdbc");
});

test("valuesEqual lets a surface append font fallbacks but not reorder faces", () => {
  assert.equal(valuesEqual("A, B, sans-serif", "var(--pref) A, B, sans-serif"), true);
  // Inserting a face before the generic changes the fallback order: reported.
  assert.equal(valuesEqual("A, B, sans-serif", "A, B, C, sans-serif"), false);
  assert.equal(valuesEqual("A, B, sans-serif", "B, A, sans-serif"), false);
  assert.deepEqual(fontFamilies('var(--pref) "A", B, sans-serif'), ["a", "b", "sans-serif"]);
});

test("a matching surface passes --strict", () => {
  const result = run([
    "--canonical",
    fixture("canonical.json"),
    "--surface",
    `good=${fixture("surface-good.css")}`,
    "--manifest",
    `good=${fixture("manifest-good.json")}`,
    "--strict",
  ]);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /no drift/);
});

test("a drifted surface fails --strict and names every bucket", () => {
  const result = run([
    "--canonical",
    fixture("canonical.json"),
    "--surface",
    `bad=${fixture("surface-bad.json")}`,
    "--strict",
  ]);
  assert.equal(result.status, 1);
  assert.match(result.stdout, /missing \(/);
  assert.match(result.stdout, /divergent \(/);
  assert.match(result.stdout, /extra \(/);
  assert.match(result.stdout, /color\.paper/);
  assert.match(result.stdout, /color\.ink: canonical #191612 vs color\.ink #000000/);
  assert.match(result.stdout, /color\.mystery/);
});

test("the same drifted surface is report-only without --strict", () => {
  const result = run([
    "--canonical",
    fixture("canonical.json"),
    "--surface",
    `bad=${fixture("surface-bad.json")}`,
  ]);
  assert.equal(result.status, 0);
  assert.match(result.stdout, /report-only: not failing/);
});

test("a missing surface file is skipped, not failed", () => {
  const result = run([
    "--canonical",
    fixture("canonical.json"),
    "--surface",
    `absent=${fixture("does-not-exist.css")}`,
    "--strict",
  ]);
  assert.equal(result.status, 0);
  assert.match(result.stdout, /skipped/);
});

test("manifest ignores are reported and keep --strict green", () => {
  const result = run([
    "--canonical",
    fixture("canonical.json"),
    "--surface",
    `ignore=${fixture("surface-ignore.css")}`,
    "--manifest",
    `ignore=${fixture("manifest-ignore.json")}`,
    "--strict",
  ]);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /documented-ignore \(1\): color\.muted/);
});

test("--format json emits a machine-readable report", () => {
  const result = run([
    "--canonical",
    fixture("canonical.json"),
    "--surface",
    `bad=${fixture("surface-bad.json")}`,
    "--format",
    "json",
  ]);
  assert.equal(result.status, 0);
  const report = JSON.parse(result.stdout);
  assert.equal(report.surfaces[0].name, "bad");
  assert.ok(report.surfaces[0].missing.length > 0);
  assert.ok(report.surfaces[0].divergent.length > 0);
  assert.ok(report.surfaces[0].extra.length > 0);
});

test("an unknown argument is a usage error (exit 2)", () => {
  const result = run(["--nope"]);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /unknown argument/);
});
