#!/usr/bin/env node
/**
 * redteam-catalog.mjs — regenerate or check the red-team coverage artifact.
 *
 * The catalog (`src/redteam/catalog.ts`) is the source of truth; the
 * committed artifact is a derived record. This script renders it through the
 * same pure function the test compares against, so a stale artifact fails
 * `--check` instead of being published as evidence.
 *
 * Usage:
 *   node --experimental-strip-types scripts/redteam-catalog.mjs --write
 *   node --experimental-strip-types scripts/redteam-catalog.mjs --check
 *
 * Exit codes: 0 written / current, 1 stale artifact, 2 usage error.
 * Apache-2.0.
 */

import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildCoverageReport, renderCoverageJson } from "../src/redteam/catalog.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
export const ARTIFACT = "docs/validation/evidence/redteam-catalog.json";

const args = process.argv.slice(2);
const write = args.includes("--write");
const check = args.includes("--check");

if (write === check) {
  console.error("usage: redteam-catalog.mjs (--write | --check)");
  process.exit(2);
}

const rendered = renderCoverageJson(buildCoverageReport());
const target = path.join(ROOT, ARTIFACT);

if (write) {
  writeFileSync(target, rendered, "utf8");
  console.log(`wrote ${ARTIFACT}`);
  process.exit(0);
}

let current;
try {
  current = readFileSync(target, "utf8");
} catch {
  console.error(`${ARTIFACT} is missing`);
  process.exit(1);
}

if (current !== rendered) {
  console.error(`${ARTIFACT} is stale; regenerate with npm run redteam:catalog`);
  process.exit(1);
}

console.log(`${ARTIFACT} is current`);
