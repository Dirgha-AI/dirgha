#!/usr/bin/env node
/**
 * check-provenance.mjs — offline dependency provenance / licence gate.
 *
 * Reads the repository's dependency lockfiles (npm package-lock.json files,
 * Cargo.lock files, pyproject.toml / Python requirement locks), collects each
 * component, version and resolved licence, and classifies every component as:
 *
 *   permissive      MIT / Apache-2.0 / BSD-2/3 / ISC / MPL-2.0 / 0BSD /
 *                   Unlicense and other standard permissive licences
 *   reference-only  GPL / AGPL / LGPL / SSPL (allowed only with an explicit
 *                   allowlist entry that carries a rationale)
 *   unknown         anything unrecognised or missing (allowed only with an
 *                   explicit allowlist entry that carries a rationale)
 *
 * Exit 1 if any component is reference-only or unknown and is not allowlisted.
 * Missing lockfiles are reported, not fatal. The script is deterministic (no
 * clock, no network, sorted output) and emits a CycloneDX-ish JSON SBOM and a
 * Markdown inventory table.
 *
 * Usage:
 *   node scripts/release/check-provenance.mjs [options]
 *     --root <dir>          project root (default: repository root)
 *     --allowlist <file>    allowlist JSON (default: scripts/release/licence-allowlist.json)
 *     --evidence <file>     licence evidence ledger (default: scripts/release/licence-evidence.json)
 *     --no-evidence         ignore the evidence ledger (fail closed on unknowns)
 *     --format <fmt>        markdown (default) | json | summary
 *     --sbom <file>         write CycloneDX-ish JSON SBOM to file
 *     --markdown <file>     write Markdown inventory table to file
 *     --provenance <file>   write docs/release/PROVENANCE.md-style summary to file
 *     --help                show this help
 *
 * Cargo.lock carries no licence metadata. Local workspace crates resolve from
 * their Cargo.toml; registry crates resolve offline from an already-populated
 * CARGO_HOME/registry/src cache if present. If neither is available the licence
 * is recorded as unknown (fail-closed) — no network is ever used.
 *
 * Licences that no local source can supply are resolved from the committed
 * evidence ledger (default `scripts/release/licence-evidence.json`), which
 * records, per component, the licence, the raw registry answer, the URL it was
 * read from, and the retrieval date. The ledger is produced by
 * `scripts/release/resolve-licences.mjs`; this script only reads it. A ledger
 * entry without an evidence URL is rejected, and an entry never overrides a
 * licence the lockfile already states.
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(SCRIPT_DIR, "..", "..");
export const DEFAULT_ALLOWLIST = path.join(SCRIPT_DIR, "licence-allowlist.json");
export const DEFAULT_EVIDENCE = path.join(SCRIPT_DIR, "licence-evidence.json");
const TOOL_VERSION = "1.0.0";

// ---------------------------------------------------------------------------
// Licence classification
// ---------------------------------------------------------------------------

/** Standard permissive SPDX ids (lowercase -> canonical id). */
const PERMISSIVE_IDS = new Map(
  [
    "MIT",
    "MIT-0",
    "Apache-1.1",
    "Apache-2.0",
    "Apache-2.0 WITH LLVM-exception",
    "BSD",
    "BSD-1-Clause",
    "BSD-2-Clause",
    "BSD-3-Clause",
    "0BSD",
    "ISC",
    "MPL-2.0",
    "Unlicense",
    "CC0-1.0",
    "CC-BY-3.0",
    "CC-BY-4.0",
    "Zlib",
    "BlueOak-1.0.0",
    "WTFPL",
    "Python-2.0",
    "PSF-2.0",
    "Unicode-3.0",
    "Unicode-DFS-2016",
    "BSL-1.0",
    "OFL-1.1",
    "Artistic-2.0",
    "AFL-3.0",
    "CC-BY-SA-3.0",
    // Standard SPDX ids that are permissive but rarely seen in lockfiles:
    // CDLA-Permissive-2.0 is a data licence with attribution duties only (used
    // by the bundled CA-root set); CNRI-Python is the permissive Python 1.6
    // heritage licence carried by CPython-derived test code. Both are listed by
    // SPDX and impose no copyleft, so they classify as permissive rather than
    // being pushed through the allowlist as if they were exceptions.
    "CDLA-Permissive-2.0",
    "CNRI-Python",
  ].map((id) => [id.toLowerCase(), id]),
);

/** Common non-SPDX spellings seen in lockfiles. */
const ALIASES = new Map([
  ["apache", "Apache-2.0"],
  ["apache 2.0", "Apache-2.0"],
  ["apache license 2.0", "Apache-2.0"],
  ["apache-2", "Apache-2.0"],
  ["mit license", "MIT"],
  ["bsd license", "BSD-3-Clause"],
  ["zlib license", "Zlib"],
]);

const REFERENCE_ONLY_RE = /^(?:A?GPL|LGPL|SSPL)(?:$|[-. ]|\d)/i;
const REFERENCE_ONLY_NAMES = new Map([
  ["gpl", "GPL"],
  ["gplv2", "GPL-2.0"],
  ["gplv3", "GPL-3.0"],
  ["agpl", "AGPL"],
  ["lgpl", "LGPL"],
  ["sspl", "SSPL-1.0"],
  ["gnu general public license", "GPL"],
  ["gnu affero general public license", "AGPL"],
  ["gnu lesser general public license", "LGPL"],
]);

/**
 * Classifies a single licence atom.
 * @param {string} raw
 */
function classifyAtom(raw) {
  const text = raw.trim();
  if (text === "") {
    return { category: "unknown", token: "(missing)", reason: "missing licence" };
  }
  // Strip a trailing "+" (SPDX "or later") but keep it as evidence.
  const base = text.replace(/\+$/, "").trim();
  const key = base.toLowerCase().replace(/\s+/g, " ");
  const alias = ALIASES.get(key);
  const canonical = alias ?? PERMISSIVE_IDS.get(key);
  if (canonical !== undefined) {
    return { category: "permissive", token: canonical };
  }
  if (REFERENCE_ONLY_RE.test(base)) {
    return { category: "reference-only", token: text };
  }
  if (REFERENCE_ONLY_NAMES.has(key)) {
    return { category: "reference-only", token: REFERENCE_ONLY_NAMES.get(key) };
  }
  if (/^gnu (?:affero |lesser )?general public licen[cs]e/i.test(base)) {
    return { category: "reference-only", token: text };
  }
  return { category: "unknown", token: text, reason: "unrecognised licence" };
}

/**
 * Tokenises and parses an SPDX-style licence expression. `/` is treated as OR
 * (a common npm lockfile spelling such as `MIT/Apache-2.0`).
 * @param {string} expression
 */
export function classifyLicence(expression) {
  const input = typeof expression === "string" ? expression.trim() : "";
  if (input === "") {
    return { category: "unknown", expression: "", unknown: ["(missing)"], referenceOnly: [] };
  }
  const normalised = input.replace(/\//g, " OR ");
  const rawTokens = normalised.match(/\(|\)|[^\s()]+/g) ?? [];
  let index = 0;

  const peek = () => rawTokens[index];
  const next = () => rawTokens[index++];

  function parsePrimary() {
    const token = next();
    if (token === undefined) {
      return { type: "atom", text: "" };
    }
    if (token === "(") {
      const inner = parseOr();
      if (peek() === ")") next();
      return inner;
    }
    if (token === ")") {
      return { type: "atom", text: "" };
    }
    let text = token;
    if ((peek() ?? "").toUpperCase() === "WITH") {
      next();
      const exception = next();
      if (exception !== undefined && exception !== ")" && exception !== "(") {
        text = `${text} WITH ${exception}`;
      } else if (exception === ")") {
        index -= 1;
      }
    }
    return { type: "atom", text };
  }

  function parseAnd() {
    let left = parsePrimary();
    while ((peek() ?? "").toUpperCase() === "AND") {
      next();
      left = { type: "and", left, right: parsePrimary() };
    }
    return left;
  }

  function parseOr() {
    let left = parseAnd();
    while ((peek() ?? "").toUpperCase() === "OR") {
      next();
      left = { type: "or", left, right: parseAnd() };
    }
    return left;
  }

  const tree = parseOr();

  const unknown = [];
  const referenceOnly = [];

  function evaluate(node) {
    if (node.type === "atom") {
      const atom = classifyAtom(node.text);
      if (atom.category === "unknown") unknown.push(atom.token);
      if (atom.category === "reference-only") referenceOnly.push(atom.token);
      return atom.category;
    }
    const left = evaluate(node.left);
    const right = evaluate(node.right);
    if (node.type === "and") {
      // Every term must be usable: unknown fails closed, then reference-only.
      if (left === "unknown" || right === "unknown") return "unknown";
      if (left === "reference-only" || right === "reference-only") return "reference-only";
      return "permissive";
    }
    // OR: choosing any permissive alternative suffices; otherwise report the
    // most informative failing class (reference-only before unknown, unless
    // an unknown option leaves the choice unproven).
    if (left === "permissive" || right === "permissive") return "permissive";
    if (left === "reference-only" || right === "reference-only") return "reference-only";
    return "unknown";
  }

  const category = evaluate(tree);
  return {
    category,
    expression: input,
    unknown: [...new Set(unknown)],
    referenceOnly: [...new Set(referenceOnly)],
  };
}

// ---------------------------------------------------------------------------
// Lockfile parsers
// ---------------------------------------------------------------------------

function readText(file) {
  try {
    return fs.readFileSync(file, "utf8");
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) };
  }
}

function npmLicense(entry) {
  if (!entry || typeof entry !== "object") return "";
  if (typeof entry.license === "string") return entry.license.trim();
  if (entry.license && typeof entry.license === "object" && typeof entry.license.type === "string") {
    return entry.license.type.trim();
  }
  if (Array.isArray(entry.licenses)) {
    const parts = entry.licenses
      .map((item) => (typeof item === "string" ? item : item && typeof item.type === "string" ? item.type : ""))
      .map((item) => item.trim())
      .filter(Boolean);
    if (parts.length > 0) return parts.join(" OR ");
  }
  return "";
}

function npmNameFromKey(key, entry) {
  if (entry && typeof entry.name === "string" && entry.name.trim() !== "") return entry.name.trim();
  const marker = "node_modules/";
  const at = key.lastIndexOf(marker);
  return at >= 0 ? key.slice(at + marker.length) : key;
}

/** Parses an npm package-lock.json (v2/v3 `packages`, v1 `dependencies`). */
export function parseNpmLock(lockPath, relSource) {
  const text = readText(lockPath);
  if (typeof text !== "string") return { components: [], error: `cannot read: ${text.error}` };
  let data;
  try {
    data = JSON.parse(text);
  } catch (err) {
    return { components: [], error: `invalid JSON: ${err instanceof Error ? err.message : String(err)}` };
  }
  const components = [];
  const entries = data && typeof data.packages === "object" && data.packages !== null ? data.packages : null;
  if (entries) {
    for (const [key, entry] of Object.entries(entries)) {
      if (key === "" || !entry || typeof entry !== "object" || entry.link === true) continue;
      const name = npmNameFromKey(key, entry);
      const version = typeof entry.version === "string" ? entry.version.trim() : "";
      if (!name) continue;
      components.push({
        source: relSource,
        ecosystem: "npm",
        name,
        version: version || "(none)",
        license: npmLicense(entry),
      });
    }
  } else if (data && typeof data.dependencies === "object" && data.dependencies !== null) {
    const walk = (deps) => {
      for (const [name, entry] of Object.entries(deps)) {
        if (!entry || typeof entry !== "object") continue;
        components.push({
          source: relSource,
          ecosystem: "npm",
          name,
          version: typeof entry.version === "string" ? entry.version.trim() : "(none)",
          license: npmLicense(entry),
        });
        if (entry.dependencies && typeof entry.dependencies === "object") walk(entry.dependencies);
      }
    };
    walk(data.dependencies);
  }
  return { components, error: null };
}

function tomlPackageLicense(tomlText) {
  const lines = tomlText.split(/\r?\n/);
  let section = "";
  let license = "";
  let workspaceLicense = "";
  let licenseFile = "";
  for (const rawLine of lines) {
    const line = rawLine.replace(/#.*$/, "").trim();
    if (line === "") continue;
    const sectionMatch = line.match(/^\[([^\]]+)\]$/);
    if (sectionMatch) {
      section = sectionMatch[1].trim();
      continue;
    }
    if (section === "package") {
      const quoted = line.match(/^license\s*=\s*"([^"]+)"/);
      if (quoted) license = quoted[1].trim();
      if (/^license\.workspace\s*=\s*true/.test(line)) license = license || "workspace";
      const fileMatch = line.match(/^license-file\s*=\s*"([^"]+)"/);
      if (fileMatch) licenseFile = fileMatch[1].trim();
    } else if (section === "workspace.package") {
      const quoted = line.match(/^license\s*=\s*"([^"]+)"/);
      if (quoted) workspaceLicense = quoted[1].trim();
    }
  }
  if (license === "workspace") return workspaceLicense || "";
  if (license) return license;
  if (licenseFile) return "";
  return workspaceLicense;
}

function extractTomlString(text, key) {
  const re = new RegExp(`^\\s*${key}\\s*=\\s*"([^"]*)"`, "m");
  const m = text.match(re);
  return m ? m[1].trim() : "";
}

function makeCargoResolver(lockAbs) {
  const lockDir = path.dirname(lockAbs);
  const cargoHome = process.env.CARGO_HOME || path.join(os.homedir(), ".cargo");
  const registrySrc = path.join(cargoHome, "registry", "src");
  let indexDirs = [];
  try {
    indexDirs = fs
      .readdirSync(registrySrc, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => path.join(registrySrc, d.name))
      .sort();
  } catch {
    indexDirs = [];
  }
  const cache = new Map();

  function registryLicence(name, version) {
    const key = `${name}@${version}`;
    if (cache.has(key)) return cache.get(key);
    for (const dir of indexDirs) {
      const manifest = path.join(dir, `${name}-${version}`, "Cargo.toml");
      if (fs.existsSync(manifest)) {
        const text = readText(manifest);
        if (typeof text === "string") {
          const lic = tomlPackageLicense(text);
          cache.set(key, lic);
          return lic;
        }
      }
    }
    cache.set(key, "");
    return "";
  }

  function localLicence(name) {
    const candidates = [
      path.join(lockDir, "Cargo.toml"),
      path.join(lockDir, "crates", name, "Cargo.toml"),
      path.join(lockDir, "..", "Cargo.toml"),
    ];
    for (const candidate of candidates) {
      if (!fs.existsSync(candidate)) continue;
      const text = readText(candidate);
      if (typeof text !== "string") continue;
      const direct = tomlPackageLicense(text);
      if (!direct) continue;
      if (candidate === path.join(lockDir, "Cargo.toml")) return direct;
      const pkgSection = text.match(/\[package\]([\s\S]*?)(?=\n\[|$)/);
      if (pkgSection && extractTomlString(pkgSection[1], "name") === name) return direct;
    }
    return "";
  }

  return function resolve(name, version, source) {
    if (!source) {
      // Local workspace package.
      const lic = localLicence(name);
      return lic ? { licence: lic, resolvedFrom: "local Cargo.toml" } : { licence: "", resolvedFrom: "local Cargo.toml (no license)" };
    }
    const lic = registryLicence(name, version);
    return lic
      ? { licence: lic, resolvedFrom: "offline cargo registry cache" }
      : { licence: "", resolvedFrom: "offline cargo registry cache (miss)" };
  };
}

/** Parses a Cargo.lock file, resolving licences offline where possible. */
export function parseCargoLock(lockPath, relSource) {
  const text = readText(lockPath);
  if (typeof text !== "string") return { components: [], error: `cannot read: ${text.error}` };
  const resolve = makeCargoResolver(lockPath);
  const components = [];
  const blocks = text.split(/\[\[package\]\]/).slice(1);
  for (const block of blocks) {
    const name = extractTomlString(block, "name");
    const version = extractTomlString(block, "version");
    if (!name) continue;
    const source = extractTomlString(block, "source");
    const { licence, resolvedFrom } = resolve(name, version, source);
    components.push({
      source: relSource,
      ecosystem: "cargo",
      name,
      version: version || "(none)",
      license: licence,
      resolvedFrom,
    });
  }
  return { components, error: null };
}

function pythonLicenseFromPyproject(text) {
  const project = text.match(/\[project\]([\s\S]*?)(?=\n\[|$)/);
  const poetry = text.match(/\[tool\.poetry\]([\s\S]*?)(?=\n\[|$)/);
  const section = project?.[1] ?? poetry?.[1] ?? "";
  if (!section) return { name: "", version: "", license: "" };
  const name = extractTomlString(section, "name");
  const version = extractTomlString(section, "version");
  let license = "";
  const quoted = section.match(/^\s*license\s*=\s*"([^"]+)"/m);
  const table = section.match(/^\s*license\s*=\s*\{[^}]*text\s*=\s*"([^"]+)"/m);
  const expr = section.match(/^\s*license\s*=\s*\{[^}]*expression\s*=\s*"([^"]+)"/m);
  if (table) license = table[1].trim();
  else if (expr) license = expr[1].trim();
  else if (quoted) license = quoted[1].trim();
  if (!license) {
    const cls = section.match(/^\s*classifiers\s*=\s*\[([\s\S]*?)\]/m);
    if (cls) {
      const m = cls[1].match(/License :: OSI Approved :: ([^"']+)/);
      if (m) license = m[1].trim();
    }
  }
  return { name, version, license };
}

function parsePythonLock(lockPath, relSource, ecosystem = "pypi") {
  const text = readText(lockPath);
  if (typeof text !== "string") return { components: [], error: `cannot read: ${text.error}` };
  const components = [];
  if (/requirements/i.test(path.basename(lockPath)) || /\n[a-zA-Z0-9_.-]+==/.test(text)) {
    for (const line of text.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (trimmed === "" || trimmed.startsWith("#") || trimmed.startsWith("-")) continue;
      if (/^\[\[package\]\]/.test(trimmed) || trimmed.startsWith("name =") || trimmed.startsWith("version =")) continue;
      const m = trimmed.match(/^([A-Za-z0-9][A-Za-z0-9_.-]*)(?:\[[^\]]+\])?==([^\s\\#]+)/);
      if (m) {
        components.push({
          source: relSource,
          ecosystem,
          name: m[1],
          version: m[2],
          license: "",
        });
      }
    }
  } else {
    // uv.lock / poetry.lock style [[package]] blocks with optional license.
    for (const block of text.split(/\[\[package\]\]/).slice(1)) {
      const name = extractTomlString(block, "name");
      const version = extractTomlString(block, "version");
      const license = extractTomlString(block, "license");
      if (!name) continue;
      components.push({
        source: relSource,
        ecosystem,
        name,
        version: version || "(none)",
        license,
      });
    }
  }
  return { components, error: null };
}

function parsePyproject(manifestPath, relSource) {
  const text = readText(manifestPath);
  if (typeof text !== "string") return { components: [], error: `cannot read: ${text.error}`, note: "" };
  const { name, version, license } = pythonLicenseFromPyproject(text);
  if (!name) {
    return { components: [], error: null, note: "no [project] or [tool.poetry] metadata" };
  }
  return {
    components: [
      {
        source: relSource,
        ecosystem: "pypi",
        name,
        version: version || "(none)",
        license,
      },
    ],
    error: null,
    note: "",
  };
}

// ---------------------------------------------------------------------------
// Source discovery
// ---------------------------------------------------------------------------

const SKIP_DIRS = new Set([
  ".git",
  "node_modules",
  "target",
  "dist",
  "coverage",
  ".venv",
  "__pycache__",
  "sbom",
  ".dirgha",
]);

const CANONICAL_SOURCES = [
  { path: "package-lock.json", kind: "npm" },
  { path: "desktop/package-lock.json", kind: "npm" },
  { path: "desktop/src-tauri/Cargo.lock", kind: "cargo" },
  { path: "Cargo.lock", kind: "cargo" },
  { path: "pyproject.toml", kind: "python" },
  { path: "desktop/sidecar-requirements.lock", kind: "python" },
  { path: "uv.lock", kind: "python" },
  { path: "poetry.lock", kind: "python" },
  { path: "requirements.txt", kind: "python" },
];

function sourceKindFor(rel) {
  const base = path.posix.basename(rel);
  if (base === "package-lock.json") return "npm";
  if (base === "Cargo.lock") return "cargo";
  if (base === "pyproject.toml") return "python";
  if (
    base === "uv.lock" ||
    base === "poetry.lock" ||
    base === "requirements.txt" ||
    /^requirements.*\.(?:txt|lock)$/.test(base) ||
    /-requirements\.lock$/.test(base)
  ) {
    return "python";
  }
  return null;
}

function discoverSources(root) {
  const found = new Map();
  for (const item of CANONICAL_SOURCES) found.set(item.path, item.kind);
  const walk = (relDir) => {
    let entries;
    try {
      entries = fs.readdirSync(path.join(root, relDir), { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue;
        walk(relDir === "" ? entry.name : `${relDir}/${entry.name}`);
      } else if (entry.isFile()) {
        const rel = relDir === "" ? entry.name : `${relDir}/${entry.name}`;
        const kind = sourceKindFor(rel);
        if (kind) found.set(rel, kind);
      }
    }
  };
  walk("");
  return [...found.entries()]
    .map(([rel, kind]) => ({ path: rel, kind }))
    .sort((a, b) => a.path.localeCompare(b.path));
}

// ---------------------------------------------------------------------------
// Allowlist
// ---------------------------------------------------------------------------

export function loadAllowlist(file) {
  if (!file || !fs.existsSync(file)) return { entries: [], problems: [], present: false };
  const text = readText(file);
  if (typeof text !== "string") return { entries: [], problems: [`allowlist unreadable: ${text.error}`], present: true };
  let data;
  try {
    data = JSON.parse(text);
  } catch (err) {
    return {
      entries: [],
      problems: [`allowlist is not valid JSON: ${err instanceof Error ? err.message : String(err)}`],
      present: true,
    };
  }
  const list = Array.isArray(data) ? data : data && Array.isArray(data.allow) ? data.allow : null;
  if (!list) {
    return { entries: [], problems: ['allowlist must be a JSON array or { "allow": [...] }'], present: true };
  }
  const entries = [];
  const problems = [];
  list.forEach((raw, i) => {
    const row = raw && typeof raw === "object" ? raw : {};
    const name = typeof row.name === "string" ? row.name.trim() : "";
    const rationale = typeof row.rationale === "string" ? row.rationale.trim() : "";
    if (!name) {
      problems.push(`allowlist row ${i + 1}: missing "name"`);
      return;
    }
    if (!rationale) {
      problems.push(`allowlist row ${i + 1} (${name}): missing "rationale" (required)`);
      return;
    }
    entries.push({
      name,
      version: typeof row.version === "string" ? row.version.trim() : "",
      license: typeof row.license === "string" ? row.license.trim() : "",
      source: typeof row.source === "string" ? row.source.trim() : "",
      rationale,
    });
  });
  return { entries, problems, present: true };
}

function matchAllowlist(component, entries) {
  for (const entry of entries) {
    if (entry.name.toLowerCase() !== component.name.toLowerCase()) continue;
    if (entry.version && entry.version !== component.version) continue;
    if (entry.license && entry.license.toLowerCase() !== component.license.toLowerCase()) continue;
    if (entry.source && entry.source !== component.source) continue;
    return entry;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Licence evidence ledger
// ---------------------------------------------------------------------------

/**
 * Loads the committed licence evidence ledger.
 *
 * Every row must name the ecosystem, component, version, licence and the URL
 * the licence was read from. Rows missing any of those are reported as
 * problems rather than applied: the ledger exists to make an offline
 * resolution auditable, not to assert licences by assertion.
 */
export function loadEvidence(file) {
  if (!file || !fs.existsSync(file)) return { entries: [], problems: [], present: false, byKey: new Map() };
  const text = readText(file);
  if (typeof text !== "string") {
    return { entries: [], problems: [`evidence ledger unreadable: ${text.error}`], present: true, byKey: new Map() };
  }
  let data;
  try {
    data = JSON.parse(text);
  } catch (err) {
    return {
      entries: [],
      problems: [`evidence ledger is not valid JSON: ${err instanceof Error ? err.message : String(err)}`],
      present: true,
      byKey: new Map(),
    };
  }
  const list = Array.isArray(data) ? data : data && Array.isArray(data.entries) ? data.entries : null;
  if (!list) {
    return {
      entries: [],
      problems: ['evidence ledger must be a JSON array or { "entries": [...] }'],
      present: true,
      byKey: new Map(),
    };
  }
  const entries = [];
  const problems = [];
  const byKey = new Map();
  list.forEach((raw, i) => {
    const row = raw && typeof raw === "object" ? raw : {};
    const ecosystem = typeof row.ecosystem === "string" ? row.ecosystem.trim() : "";
    const name = typeof row.name === "string" ? row.name.trim() : "";
    const version = typeof row.version === "string" ? row.version.trim() : "";
    const license = typeof row.license === "string" ? row.license.trim() : "";
    const evidence = typeof row.evidence === "string" ? row.evidence.trim() : "";
    const missing = [
      ecosystem ? "" : "ecosystem",
      name ? "" : "name",
      version ? "" : "version",
      license ? "" : "license",
      evidence ? "" : "evidence URL",
    ].filter(Boolean);
    if (missing.length > 0) {
      problems.push(`evidence row ${i + 1} (${name || "unnamed"}): missing ${missing.join(", ")}`);
      return;
    }
    if (!/^https?:\/\//.test(evidence)) {
      problems.push(`evidence row ${i + 1} (${name}): evidence must be an http(s) URL`);
      return;
    }
    const entry = {
      ecosystem,
      name,
      version,
      license,
      evidence,
      raw: typeof row.raw === "string" ? row.raw.trim() : "",
      retrieved: typeof row.retrieved === "string" ? row.retrieved.trim() : "",
    };
    entries.push(entry);
    byKey.set(evidenceKey(ecosystem, name, version), entry);
  });
  return { entries, problems, present: true, byKey };
}

function evidenceKey(ecosystem, name, version) {
  return `${ecosystem}\u0000${name.toLowerCase()}\u0000${version}`;
}

/** Finds ledger evidence for a component, or null. Exact ecosystem+name+version only. */
function matchEvidence(component, evidence) {
  if (!evidence || !evidence.byKey || evidence.byKey.size === 0) return null;
  return evidence.byKey.get(evidenceKey(component.ecosystem, component.name, component.version)) ?? null;
}

// ---------------------------------------------------------------------------
// Analysis
// ---------------------------------------------------------------------------

export function analyzeProject({ root = REPO_ROOT, allowlistPath = null, evidencePath = null } = {}) {
  const resolvedRoot = path.resolve(root);
  const effectiveAllowlist =
    allowlistPath === null ? path.join(resolvedRoot, "scripts", "release", "licence-allowlist.json") : allowlistPath;
  const effectiveEvidence =
    evidencePath === null ? path.join(resolvedRoot, "scripts", "release", "licence-evidence.json") : evidencePath;
  const allowlist = loadAllowlist(effectiveAllowlist);
  const evidence = effectiveEvidence === "" ? { entries: [], problems: [], present: false, byKey: new Map() } : loadEvidence(effectiveEvidence);
  const sources = discoverSources(resolvedRoot);
  const sourceReports = [];
  const missing = [];
  const allComponents = [];
  const problems = [...allowlist.problems, ...evidence.problems];
  let evidenceApplied = 0;

  for (const { path: rel, kind } of sources) {
    const abs = path.join(resolvedRoot, rel);
    if (!fs.existsSync(abs)) {
      missing.push(rel);
      sourceReports.push({ path: rel, kind, present: false, components: 0, note: "missing lockfile/manifest" });
      continue;
    }
    let parsed;
    if (kind === "npm") parsed = parseNpmLock(abs, rel);
    else if (kind === "cargo") parsed = parseCargoLock(abs, rel);
    else if (path.posix.basename(rel) === "pyproject.toml") parsed = parsePyproject(abs, rel);
    else parsed = parsePythonLock(abs, rel);
    if (parsed.error) {
      problems.push(`${rel}: ${parsed.error}`);
      sourceReports.push({ path: rel, kind, present: true, components: 0, note: parsed.error });
      continue;
    }
    sourceReports.push({
      path: rel,
      kind,
      present: true,
      components: parsed.components.length,
      note: parsed.note || "",
    });
    for (const comp of parsed.components) {
      let resolved = comp;
      const stated = classifyLicence(comp.license);
      // Evidence only fills gaps in the metadata: a licence the lockfile already
      // states is never overridden, so a GPL component cannot be "resolved" into
      // a permissive one by editing the ledger.
      if (stated.category === "unknown") {
        const found = matchEvidence(comp, evidence);
        if (found) {
          evidenceApplied += 1;
          resolved = {
            ...comp,
            license: found.license,
            resolvedFrom: `licence evidence: ${found.evidence}`,
          };
        }
      }
      const classified = classifyLicence(resolved.license);
      const allow = classified.category === "permissive" ? null : matchAllowlist(resolved, allowlist.entries);
      let status;
      if (classified.category === "permissive") status = "permissive";
      else if (allow) status = "allowlisted";
      else status = "blocked";
      allComponents.push({
        ...resolved,
        license: resolved.license || "",
        expression: classified.expression,
        classification: classified.category,
        status,
        unknownTokens: classified.unknown,
        referenceTokens: classified.referenceOnly,
        rationale: allow ? allow.rationale : "",
      });
    }
  }

  // Deterministic dedupe and ordering per source.
  const seen = new Set();
  const components = [];
  for (const comp of allComponents) {
    const key = [
      comp.source,
      comp.ecosystem,
      comp.name.toLowerCase(),
      comp.version,
      comp.license.toLowerCase(),
      comp.classification,
      comp.status,
    ].join("\u0000");
    if (seen.has(key)) continue;
    seen.add(key);
    components.push(comp);
  }
  components.sort(
    (a, b) =>
      a.source.localeCompare(b.source) ||
      a.name.localeCompare(b.name) ||
      a.version.localeCompare(b.version) ||
      a.license.localeCompare(b.license),
  );

  const counts = {
    total: components.length,
    permissive: 0,
    "reference-only": 0,
    unknown: 0,
    allowlisted: 0,
    blocked: 0,
  };
  for (const comp of components) {
    if (comp.classification === "permissive") counts.permissive += 1;
    else if (comp.classification === "reference-only") counts["reference-only"] += 1;
    else counts.unknown += 1;
    if (comp.status === "allowlisted") counts.allowlisted += 1;
    if (comp.status === "blocked") counts.blocked += 1;
  }

  return {
    schema: "dirgha-provenance/1",
    tool: { name: "check-provenance", version: TOOL_VERSION },
    allowlist: {
      present: allowlist.present,
      entries: allowlist.entries.length,
      problems: allowlist.problems,
    },
    evidence: {
      present: evidence.present,
      entries: evidence.entries.length,
      applied: evidenceApplied,
    },
    sources: sourceReports,
    missingLockfiles: missing,
    counts,
    components,
    problems,
  };
}

// ---------------------------------------------------------------------------
// Renderers
// ---------------------------------------------------------------------------

function cell(value) {
  return String(value ?? "")
    .replace(/[\r\n]+/g, " ")
    .replace(/\|/g, "\\|")
    .trim();
}

function purlFor(comp) {
  const type = comp.ecosystem === "npm" ? "npm" : comp.ecosystem === "cargo" ? "cargo" : "pypi";
  if (type === "npm" && comp.name.startsWith("@")) {
    const [scope, pkg] = comp.name.split("/");
    return `pkg:npm/${encodeURIComponent(scope)}/${encodeURIComponent(pkg ?? "")}@${encodeURIComponent(comp.version)}`;
  }
  return `pkg:${type}/${encodeURIComponent(comp.name)}@${encodeURIComponent(comp.version)}`;
}

function bomRefFor(comp) {
  return `${comp.source}#${comp.ecosystem}:${comp.name}@${comp.version}:${comp.license || "unknown"}`;
}

export function toSbom(result) {
  const components = result.components.map((comp) => {
    const rawLicense = comp.license.trim();
    const licenses =
      rawLicense === ""
        ? [{ license: { name: "unknown" } }]
        : /^[A-Za-z0-9 .+()/-]+$/.test(rawLicense)
          ? [{ expression: rawLicense }]
          : [{ license: { name: rawLicense } }];
    const properties = [
      { name: "dirgha:source", value: comp.source },
      { name: "dirgha:classification", value: comp.classification },
      { name: "dirgha:status", value: comp.status },
    ];
    if (comp.resolvedFrom) properties.push({ name: "dirgha:resolvedFrom", value: comp.resolvedFrom });
    if (comp.rationale) properties.push({ name: "dirgha:rationale", value: comp.rationale });
    if (comp.unknownTokens && comp.unknownTokens.length > 0) {
      properties.push({ name: "dirgha:unknownTokens", value: comp.unknownTokens.join(", ") });
    }
    return {
      type: "library",
      "bom-ref": bomRefFor(comp),
      name: comp.name,
      version: comp.version,
      purl: purlFor(comp),
      licenses,
      properties,
    };
  });
  const core = {
    bomFormat: "CycloneDX",
    specVersion: "1.5",
    version: 1,
    metadata: {
      timestamp: "1970-01-01T00:00:00Z",
      tools: [{ vendor: "Dirgha", name: result.tool.name, version: result.tool.version }],
      component: { type: "application", name: "dirgha", version: "unreleased" },
      properties: [
        { name: "dirgha:counts", value: JSON.stringify(result.counts) },
        { name: "dirgha:missingLockfiles", value: result.missingLockfiles.join(", ") },
        {
          name: "dirgha:sources",
          value: JSON.stringify(
            result.sources.map((s) => ({ path: s.path, kind: s.kind, present: s.present, components: s.components })),
          ),
        },
      ],
    },
    components,
    dependencies: [],
  };
  const digest = createHash("sha256").update(JSON.stringify(core)).digest("hex");
  const serial = `${digest.slice(0, 8)}-${digest.slice(8, 12)}-${digest.slice(12, 16)}-${digest.slice(16, 20)}-${digest.slice(20, 32)}`;
  return { serialNumber: `urn:uuid:${serial}`, ...core };
}

export function renderMarkdown(result) {
  const lines = [
    "# Dependency provenance inventory",
    "",
    "Generated by `scripts/release/check-provenance.mjs` (deterministic, offline).",
    "Classification policy: permissive licences only; reference-only or unknown",
    "licences require a rationale-bearing allowlist entry.",
    "",
    `Components: ${result.counts.total} — permissive ${result.counts.permissive}, reference-only ${result.counts["reference-only"]}, unknown ${result.counts.unknown}, allowlisted ${result.counts.allowlisted}, blocked ${result.counts.blocked}.`,
    "",
    "## Sources",
    "",
    "| Path | Kind | Present | Components | Note |",
    "|---|---|---|---|---|",
  ];
  for (const source of result.sources) {
    lines.push(
      `| ${cell(source.path)} | ${cell(source.kind)} | ${source.present ? "yes" : "no (missing)"} | ${source.components} | ${cell(source.note)} |`,
    );
  }
  if (result.missingLockfiles.length > 0) {
    lines.push("", `Missing lockfiles/manifests (reported, not fatal): ${result.missingLockfiles.map((p) => `\`${p}\``).join(", ")}.`);
  }
  if (result.problems.length > 0) {
    lines.push("", "## Problems", "");
    for (const problem of result.problems) lines.push(`- ${problem}`);
  }
  lines.push(
    "",
    "## Components",
    "",
    "| Source | Ecosystem | Component | Version | Licence | Classification | Status | Rationale |",
    "|---|---|---|---|---|---|---|---|",
  );
  for (const comp of result.components) {
    lines.push(
      `| ${cell(comp.source)} | ${cell(comp.ecosystem)} | ${cell(comp.name)} | ${cell(comp.version)} | ${cell(comp.license || "(missing)")} | ${cell(comp.classification)} | ${cell(comp.status)} | ${cell(comp.rationale)} |`,
    );
  }
  lines.push("");
  return lines.join("\n");
}

export function renderProvenanceDoc(result) {
  const licenceCounts = new Map();
  for (const comp of result.components) {
    if (!comp.license) continue;
    licenceCounts.set(comp.license, (licenceCounts.get(comp.license) ?? 0) + 1);
  }
  const sortedLicences = [...licenceCounts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const referenceOnly = result.components.filter((c) => c.classification === "reference-only");
  const unknown = result.components.filter((c) => c.classification === "unknown");
  const permissive = result.components.filter((c) => c.classification === "permissive");
  const fromEvidence = result.components.filter((c) => (c.resolvedFrom || "").startsWith("licence evidence: "));
  const lines = [
    "# Dependency provenance and licence summary",
    "",
    "Generated by `node scripts/release/check-provenance.mjs --provenance docs/release/PROVENANCE.md`.",
    "The script is deterministic and offline: it reads the committed lockfiles,",
    "the committed licence evidence ledger, and any already-populated local Cargo",
    "registry cache, never the network.",
    "Full machine-readable output is the CycloneDX-ish SBOM produced with",
    "`--sbom <file>` or `--format json` (attach it to the release; it is not",
    "committed).",
    "",
    "Policy: permissive licences only (MIT, Apache-2.0, BSD-2/3-Clause, ISC,",
    "MPL-2.0, 0BSD, Unlicense and other standard permissive ids). GPL/AGPL/",
    "LGPL/SSPL are reference-only and unknown/missing licences fail closed.",
    "A non-permissive component passes only when listed in",
    "`scripts/release/licence-allowlist.json` with a written rationale.",
    "Licence metadata that no local lockfile or registry cache can supply is",
    "resolved from the committed evidence ledger",
    "`scripts/release/licence-evidence.json` (registry URL and retrieval date per",
    "component), so the gate stays offline without guessing.",
    "",
    "## Current scan",
    "",
    `- Components scanned: **${result.counts.total}** across ${result.sources.filter((s) => s.present).length} present source(s); ${result.missingLockfiles.length} lockfile/manifest path(s) absent.`,
    `- Permissive: **${result.counts.permissive}**`,
    `- Reference-only: **${result.counts["reference-only"]}** (allowlisted ${referenceOnly.filter((c) => c.status === "allowlisted").length}, blocked ${referenceOnly.filter((c) => c.status === "blocked").length})`,
    `- Unknown/missing licence: **${result.counts.unknown}** (allowlisted ${unknown.filter((c) => c.status === "allowlisted").length}, blocked ${unknown.filter((c) => c.status === "blocked").length})`,
    `- Licence evidence ledger: **${result.evidence?.entries ?? 0}** entr(ies), applied to ${result.evidence?.applied ?? 0} component(s)`,
    `- Gate result: **${result.counts.blocked === 0 && result.problems.length === 0 ? "PASS" : "FAIL"}** (${result.counts.blocked} blocked component(s), ${result.problems.length} problem(s))`,
    "",
    "## Sources",
    "",
    "| Path | Kind | Present | Components | Note |",
    "|---|---|---|---|---|",
  ];
  for (const source of result.sources) {
    lines.push(
      `| ${cell(source.path)} | ${cell(source.kind)} | ${source.present ? "yes" : "no (missing)"} | ${source.components} | ${cell(source.note)} |`,
    );
  }
  if (result.missingLockfiles.length > 0) {
    lines.push("", `Absent lockfiles/manifests (reported, not fatal): ${result.missingLockfiles.map((p) => `\`${p}\``).join(", ")}.`);
  }
  lines.push(
    "",
    "## Licence counts",
    "",
    "| Licence expression | Components |",
    "|---|---:|",
  );
  for (const [licence, count] of sortedLicences) {
    lines.push(`| ${cell(licence)} | ${count} |`);
  }
  lines.push(
    "",
    "## Reference-only components",
    "",
  );
  if (referenceOnly.length === 0) {
    lines.push("None found.", "");
  } else {
    lines.push(
      "| Source | Component | Version | Licence | Status | Rationale |",
      "|---|---|---|---|---|---|",
    );
    for (const comp of referenceOnly) {
      const rationale =
        comp.rationale ||
        "Not allowlisted — blocked by the permissive-only policy. Remove/replace the dependency or add a written rationale-bearing allowlist entry after review.";
      lines.push(
        `| ${cell(comp.source)} | ${cell(comp.name)} | ${cell(comp.version)} | ${cell(comp.license)} | ${cell(comp.status)} | ${cell(rationale)} |`,
      );
    }
    lines.push("");
  }
  lines.push("## Unknown or missing-licence components", "");
  if (unknown.length === 0) {
    lines.push("None found.", "");
  } else {
    lines.push(
      "| Source | Component | Version | Licence | Status | Rationale |",
      "|---|---|---|---|---|---|",
    );
    for (const comp of unknown) {
      const rationale =
        comp.rationale ||
        `Not allowlisted — blocked by fail-closed policy (${comp.resolvedFrom || "no licence metadata resolved offline"}). Resolve the licence offline or add a written rationale-bearing allowlist entry.`;
      lines.push(
        `| ${cell(comp.source)} | ${cell(comp.name)} | ${cell(comp.version)} | ${cell(comp.license || "(missing)")} | ${cell(comp.status)} | ${cell(rationale)} |`,
      );
    }
    lines.push("");
  }
  lines.push(
    "## Resolved from committed licence evidence",
    "",
    "These components carried no licence metadata in any lockfile or local",
    "registry cache. Their licence is taken from",
    "`scripts/release/licence-evidence.json`, which records the registry URL and",
    "retrieval date for each. Re-run `node scripts/release/resolve-licences.mjs`",
    "after a lockfile change; unresolved components stay blocked.",
    "",
  );
  if (fromEvidence.length === 0) {
    lines.push("None.", "");
  } else {
    lines.push("| Component | Version | Licence | Evidence |", "|---|---|---|---|");
    for (const comp of fromEvidence) {
      lines.push(
        `| ${cell(comp.name)} | ${cell(comp.version)} | ${cell(comp.license)} | ${cell((comp.resolvedFrom || "").replace(/^licence evidence: /, ""))} |`,
      );
    }
    lines.push("");
  }
  lines.push(
    "## Allowlist",
    "",
    "`scripts/release/licence-allowlist.json` holds explicit exceptions. Each",
    "entry requires `name` and a non-empty `rationale`; `version`, `license`,",
    "and `source` optionally narrow the match. Entries without a rationale are",
    "rejected as allowlist problems, not silently applied.",
    "",
  );
  if (result.allowlist.problems.length > 0) {
    for (const problem of result.allowlist.problems) lines.push(`- ${problem}`);
    lines.push("");
  }
  lines.push(
    "## Permissive inventory",
    "",
    `All ${permissive.length} permissive component(s), grouped by source:`,
    "",
    "| Source | Ecosystem | Component | Version | Licence |",
    "|---|---|---|---|---|",
  );
  for (const comp of permissive) {
    lines.push(
      `| ${cell(comp.source)} | ${cell(comp.ecosystem)} | ${cell(comp.name)} | ${cell(comp.version)} | ${cell(comp.license)} |`,
    );
  }
  lines.push(
    "",
    "## Borrowed-code NOTICE pointers",
    "",
    "These are the canonical places where borrowed-code provenance and upstream",
    "attributions are recorded; this summary does not replace them:",
    "",
    "- `NOTICE` — product copyright and Apache-2.0 statement.",
    "- `THIRD_PARTY_NOTICES.md` — upstream projects, licences, and usage.",
    "- `CREDITS.md` — behavioural references and inspirations.",
    "- `desktop/PROVENANCE.json` — desktop npm dependency provenance records.",
    "- `app_server/_upstream/PROVENANCE.json` — vendored app-server upstream pin and patches.",
    "- `docs/licences-reference.json` and `docs/licences.md` — non-npm reference projects (project, path, licence, verdict) checked by `scripts/licences-reference.mjs`.",
    "- `desktop/public/licenses/` — bundled OFL font licence texts shipped with the desktop app.",
    "- `LICENSE`, `licenses/`, and `packages/*/LICENSE` — component-level licence texts.",
    "- `scripts/release/check-competitor-names.mjs` with `scripts/release/names.denylist.txt` — internal neutral-name gate (the denylist itself is release tooling, not product copy).",
    "",
  );
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

const USAGE = `Usage: node scripts/release/check-provenance.mjs [options]
  --root <dir>          project root (default: repository root)
  --allowlist <file>    allowlist JSON (default: scripts/release/licence-allowlist.json)
  --evidence <file>     licence evidence ledger (default: scripts/release/licence-evidence.json)
  --no-evidence         ignore the evidence ledger (fail closed on unknowns)
  --format <fmt>        markdown (default) | json | summary
  --sbom <file>         write CycloneDX-ish JSON SBOM to file
  --markdown <file>     write Markdown inventory table to file
  --provenance <file>   write docs/release/PROVENANCE.md-style summary to file
  --help                show this help
Exit 0 when every component is permissive or allowlisted with a rationale;
exit 1 on reference-only/unknown licences that are not allowlisted, or on
allowlist/parse problems. Missing lockfiles are reported, not fatal.`;

function parseArgs(argv) {
  const args = {
    root: REPO_ROOT,
    allowlistPath: null,
    evidencePath: null,
    format: "markdown",
    sbom: null,
    markdown: null,
    provenance: null,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      args.help = true;
    } else if (arg === "--no-evidence") {
      args.evidencePath = "";
    } else if (
      arg === "--root" ||
      arg === "--allowlist" ||
      arg === "--evidence" ||
      arg === "--format" ||
      arg === "--sbom" ||
      arg === "--markdown" ||
      arg === "--provenance"
    ) {
      const value = argv[++i];
      if (value === undefined) throw new Error(`${arg} requires a value`);
      if (arg === "--root") args.root = path.resolve(value);
      else if (arg === "--allowlist") args.allowlistPath = path.resolve(value);
      else if (arg === "--evidence") args.evidencePath = path.resolve(value);
      else if (arg === "--format") args.format = value;
      else if (arg === "--sbom") args.sbom = path.resolve(value);
      else if (arg === "--markdown") args.markdown = path.resolve(value);
      else if (arg === "--provenance") args.provenance = path.resolve(value);
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  if (!["markdown", "json", "summary"].includes(args.format)) {
    throw new Error(`--format must be markdown, json or summary (got ${args.format})`);
  }
  return args;
}

function main(argv) {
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
  const result = analyzeProject({ root: args.root, allowlistPath: args.allowlistPath, evidencePath: args.evidencePath });
  const sbom = toSbom(result);
  if (args.sbom) {
    fs.mkdirSync(path.dirname(args.sbom), { recursive: true });
    fs.writeFileSync(args.sbom, `${JSON.stringify(sbom, null, 2)}\n`);
  }
  const markdown = renderMarkdown(result);
  if (args.markdown) {
    fs.mkdirSync(path.dirname(args.markdown), { recursive: true });
    fs.writeFileSync(args.markdown, `${markdown}\n`);
  }
  if (args.provenance) {
    fs.mkdirSync(path.dirname(args.provenance), { recursive: true });
    fs.writeFileSync(args.provenance, renderProvenanceDoc(result));
  }

  for (const missing of result.missingLockfiles) {
    console.error(`MISSING lockfile/manifest (reported, not fatal): ${missing}`);
  }
  for (const problem of result.problems) {
    console.error(`PROBLEM: ${problem}`);
  }
  for (const comp of result.components) {
    if (comp.status !== "blocked") continue;
    const why =
      comp.classification === "reference-only"
        ? "reference-only licence is not allowlisted with a rationale"
        : `unknown licence (${comp.unknownTokens.join(", ") || "missing"}) is not allowlisted with a rationale`;
    const licenceLabel = comp.license || "(missing)";
    console.error(
      `FAIL ${comp.source}: ${comp.name}@${comp.version} licence="${licenceLabel}" classification=${comp.classification} — ${why}`,
    );
  }

  if (args.format === "json") {
    process.stdout.write(`${JSON.stringify(sbom, null, 2)}\n`);
  } else if (args.format === "summary") {
    console.log(
      `provenance: ${result.counts.total} component(s): permissive ${result.counts.permissive}, reference-only ${result.counts["reference-only"]}, unknown ${result.counts.unknown}, allowlisted ${result.counts.allowlisted}, blocked ${result.counts.blocked}; missing lockfiles ${result.missingLockfiles.length}`,
    );
  } else {
    process.stdout.write(markdown);
  }

  if (result.problems.length > 0) {
    console.error(`check-provenance FAILED: ${result.problems.length} problem(s), ${result.counts.blocked} blocked component(s)`);
    return 1;
  }
  if (result.counts.blocked > 0) {
    console.error(`check-provenance FAILED: ${result.counts.blocked} blocked component(s) (reference-only or unknown licence without allowlist rationale)`);
    return 1;
  }
  console.error(`check-provenance ok: ${result.counts.total} component(s), ${result.counts.allowlisted} allowlisted, ${result.missingLockfiles.length} missing lockfile(s)`);
  return 0;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  process.exitCode = main(process.argv.slice(2));
}
