#!/usr/bin/env node
// Generate release notes for one version from CHANGELOG.md.
//
// Usage:
//   node scripts/lab-release-notes.mjs [--version <v>] [--changelog <file>] [--out <file>]
//
// Without --version the newest released (non-"Unreleased") section is used.
// Output is deterministic Markdown: no clock, no network, no repository state.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_CHANGELOG = resolve(ROOT, "CHANGELOG.md");

/** Parse `## [version] - date` sections, keeping their bodies verbatim. */
export function parseChangelogSections(changelog) {
  if (typeof changelog !== "string") throw new Error("changelog must be a string");
  const lines = changelog.split(/\r?\n/);
  const heading = /^##\s+\[([^\]]+)\](?:\s*[-\u2013\u2014]\s*(\d{4}-\d{2}-\d{2}))?\s*$/;
  const sections = [];
  let current = null;
  for (const line of lines) {
    const match = heading.exec(line);
    if (match !== null) {
      if (current !== null) sections.push({ ...current, body: current.body.join("\n").trim() });
      current = { version: match[1], date: match[2] ?? null, heading: line.trim(), body: [] };
    } else if (current !== null) {
      current.body.push(line);
    }
  }
  if (current !== null) sections.push({ ...current, body: current.body.join("\n").trim() });
  return sections;
}

/** Return the notes for one version, or null when the version is absent. */
export function extractReleaseNotes(changelog, version) {
  const sections = parseChangelogSections(changelog).filter((section) => section.version === version);
  if (sections.length === 0) return null;
  if (sections.length > 1) throw new Error(`version ${version} appears ${sections.length} times in the changelog`);
  const [section] = sections;
  return { version: section.version, date: section.date, body: section.body };
}

/** Render the deterministic Markdown notes document. */
export function renderReleaseNotes(notes) {
  const header = notes.date === null ? `# Dirgha Lab ${notes.version}` : `# Dirgha Lab ${notes.version} (${notes.date})`;
  const body = notes.body.length === 0 ? "_No changelog entries._" : notes.body;
  return `${header}\n\n${body}\n`;
}

function parseArgs(argv) {
  const args = { version: null, changelog: DEFAULT_CHANGELOG, out: null };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--version" && argv[index + 1] !== undefined) args.version = argv[(index += 1)];
    else if (arg === "--changelog" && argv[index + 1] !== undefined) args.changelog = resolve(argv[(index += 1)]);
    else if (arg === "--out" && argv[index + 1] !== undefined) args.out = resolve(argv[(index += 1)]);
    else if (arg === "--help" || arg === "-h") {
      console.log("Usage: node scripts/lab-release-notes.mjs [--version <v>] [--changelog <file>] [--out <file>]");
      process.exit(0);
    } else {
      console.error(`Unknown or incomplete argument: ${arg}`);
      process.exit(2);
    }
  }
  return args;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  let changelog;
  try {
    changelog = readFileSync(args.changelog, "utf8");
  } catch (error) {
    console.error(`release-notes: cannot read ${args.changelog}: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
  const version = args.version ?? parseChangelogSections(changelog).find((section) => section.version !== "Unreleased")?.version;
  if (version === undefined) {
    console.error("release-notes: no released version found in the changelog");
    process.exit(1);
  }
  let notes;
  try {
    notes = extractReleaseNotes(changelog, version);
  } catch (error) {
    console.error(`release-notes: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
  if (notes === null) {
    console.error(`release-notes: version ${version} is not in ${args.changelog}`);
    process.exit(1);
  }
  const rendered = renderReleaseNotes(notes);
  if (args.out === null) {
    process.stdout.write(rendered);
    return;
  }
  mkdirSync(dirname(args.out), { recursive: true });
  writeFileSync(args.out, rendered, "utf8");
  console.log(`Release notes written: ${args.out}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
