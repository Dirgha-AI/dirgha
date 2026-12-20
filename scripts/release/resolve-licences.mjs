#!/usr/bin/env node
/**
 * resolve-licences.mjs — resolve licence metadata for lockfile components that
 * the offline gate cannot classify, and write the evidence ledger it reads.
 *
 * `check-provenance.mjs` is deliberately offline and deterministic: it reads
 * committed lockfiles plus any already-populated local Cargo registry cache.
 * When a component's licence is missing there (a registry cache hit at a
 * different version, a Python requirements lock, a nested npm tarball that only
 * says "SEE LICENSE IN LICENSE.txt") the gate fails closed and reports the
 * component as unknown — which is correct, but leaves the release with no way
 * to distinguish "licence is permissive, metadata is absent" from "licence is
 * actually a problem".
 *
 * This script is the network-side half of that split. It asks the public
 * registry for the exact locked version of every non-permissive component,
 * normalises the answer to an SPDX expression, and writes
 * `scripts/release/licence-evidence.json`:
 *
 *   { "entries": [ { ecosystem, name, version, license, raw, evidence,
 *                    retrieved } ] }
 *
 * The ledger is committed so the gate keeps working with no network. Every
 * entry names the URL it came from and the date it was read; the gate refuses
 * to use an entry without an `evidence` URL. Nothing here is inferred: if the
 * registry cannot supply a licence for the exact version, no entry is written
 * and the gate keeps reporting that component as blocked.
 *
 * Usage:
 *   node scripts/release/resolve-licences.mjs            # resolve + write ledger
 *   node scripts/release/resolve-licences.mjs --dry-run  # print what would change
 *   node scripts/release/resolve-licences.mjs --check    # exit 1 if ledger is stale
 *     --root <dir>        project root (default: repository root)
 *     --out <file>        ledger path (default: scripts/release/licence-evidence.json)
 *     --offline           only report unresolved components (no network)
 *     --force             write a partial ledger when some components do not resolve
 *     --help
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { analyzeProject, REPO_ROOT, classifyLicence } from "./check-provenance.mjs";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_OUT = path.join(SCRIPT_DIR, "licence-evidence.json");
const SCHEMA = "dirgha-licence-evidence/1";
const CONCURRENCY = 6;
const RETRIES = 3;
const USER_AGENT = "dirgha-licence-resolver/1.0 (release tooling; https://github.com/Dirgha-AI/dirgha)";

// ---------------------------------------------------------------------------
// Normalisation: registry free text -> SPDX expression
// ---------------------------------------------------------------------------

/** Classifier / free-text spellings seen on PyPI, mapped to SPDX ids. */
export const PYTHON_LICENCE_ALIASES = new Map(
  [
    ["mit license", "MIT"],
    ["mit", "MIT"],
    ["mit licence", "MIT"],
    ["apache software license", "Apache-2.0"],
    ["apache 2.0", "Apache-2.0"],
    ["apache license 2.0", "Apache-2.0"],
    ["apache license, version 2.0", "Apache-2.0"],
    ["apache-2", "Apache-2.0"],
    ["apache-2.0", "Apache-2.0"],
    ["bsd license", "BSD-3-Clause"],
    ["bsd-3-clause", "BSD-3-Clause"],
    ["bsd 3-clause license", "BSD-3-Clause"],
    ["new bsd license", "BSD-3-Clause"],
    ["bsd-2-clause", "BSD-2-Clause"],
    ["isc license", "ISC"],
    ["isc license (iscl)", "ISC"],
    ["isc", "ISC"],
    ["mozilla public license 2.0 (mpl 2.0)", "MPL-2.0"],
    ["mpl-2.0", "MPL-2.0"],
    ["python software foundation license", "PSF-2.0"],
    ["psf", "PSF-2.0"],
    ["psf-2.0", "PSF-2.0"],
    ["python-2.0", "Python-2.0"],
    ["the unlicense (unlicense)", "Unlicense"],
    ["unlicense", "Unlicense"],
    ["zlib", "Zlib"],
    ["the zlib/libpng license", "Zlib"],
    ["gnu general public license v2 (gplv2)", "GPL-2.0-only"],
    ["gnu general public license v2 or later (gplv2+)", "GPL-2.0-or-later"],
    ["gnu general public license v3 (gplv3)", "GPL-3.0-only"],
    ["gnu general public license v3 or later (gplv3+)", "GPL-3.0-or-later"],
    ["gnu lesser general public license v2 (lgplv2)", "LGPL-2.0-only"],
    ["gnu lesser general public license v2 or later (lgplv2+)", "LGPL-2.0-or-later"],
    ["gnu lesser general public license v3 (lgplv3)", "LGPL-3.0-only"],
    ["gnu lesser general public license v3 or later (lgplv3+)", "LGPL-3.0-or-later"],
    ["gnu affero general public license v3", "AGPL-3.0-only"],
    ["gnu affero general public license v3 or later (agplv3+)", "AGPL-3.0-or-later"],
  ].map(([key, value]) => [key.toLowerCase(), value]),
);

/** PyPI free-text `license` fields that are longer prose; only exact matches are used. */
function normalisePythonFreeText(text) {
  const cleaned = String(text ?? "")
    .replace(/\s+/g, " ")
    .trim();
  if (cleaned === "") return "";
  for (const [pattern, spdx] of GNU_PREFIXES) if (pattern.test(cleaned)) return spdx;
  const direct = PYTHON_LICENCE_ALIASES.get(cleaned.toLowerCase());
  if (direct) return direct;
  // "<SPDX id> " prose such as "MIT License\n\nCopyright ...".
  const firstLine = cleaned.split(/\s*(?:\n|\r|\(c\)|copyright)\s*/i)[0].replace(/[.,;:]$/, "").trim();
  const firstLineHit = PYTHON_LICENCE_ALIASES.get(firstLine.toLowerCase());
  if (firstLineHit) return firstLineHit;
  // Bare SPDX expressions already classify (e.g. "Apache-2.0 OR MIT").
  if (classifyLicence(cleaned).category === "permissive") return cleaned;
  return "";
}

/** Free-text licence headings that name a GNU licence plus a qualifier. */
const GNU_PREFIXES = [
  [/^gplv?2-or-later\b/i, "GPL-2.0-or-later"],
  [/^gplv?2\+?\b/i, "GPL-2.0-or-later"],
  [/^gplv?2\b/i, "GPL-2.0-only"],
  [/^gplv?3-or-later\b/i, "GPL-3.0-or-later"],
  [/^gplv?3\b/i, "GPL-3.0-only"],
  [/^lgplv?2\.1-or-later\b/i, "LGPL-2.1-or-later"],
  [/^lgplv?3-or-later\b/i, "LGPL-3.0-or-later"],
  [/^lgplv?3\b/i, "LGPL-3.0-only"],
  [/^agplv?3-or-later\b/i, "AGPL-3.0-or-later"],
  [/^agplv?3\b/i, "AGPL-3.0-only"],
];

/** Sniffs an SPDX id out of a licence *text* (npm "SEE LICENSE IN <file>" fallback). */
export function sniffLicenceText(text) {
  const body = String(text ?? "");
  if (body === "") return "";
  if (/Apache License\s*,?\s*Version 2\.0/i.test(body)) return "Apache-2.0";
  if (/Mozilla Public License\s+Version 2\.0/i.test(body)) return "MPL-2.0";
  if (/Permission is hereby granted, free of charge/i.test(body)) return "MIT";
  if (
    /Permission to use, copy, modify, and(?:\/or)? distribute this software/i.test(body) &&
    /ISC/i.test(body)
  ) {
    return "ISC";
  }
  if (/Redistribution and use in source and binary forms/i.test(body)) {
    return /Neither the name/i.test(body) ? "BSD-3-Clause" : "BSD-2-Clause";
  }
  if (/This is free and unencumbered software released into the public domain/i.test(body)) return "Unlicense";
  return "";
}

/**
 * Extracts a licensable answer from a PyPI JSON payload.
 * Preference: PEP 639 `license_expression` > free-text `license` file heading >
 * OSI classifier. Free text outranks the classifier because it carries
 * qualifiers the classifier drops (e.g. "GPLv2-or-later with a special
 * exception"), and records the stricter reading when it does.
 */
export function normalisePypiLicence(info) {
  if (!info || typeof info !== "object") return { license: "", raw: "" };
  const expression = typeof info.license_expression === "string" ? info.license_expression.trim() : "";
  if (expression) {
    const mapped = normalisePythonFreeText(expression) || expression;
    if (classifyLicence(mapped).category !== "unknown") return { license: mapped, raw: expression };
  }
  const freeText = typeof info.license === "string" ? info.license.trim() : "";
  const mappedFreeText = normalisePythonFreeText(freeText);
  if (mappedFreeText) return { license: mappedFreeText, raw: freeText };
  const classifiers = Array.isArray(info.classifiers) ? info.classifiers : [];
  const osi = classifiers
    .map((entry) => (/^License :: OSI Approved :: (.+)$/.exec(entry ?? "") ?? [])[1])
    .filter(Boolean)
    .map((value) => value.trim());
  for (const candidate of osi) {
    const mapped = PYTHON_LICENCE_ALIASES.get(candidate.toLowerCase());
    if (mapped) return { license: mapped, raw: `classifier: ${candidate}` };
  }
  return { license: "", raw: freeText || osi.join(", ") };
}

/** Normalises a registry `license` string (crates.io / npm) to an SPDX-ish expression. */
export function normaliseRegistryLicence(raw) {
  const text = String(raw ?? "")
    .replace(/\s+/g, " ")
    .trim();
  if (text === "") return "";
  const direct = PYTHON_LICENCE_ALIASES.get(text.toLowerCase());
  if (direct) return direct;
  // crates.io uses "MIT/Apache-2.0" and "MIT OR Apache-2.0"; the gate treats "/" as OR.
  return text;
}

// ---------------------------------------------------------------------------
// Registry lookups
// ---------------------------------------------------------------------------

function encodeVersion(version) {
  return encodeURIComponent(version);
}

/** Registry metadata URL for a component; `null` when the ecosystem has no public lookup. */
export function evidenceUrlFor(component) {
  if (component.version.startsWith("(")) return null;
  if (component.ecosystem === "cargo") {
    return `https://crates.io/api/v1/crates/${encodeURIComponent(component.name)}/${encodeVersion(component.version)}`;
  }
  if (component.ecosystem === "npm") {
    // Keep the scope slash readable: registry.npmjs.org/@scope/name/1.2.3.
    const name = component.name.startsWith("@")
      ? (() => {
          const [scope, pkg] = component.name.split("/");
          return `@${encodeURIComponent(scope.replace(/^@/, ""))}/${encodeURIComponent(pkg ?? "")}`;
        })()
      : encodeURIComponent(component.name);
    return `https://registry.npmjs.org/${name}/${encodeVersion(component.version)}`;
  }
  if (component.ecosystem === "pypi") {
    return `https://pypi.org/pypi/${encodeURIComponent(component.name)}/${encodeVersion(component.version)}/json`;
  }
  return null;
}

async function fetchJson(url) {
  let lastError = null;
  for (let attempt = 1; attempt <= RETRIES; attempt += 1) {
    try {
      const response = await fetch(url, { headers: { "user-agent": USER_AGENT, accept: "application/json" } });
      if (response.status === 404) return { notFound: true };
      if (!response.ok) {
        lastError = new Error(`HTTP ${response.status}`);
      } else {
        return { data: await response.json() };
      }
    } catch (err) {
      lastError = err;
    }
    // Deterministic backoff without a floating clock in the ledger.
    await new Promise((resolve) => setTimeout(resolve, 250 * attempt));
  }
  return { error: lastError instanceof Error ? lastError.message : String(lastError) };
}

async function fetchText(url) {
  try {
    const response = await fetch(url, { headers: { "user-agent": USER_AGENT } });
    if (!response.ok) return { error: `HTTP ${response.status}` };
    return { text: await response.text() };
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * npm allows a package to say only "SEE LICENSE IN <file>". The licence then
 * lives in the published tarball, so read that file and sniff the licence from
 * its text. The evidence URL points at the licence text itself.
 */
async function npmLicenceFileFallback(component, raw) {
  const match = /^SEE LICEN[CS]E IN (.+)$/i.exec(raw.trim());
  if (!match) return null;
  const file = match[1].trim();
  const url = `https://unpkg.com/${component.name}@${component.version}/${file}`;
  const response = await fetchText(url);
  if (response.error) return { error: `${url}: ${response.error}` };
  const license = sniffLicenceText(response.text);
  if (!license) return { error: `${url}: no SPDX licence recognised in ${file}` };
  return { license, raw: `${file}: ${license}`, evidence: url };
}

function extractLicence(component, payload) {
  if (component.ecosystem === "cargo") {
    const licence = payload?.version?.license;
    return { license: normaliseRegistryLicence(licence), raw: typeof licence === "string" ? licence : "" };
  }
  if (component.ecosystem === "npm") {
    const licence = payload?.license ?? payload?.licenses;
    const raw = typeof licence === "string" ? licence : Array.isArray(licence) ? licence.join(" OR ") : "";
    return { license: normaliseRegistryLicence(raw), raw };
  }
  const { license, raw } = normalisePypiLicence(payload?.info ?? {});
  return { license: normaliseRegistryLicence(license) || license, raw };
}

// ---------------------------------------------------------------------------
// Ledger
// ---------------------------------------------------------------------------

function keyFor(entry) {
  return `${entry.ecosystem}\u0000${entry.name.toLowerCase()}\u0000${entry.version}`;
}

export function readLedger(file) {
  if (!fs.existsSync(file)) return { entries: [], present: false };
  const text = fs.readFileSync(file, "utf8");
  const data = JSON.parse(text);
  const entries = Array.isArray(data) ? data : Array.isArray(data?.entries) ? data.entries : [];
  return { entries, present: true };
}

function renderLedger(entries, retrieved) {
  return `${JSON.stringify(
    {
      schema: SCHEMA,
      generatedBy: "node scripts/release/resolve-licences.mjs",
      note: "Licence metadata read from the public package registry for the exact locked version. check-provenance.mjs reads this offline and only applies an entry where the lockfile states no licence; it never resolves anything by inference. An entry is only written when the registry names a licence for that version. Entries for components whose licence the lockfile already states (reference-only binaries that need an allowlist decision) are kept as the licence-text evidence behind those allowlist rationales.",
      retrieved,
      entries,
    },
    null,
    2,
  )}\n`;
}

async function mapLimited(items, limit, worker) {
  const results = new Array(items.length);
  let cursor = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const index = cursor;
      cursor += 1;
      results[index] = await worker(items[index], index);
    }
  });
  await Promise.all(runners);
  return results;
}

export async function resolveComponents(components, retrieved, { log = () => {} } = {}) {
  const entries = [];
  const unresolved = [];
  const targets = components.filter((component) => component.classification !== "permissive");
  await mapLimited(targets, CONCURRENCY, async (component) => {
    const url = evidenceUrlFor(component);
    if (!url) {
      unresolved.push({ ...component, reason: "no public registry lookup for this ecosystem/version" });
      return;
    }
    const response = await fetchJson(url);
    if (response.notFound) {
      unresolved.push({ ...component, reason: `no such version at ${url}` });
      return;
    }
    if (response.error) {
      unresolved.push({ ...component, reason: `${url}: ${response.error}` });
      return;
    }
    const extracted = extractLicence(component, response.data);
    let { license, raw } = extracted;
    let evidence = url;
    if ((!license || classifyLicence(license).category === "unknown") && component.ecosystem === "npm") {
      const fallback = await npmLicenceFileFallback(component, raw);
      if (fallback?.error) {
        unresolved.push({ ...component, reason: fallback.error });
        return;
      }
      if (fallback) {
        license = fallback.license;
        raw = fallback.raw;
        evidence = fallback.evidence;
      }
    }
    if (!license || classifyLicence(license).category === "unknown") {
      unresolved.push({ ...component, reason: `no usable licence at ${url} (raw: ${raw || "-"})` });
      return;
    }
    log(`resolved ${component.ecosystem}:${component.name}@${component.version} -> ${license}`);
    entries.push({
      ecosystem: component.ecosystem,
      name: component.name,
      version: component.version,
      license,
      raw,
      evidence,
      retrieved,
    });
  });
  entries.sort((a, b) => keyFor(a).localeCompare(keyFor(b)));
  const deduped = [];
  const seen = new Set();
  for (const entry of entries) {
    const key = keyFor(entry);
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(entry);
  }
  unresolved.sort((a, b) => keyFor(a).localeCompare(keyFor(b)));
  return { entries: deduped, unresolved };
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

const USAGE = `Usage: node scripts/release/resolve-licences.mjs [options]
  --root <dir>     project root (default: repository root)
  --out <file>     evidence ledger path (default: scripts/release/licence-evidence.json)
  --dry-run        print the resolution result, write nothing
  --check          exit 1 when the ledger no longer covers every locked component
  --offline        do not use the network; list components needing resolution
  --force          write a partial ledger even when some components do not resolve
  --help           show this help
The ledger records, per component, the licence, the raw registry answer, the
URL it came from and the retrieval date. check-provenance.mjs reads it offline.`;

function parseArgs(argv) {
  const args = { root: REPO_ROOT, out: DEFAULT_OUT, dryRun: false, check: false, offline: false, force: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--root" || arg === "--out") {
      const value = argv[++i];
      if (value === undefined) throw new Error(`${arg} requires a value`);
      if (arg === "--root") args.root = path.resolve(value);
      else args.out = path.resolve(value);
    } else if (arg === "--dry-run") args.dryRun = true;
    else if (arg === "--check") args.check = true;
    else if (arg === "--offline") args.offline = true;
    else if (arg === "--force") args.force = true;
    else if (arg === "--help" || arg === "-h") args.help = true;
    else throw new Error(`unknown argument: ${arg}`);
  }
  return args;
}

function todayIso() {
  return new Date().toISOString().slice(0, 10);
}

async function main(argv) {
  let args;
  try {
    args = parseArgs(argv);
  } catch (err) {
    console.error(`error: ${err instanceof Error ? err.message : String(err)}\n${USAGE}`);
    return 2;
  }
  if (args.help) {
    console.log(USAGE);
    return 0;
  }
  // `analyzeProject` is run with the evidence ledger switched off so the
  // targets are every component the lockfiles alone cannot classify — not just
  // the ones the ledger already covers.
  const analysis = analyzeProject({
    root: args.root,
    allowlistPath: path.join(args.root, "scripts", "release", "licence-allowlist.json"),
    evidencePath: "",
  });
  const targets = analysis.components.filter((component) => component.classification !== "permissive");
  if (args.offline) {
    for (const component of targets) {
      console.log(`${component.source}: ${component.ecosystem}:${component.name}@${component.version} licence="${component.license}" (${component.classification})`);
    }
    console.error(`resolve-licences: ${targets.length} component(s) need registry evidence`);
    return targets.length === 0 ? 0 : 1;
  }

  const { entries, unresolved } = await resolveComponents(analysis.components, todayIso(), {
    log: (line) => console.error(line),
  });
  for (const component of unresolved) {
    console.error(`unresolved ${component.source}: ${component.ecosystem}:${component.name}@${component.version} — ${component.reason}`);
  }
  const nonPermissive = entries.filter((entry) => classifyLicence(entry.license).category !== "permissive");
  for (const entry of nonPermissive) {
    console.error(`NOT PERMISSIVE ${entry.ecosystem}:${entry.name}@${entry.version} -> ${entry.license} (${entry.evidence})`);
  }

  if (args.dryRun) {
    console.log(JSON.stringify({ entries: entries.length, unresolved: unresolved.length, nonPermissive: nonPermissive.length }, null, 2));
    return unresolved.length === 0 ? 0 : 1;
  }

  if (args.check) {
    const existing = readLedger(args.out);
    const have = new Map(existing.entries.map((entry) => [keyFor(entry), entry]));
    const missing = entries.filter((entry) => !have.has(keyFor(entry)));
    const stale = existing.entries.filter((entry) => {
      const component = targets.find((item) => keyFor(item) === keyFor(entry));
      return !component;
    });
    if (missing.length > 0) {
      console.error(`resolve-licences: ledger is missing ${missing.length} component(s); re-run without --check`);
      return 1;
    }
    if (stale.length > 0) {
      console.error(`resolve-licences: ledger holds ${stale.length} entr(ies) no longer in any lockfile; re-run without --check`);
      return 1;
    }
    console.error(`resolve-licences: ledger covers ${existing.entries.length} component(s)`);
    return 0;
  }

  if (unresolved.length === 0) {
    fs.mkdirSync(path.dirname(args.out), { recursive: true });
    fs.writeFileSync(args.out, renderLedger(entries, todayIso()));
    console.error(
      `resolve-licences: wrote ${entries.length} evidence entr(ies) to ${path.relative(args.root, args.out)}; ${unresolved.length} unresolved`,
    );
    return 0;
  }

  // Fail closed: a partial ledger would silently drop evidence and re-block
  // components the previous ledger already covered. Keep the committed file
  // and let the gate keep failing until every component resolves.
  if (fs.existsSync(args.out) && !args.force) {
    console.error(
      `resolve-licences: ${unresolved.length} component(s) unresolved — leaving ${path.relative(args.root, args.out)} untouched (re-run with --force to write a partial ledger)`,
    );
    return 1;
  }
  fs.mkdirSync(path.dirname(args.out), { recursive: true });
  fs.writeFileSync(args.out, renderLedger(entries, todayIso()));
  console.error(
    `resolve-licences: wrote ${entries.length} evidence entr(ies) to ${path.relative(args.root, args.out)}; ${unresolved.length} unresolved`,
  );
  return 1;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (err) => {
      console.error(`resolve-licences failed: ${err instanceof Error ? err.stack ?? err.message : String(err)}`);
      process.exitCode = 1;
    },
  );
}
