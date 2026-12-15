#!/usr/bin/env node
/**
 * licences-reference.mjs — reference-project licence scanner (T-193).
 *
 * The npm licence scanner (`scripts/licences.mjs`) parses a fixed
 * four-column register (Name | Version | Licence | Purpose) keyed by
 * package name. Reference projects — material read or vendored for
 * reference, recorded as (project, path, licence, verdict) — are not npm
 * dependencies, so they get their own scanner and their own register
 * (`docs/licences-reference.json`) rather than being merged into the npm
 * table in `docs/licences.md`. This scanner never touches that table;
 * `--markdown` prints a self-contained section suitable for pasting into
 * `docs/licences.md` next to it.
 *
 * Checks per register row, failing closed (exit 1, one line per problem):
 *   - the row is complete (project, path, licence, verdict all present);
 *   - the licence is recognised — a known SPDX-style id, a known
 *     source-available/custom licence, or the deliberate absence `none`.
 *     Anything else is an unrecognised licence and fails;
 *   - the verdict does not contradict the licence kind. E.g. a GPL
 *     licence marked `permissive` fails, as does `none` marked anything
 *     but `do-not-copy`/`reference-only`. Stricter verdicts than the
 *     licence requires (e.g. `do-not-copy` for a permissive licence is
 *     NOT allowed either — record what the licence actually is);
 *   - for rows whose path is confirmed (no `placeholder: true`): the
 *     path exists under `--root`, and a LICENSE file is present there.
 *     A row recorded as `none` must have no licence file; every other
 *     licence must have one.
 *
 * `placeholder: true` rows have not yet had their vendored path confirmed
 * against a real tree on this host. They are still licence/verdict
 * checked, their filesystem checks are skipped, and each one is reported
 * as UNVERIFIED on stderr — never silently (the same rule as missing
 * sources in scripts/data-room.mjs). Drop `placeholder` once the path is
 * confirmed; from then on a missing path or LICENSE file fails.
 *
 * Usage:
 *   node scripts/licences-reference.mjs [--register <path>] [--root <dir>] [--markdown]
 *
 * Register format (JSON array):
 *   [
 *     { "project": "example", "path": "reference-repos/example",
 *       "licence": "MIT", "verdict": "permissive" },
 *     { "project": "unverified", "path": "reference-repos/unverified",
 *       "licence": "none", "verdict": "do-not-copy",
 *       "placeholder": true, "note": "why the path is unconfirmed" }
 *   ]
 *
 * Verdicts: permissive | weak-copyleft | copyleft | restricted |
 *           do-not-copy | reference-only
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
export const DEFAULT_REGISTER = path.join(REPO_ROOT, "docs", "licences-reference.json");

/** @typedef {"permissive"|"weak-copyleft"|"copyleft"|"restricted"|"none"} LicenceKind */
/** @typedef {{ project: string; path: string; licence: string; verdict: string; placeholder?: boolean; note?: string }} ReferenceRow */

/** Verdicts that do not contradict a licence of each kind. */
const ACCEPTABLE_VERDICTS = {
  permissive: ["permissive", "reference-only"],
  "weak-copyleft": ["weak-copyleft", "reference-only", "do-not-copy"],
  copyleft: ["copyleft", "reference-only", "do-not-copy"],
  restricted: ["restricted", "reference-only", "do-not-copy"],
  none: ["do-not-copy", "reference-only"],
};

export const VERDICTS = [...new Set(Object.values(ACCEPTABLE_VERDICTS).flat())];

/**
 * Recognised licences by kind, keyed lowercase. `none` is a recognised
 * *absence*: the project grants no licence (all rights reserved), which
 * is a recorded finding, not a typo. The AI Scientist entry is a known
 * custom licence (T-191: vendored under AI Scientist Source Code
 * License v1.0, with use restrictions that must flow downstream), so it
 * is recognised as `restricted` rather than reported as unknown.
 */
const KIND_OF = new Map([
  ...["MIT", "MIT-0", "Apache-2.0", "BSD-2-Clause", "BSD-3-Clause", "BSD", "ISC", "0BSD", "Unlicense", "Zlib", "Python-2.0", "BSL-1.0", "BlueOak-1.0.0", "CC0-1.0", "CC-BY-4.0", "OFL-1.1"].map((id) => [id, "permissive"]),
  ...["MPL-2.0", "LGPL-2.1-only", "LGPL-2.1-or-later", "LGPL-3.0-only", "LGPL-3.0-or-later", "EPL-1.0", "EPL-2.0", "EUPL-1.2"].map((id) => [id, "weak-copyleft"]),
  ...["GPL-2.0-only", "GPL-2.0-or-later", "GPL-3.0-only", "GPL-3.0-or-later", "GPL-2.0", "GPL-3.0", "AGPL-3.0-only", "AGPL-3.0-or-later", "AGPL-3.0"].map((id) => [id, "copyleft"]),
  ...["SSPL-1.0", "BUSL-1.1", "Elastic-2.0", "CC-BY-NC-4.0", "CC-BY-NC-SA-4.0", "PolyForm-Noncommercial-1.0.0", "PolyForm-Small-Business-1.0.0", "AI Scientist Source Code License v1.0", "AI Scientist Source Code License"].map((id) => [id, "restricted"]),
  ...["none", "all-rights-reserved", "no licence"].map((id) => [id, "none"]),
]);
/** Case-insensitive lookup: lowercase id -> canonical id. */
const KIND_BY_LICENCE = new Map([...KIND_OF.keys()].map((id) => [id.toLowerCase(), id]));

/**
 * Classifies a licence string, including simple SPDX expressions such as
 * `(MIT OR Apache-2.0)`. Every token must be recognised.
 *
 * @param {unknown} licence
 * @returns {{ recognised: boolean; kinds: LicenceKind[]; unknown: string[]; text: string }}
 */
export function classifyLicence(licence) {
  const text = typeof licence === "string" ? licence.trim() : "";
  if (text === "") return { recognised: false, kinds: [], unknown: [], text };
  const whole = KIND_BY_LICENCE.get(text.toLowerCase());
  const kinds = [];
  const unknown = [];
  if (whole !== undefined) {
    kinds.push(KIND_OF.get(whole));
  } else {
    const tokens = text
      .replace(/[()]/g, " ")
      .split(/\s+(?:OR|AND)\s+/i)
      .flatMap((part) => part.split(/\s+/))
      .map((token) => token.trim())
      .filter((token) => token !== "");
    for (const token of tokens) {
      const id = KIND_BY_LICENCE.get(token.toLowerCase());
      if (id === undefined) unknown.push(token);
      else kinds.push(KIND_OF.get(id));
    }
  }
  return { recognised: unknown.length === 0 && kinds.length > 0, kinds: [...new Set(kinds)], unknown, text };
}

/**
 * Verdicts consistent with every kind in play (intersection). For a
 * mixed expression this is deliberately the strictest reading.
 *
 * @param {LicenceKind[]} kinds
 * @returns {string[]}
 */
export function acceptableVerdicts(kinds) {
  if (kinds.length === 0) return [];
  return kinds
    .map((kind) => ACCEPTABLE_VERDICTS[kind] ?? [])
    .reduce((acc, list) => acc.filter((verdict) => list.includes(verdict)));
}

/**
 * Parses the JSON reference register. Throws on malformed JSON or a
 * non-array top level; per-row field problems are reported by
 * evaluateReferenceRows so one bad row does not hide the others.
 *
 * @param {string} text
 * @returns {ReferenceRow[]}
 */
export function parseRegister(text) {
  let data;
  try {
    data = JSON.parse(text);
  } catch (err) {
    throw new Error(`reference register is not valid JSON: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!Array.isArray(data)) {
    throw new Error("reference register must be a JSON array of {project, path, licence, verdict} rows");
  }
  return data;
}

/** Licence-file basenames: LICENSE, LICENSE.md, LICENSE-MIT, LICENCE.txt, COPYING, … */
const LICENCE_FILE = /^(?:un)?licen[cs]e(?:[._-]|$)|^copying(?:[._-]|$)/i;

/**
 * @param {string} dir
 * @returns {string | null} licence file name inside dir, or null
 */
export function findLicenceFile(dir) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return null;
  }
  const hit = entries.find((entry) => entry.isFile() && LICENCE_FILE.test(entry.name));
  return hit ? hit.name : null;
}

/**
 * Checks register rows against the recognised licences, verdict
 * consistency, and (for non-placeholder rows) the filesystem under
 * rootDir.
 *
 * @param {unknown[]} rows
 * @param {{ rootDir: string }} opts
 * @returns {{ problems: string[]; unverified: ReferenceRow[] }}
 */
export function evaluateReferenceRows(rows, { rootDir }) {
  const problems = [];
  const unverified = [];
  const seen = new Set();
  rows.forEach((raw, index) => {
    const row = raw && typeof raw === "object" ? raw : {};
    const project = typeof row.project === "string" && row.project.trim() !== "" ? row.project.trim() : `<row ${index + 1}>`;
    const label = project;
    if (seen.has(project.toLowerCase())) {
      problems.push(`${label}: duplicate project in reference register`);
    }
    seen.add(project.toLowerCase());

    const rowProblemsBefore = problems.length;
    for (const field of ["project", "path", "licence", "verdict"]) {
      if (typeof row[field] !== "string" || row[field].trim() === "") {
        problems.push(`${label}: missing or empty "${field}" in reference register`);
      }
    }
    if (problems.length > rowProblemsBefore) return;

    const verdict = row.verdict.trim().toLowerCase();
    const classified = classifyLicence(row.licence);
    if (!classified.recognised) {
      problems.push(
        classified.text === ""
          ? `${label}: licence is missing`
          : `${label}: unrecognised licence "${classified.text}"${classified.unknown.length ? ` (unknown: ${classified.unknown.join(", ")})` : ""}`,
      );
      return;
    }
    if (!VERDICTS.includes(verdict)) {
      problems.push(`${label}: unrecognised verdict "${row.verdict.trim()}" (allowed: ${VERDICTS.join(", ")})`);
      return;
    }
    const acceptable = acceptableVerdicts(classified.kinds);
    if (!acceptable.includes(verdict)) {
      problems.push(
        `${label}: verdict "${verdict}" contradicts licence "${classified.text}" (${classified.kinds.join("+")}); acceptable verdict(s): ${acceptable.join(", ")}`,
      );
      return;
    }

    if (row.placeholder === true) {
      unverified.push(row);
      return;
    }

    const resolved = path.isAbsolute(row.path) ? row.path : path.join(rootDir, row.path);
    if (!fs.existsSync(resolved)) {
      problems.push(`${label}: path does not exist: ${row.path} (looked under ${rootDir})`);
      return;
    }
    const searchDir = fs.statSync(resolved).isDirectory() ? resolved : path.dirname(resolved);
    const licenceFile = findLicenceFile(searchDir);
    if (classified.kinds.includes("none")) {
      if (licenceFile !== null) {
        problems.push(`${label}: register records licence "none" but a licence file is present: ${licenceFile} in ${row.path}`);
      }
    } else if (licenceFile === null) {
      problems.push(`${label}: missing LICENSE file in ${row.path} (licence "${classified.text}" is recorded but no licence file was found)`);
    }
  });
  return { problems, unverified };
}

/** @param {unknown} value */
function cell(value) {
  return String(value ?? "").replace(/[\r\n]+/g, " ").replace(/\|/g, "\\|").trim();
}

/**
 * Renders the markdown section for docs/licences.md. Reference rows only;
 * the npm table (Name | Version | Licence | Purpose) is not emitted or
 * touched here.
 *
 * @param {ReferenceRow[]} rows
 * @returns {string}
 */
export function renderMarkdownSection(rows) {
  const lines = [
    "## Reference projects",
    "",
    "Reference (non-npm) projects are registered in `docs/licences-reference.json` —",
    "one row per project: project, path, licence, verdict. They are checked by",
    "`node scripts/licences-reference.mjs`, which verifies that the licence is recognised,",
    "that the verdict does not contradict the licence, and (for rows whose path is",
    "confirmed) that a licence file exists at the path and the path exists at all.",
    "Rows marked *(placeholder — unverified)* have not yet had their vendored path",
    "confirmed against a real tree; they are licence/verdict checked only and are",
    "reported as UNVERIFIED by the scanner until the placeholder is removed.",
    "",
    "| Project | Path | Licence | Verdict |",
    "|---|---|---|---|",
  ];
  for (const row of rows) {
    const suffix = row && row.placeholder === true ? " *(placeholder — unverified)*" : "";
    lines.push(`| ${cell(row?.project)} | ${cell(row?.path)}${suffix} | ${cell(row?.licence)} | ${cell(row?.verdict)} |`);
  }
  lines.push(
    "",
    "Generated by `node scripts/licences-reference.mjs --markdown` from",
    "`docs/licences-reference.json`. Do not edit this section by hand — edit the",
    "register and regenerate.",
    "",
  );
  return lines.join("\n");
}

const USAGE = `Usage: node scripts/licences-reference.mjs [--register <path>] [--root <dir>] [--markdown]
  --register <path>  reference register JSON (default: docs/licences-reference.json)
  --root <dir>       root that row paths resolve against (default: repository root)
  --markdown         print the markdown section for docs/licences.md to stdout
Checks exit 1 on unknown licences, verdict/licence contradictions, missing
paths, and missing LICENSE files.`;

function main(argv) {
  const args = { register: DEFAULT_REGISTER, root: REPO_ROOT, markdown: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--markdown") args.markdown = true;
    else if (arg === "--help" || arg === "-h") { console.log(USAGE); return 0; }
    else if (arg === "--register" || arg === "--root") {
      const value = argv[++i];
      if (value === undefined) { console.error(`error: ${arg} requires a value\n${USAGE}`); return 2; }
      if (arg === "--register") args.register = path.resolve(value);
      else args.root = path.resolve(value);
    } else {
      console.error(`error: unknown argument "${arg}"\n${USAGE}`);
      return 2;
    }
  }

  let rows;
  try {
    rows = parseRegister(fs.readFileSync(args.register, "utf8"));
  } catch (err) {
    console.error(`error: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }

  const { problems, unverified } = evaluateReferenceRows(rows, { rootDir: args.root });
  for (const row of unverified) {
    console.error(`UNVERIFIED: ${row.project} (${row.path}) — placeholder row; licence/verdict checked, filesystem not checked`);
  }

  if (args.markdown) {
    process.stdout.write(renderMarkdownSection(rows));
  }
  if (problems.length > 0) {
    for (const problem of problems) console.error(problem);
    console.error(`licences-reference FAILED: ${problems.length} problem(s) in ${args.register}`);
    return 1;
  }
  if (!args.markdown) {
    console.log(
      `licences-reference ok: ${rows.length} reference row(s) checked against ${args.register}` +
        (unverified.length ? `; ${unverified.length} placeholder row(s) unverified: ${unverified.map((r) => r.project).join(", ")}` : ""),
    );
  }
  return 0;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  process.exitCode = main(process.argv.slice(2));
}
