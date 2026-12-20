#!/usr/bin/env node
// Generate or verify a deterministic CycloneDX SBOM for the Dirgha Lab packages.
//
// Usage:
//   node scripts/lab-sbom.mjs [--out <file>]
//   node scripts/lab-sbom.mjs --check [--out <file>]
//
// The SBOM covers package.json plus every packages/lab-*/package.json. It uses
// no external tool, no network and no clock: the timestamp comes from
// SOURCE_DATE_EPOCH (default 1970-01-01T00:00:00Z) and the serial number is
// derived from the component hashes, so output is byte-for-byte reproducible.
// --check validates the package set, the committed package licenses, the
// runtime dependency licenses (0 copyleft allowed in-process) and, when the
// output file exists, that the committed bytes match a fresh generation.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_OUT = resolve(ROOT, "sbom", "lab-sbom.cdx.json");
const EPOCH = Number(process.env.SOURCE_DATE_EPOCH ?? 0);
const TIMESTAMP = new Date((Number.isInteger(EPOCH) && EPOCH >= 0 ? EPOCH : 0) * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");

/**
 * Licenses that may run in-process. Weak copyleft (MPL, EPL, CDDL) and strong
 * copyleft (GPL, AGPL, LGPL, SSPL, ...) are all refused for runtime
 * dependencies; the charter only allows weak copyleft behind an external
 * process boundary, which this SBOM does not model.
 */
const COPYLEFT_PREFIXES = [
  "AGPL",
  "GPL",
  "LGPL",
  "SSPL",
  "BUSL",
  "BSL",
  "Elastic",
  "OSL",
  "EUPL",
  "MPL",
  "EPL",
  "CDDL",
  "CC-BY-SA",
  "CECILL",
];
const PERMISSIVE_PREFIXES = ["Apache", "MIT", "BSD", "ISC", "0BSD", "Unlicense", "CC0", "Zlib", "WTFPL", "BlueOak", "Python-2.0"];

function licenseTerm(term) {
  const normalized = term.trim().replace(/\+$/, "");
  if (normalized.length === 0) return "unknown";
  if (COPYLEFT_PREFIXES.some((prefix) => normalized.toUpperCase().startsWith(prefix.toUpperCase()))) return "copyleft";
  if (PERMISSIVE_PREFIXES.some((prefix) => normalized.toUpperCase().startsWith(prefix.toUpperCase()))) return "permissive";
  return "unknown";
}

/**
 * Classify an SPDX expression: `permissive`, `copyleft` or `unknown`.
 * OR alternatives are permissive when any alternative is permissive; AND
 * terms are copyleft when any term is copyleft. Unknown fails closed.
 */
export function classifyLicense(expression) {
  if (typeof expression !== "string" || expression.trim().length === 0) return "unknown";
  const expressionText = expression.replace(/[()]/g, " ").trim();
  const alternatives = expressionText.split(/\s+OR\s+/i).filter((part) => part.trim().length > 0);
  if (alternatives.length === 0) return "unknown";
  const classes = alternatives.map((alternative) => {
    const terms = alternative.split(/\s+AND\s+/i).map(licenseTerm).filter((term) => term.length > 0);
    if (terms.includes("copyleft")) return "copyleft";
    if (terms.includes("unknown")) return "unknown";
    return "permissive";
  });
  if (classes.includes("permissive")) return "permissive";
  if (classes.includes("copyleft")) return "copyleft";
  return "unknown";
}

/**
 * Collect the declared runtime dependencies of the given manifests
 * (dependencies + optionalDependencies), skipping workspace-internal links.
 * `resolveLicense(name, spec)` supplies the installed license; a missing
 * answer is recorded as `unknown` so the copyleft gate fails closed.
 */
export function collectRuntimeLicenses(manifests, resolveLicense = () => undefined) {
  const seen = new Map();
  for (const manifest of manifests) {
    const dependencies = { ...(manifest.dependencies ?? {}), ...(manifest.optionalDependencies ?? {}) };
    for (const [name, spec] of Object.entries(dependencies)) {
      const range = String(spec);
      if (name.startsWith("@dirgha/") || range.startsWith("file:") || range.startsWith("workspace:") || range.startsWith("link:")) continue;
      if (seen.has(name)) continue;
      const resolved = resolveLicense(name, range);
      const license = typeof resolved === "string" && resolved.trim().length > 0 ? resolved : "unknown";
      seen.set(name, { name, spec: range, license, classification: classifyLicense(license) });
    }
  }
  return [...seen.values()].sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));
}

function readManifest(path) {
  const manifest = JSON.parse(readFileSync(path, "utf8"));
  if (typeof manifest.name !== "string" || typeof manifest.version !== "string") {
    throw new Error(`${path}: name and version are required`);
  }
  return manifest;
}

function labManifestPaths() {
  return readdirSync(join(ROOT, "packages"), { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name.startsWith("lab-"))
    .map((entry) => join(ROOT, "packages", entry.name, "package.json"))
    .filter((path) => existsSync(path))
    .sort();
}

function purl(name, version) {
  const [scope, base] = name.startsWith("@") ? name.slice(1).split("/") : [null, name];
  return scope === null ? `pkg:npm/${base}@${version}` : `pkg:npm/%40${scope}/${base}@${version}`;
}

/** Build the deterministic CycloneDX document from the checked-in manifests. */
export function buildLabSbom() {
  const manifests = [readManifest(join(ROOT, "package.json")), ...labManifestPaths().map(readManifest)];
  const seen = new Set();
  const components = manifests
    .map((manifest) => {
      if (seen.has(manifest.name)) throw new Error(`Duplicate package name: ${manifest.name}`);
      seen.add(manifest.name);
      return {
        type: "library",
        name: manifest.name,
        version: manifest.version,
        purl: purl(manifest.name, manifest.version),
        "bom-ref": purl(manifest.name, manifest.version),
        licenses: [{ license: { id: typeof manifest.license === "string" ? manifest.license : "UNLICENSED" } }],
        properties: [{ name: "dirgha:runtime_dependencies", value: String(Object.keys(manifest.dependencies ?? {}).length) }],
      };
    })
    .sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));
  const digest = createHash("sha256")
    .update(JSON.stringify(components.map((component) => [component.name, component.version])))
    .digest("hex");
  const uuid = `${digest.slice(0, 8)}-${digest.slice(8, 12)}-5${digest.slice(13, 16)}-8${digest.slice(17, 20)}-${digest.slice(20, 32)}`;
  const root = components.find((component) => component.name === "@dirgha/code");
  if (root === undefined) throw new Error("Root package @dirgha/code is missing from the SBOM");
  return {
    bomFormat: "CycloneDX",
    specVersion: "1.5",
    serialNumber: `urn:uuid:${uuid}`,
    version: 1,
    metadata: {
      timestamp: TIMESTAMP,
      tools: [{ vendor: "Dirgha", name: "lab-sbom", version: "1" }],
      component: { ...root, type: "application" },
    },
    components: components.filter((component) => component.name !== "@dirgha/code"),
  };
}

/**
 * License report over the SBOM component set: every package in the document
 * must declare a non-copyleft license and its runtime dependencies must be
 * empty or permissively licensed. Unknown licenses are reported as errors.
 */
export function checkRuntimeLicenses(document, manifests, resolveLicense = () => undefined) {
  const errors = [];
  const components = [document.metadata.component, ...document.components];
  const byName = new Map(manifests.map((manifest) => [manifest.name, manifest]));
  for (const component of components) {
    const license = component.licenses?.[0]?.license?.id;
    const classification = classifyLicense(license);
    if (classification !== "permissive") errors.push(`component ${component.name} has ${classification} license: ${String(license)}`);
  }
  const runtime = collectRuntimeLicenses([...byName.values()], resolveLicense);
  for (const entry of runtime) {
    if (entry.classification !== "permissive") errors.push(`runtime dependency ${entry.name} has ${entry.classification} license: ${entry.license}`);
  }
  return {
    ok: errors.length === 0,
    components: components.length,
    runtime_dependencies: runtime.length,
    violations: errors.length,
    errors,
  };
}

export function installedLicense(name) {
  const installed = join(ROOT, "node_modules", name, "package.json");
  if (existsSync(installed)) {
    const manifest = JSON.parse(readFileSync(installed, "utf8"));
    if (typeof manifest.license === "string") return manifest.license;
    if (Array.isArray(manifest.licenses)) return manifest.licenses.map((entry) => entry?.type).filter(Boolean).join(" OR ");
  }
  const lockPath = join(ROOT, "package-lock.json");
  if (existsSync(lockPath)) {
    const lock = JSON.parse(readFileSync(lockPath, "utf8"));
    const entry = lock?.packages?.[`node_modules/${name}`];
    if (typeof entry?.license === "string") return entry.license;
  }
  return undefined;
}

export function checkLabSbom(document, out, runtime) {
  const errors = [];
  const labDirs = readdirSync(join(ROOT, "packages"), { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name.startsWith("lab-"))
    .map((entry) => entry.name)
    .sort();
  const shipped = new Set(document.components.map((component) => component.name));
  for (const dir of labDirs) {
    const manifest = readManifest(join(ROOT, "packages", dir, "package.json"));
    if (!shipped.has(manifest.name)) errors.push(`missing Lab package: ${manifest.name}`);
  }
  for (const component of document.components) {
    if (!/^pkg:npm\/(%40[a-z0-9-]+\/)?[a-z0-9._-]+@[0-9]+\.[0-9]+\.[0-9]+/.test(component.purl)) {
      errors.push(`invalid purl: ${component.purl}`);
    }
    if (component.purl !== purl(component.name, component.version)) errors.push(`purl does not match name/version: ${component.name}`);
  }
  const serial = new Set(document.components.map((component) => component.purl));
  if (serial.size !== document.components.length) errors.push("duplicate components");
  errors.push(...runtime.errors);
  if (existsSync(out)) {
    const existing = readFileSync(out, "utf8");
    if (existing !== `${JSON.stringify(document, null, 2)}\n`) errors.push(`existing SBOM differs from a fresh generation: ${out}`);
  }
  return errors;
}

function parseArgs(argv) {
  const args = { check: false, out: DEFAULT_OUT };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--check") args.check = true;
    else if (arg === "--out" && argv[i + 1]) args.out = resolve(argv[(i += 1)]);
    else if (arg === "--help" || arg === "-h") {
      console.log("Usage: node scripts/lab-sbom.mjs [--check] [--out <file>]");
      process.exit(0);
    } else {
      console.error(`Unknown or incomplete argument: ${arg}`);
      process.exit(2);
    }
  }
  return args;
}

function main() {
  if (!Number.isInteger(EPOCH) || EPOCH < 0) {
    console.error("SBOM: SOURCE_DATE_EPOCH must be a non-negative integer");
    process.exit(2);
  }
  const args = parseArgs(process.argv.slice(2));
  let document;
  let runtime;
  try {
    document = buildLabSbom();
    const manifests = [readManifest(join(ROOT, "package.json")), ...labManifestPaths().map(readManifest)];
    runtime = checkRuntimeLicenses(document, manifests, installedLicense);
  } catch (error) {
    console.error(`SBOM: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }

  if (args.check) {
    const errors = checkLabSbom(document, args.out, runtime);
    if (errors.length > 0) {
      for (const error of errors) console.error(`SBOM CHECK: ${error}`);
      process.exit(1);
    }
    console.log(
      `SBOM check passed: ${document.components.length + 1} components; 0 copyleft runtime licenses (${runtime.runtime_dependencies} external runtime dependencies)`,
    );
    process.exit(0);
  }

  mkdirSync(dirname(args.out), { recursive: true });
  const temp = `${args.out}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify(document, null, 2)}\n`, "utf8");
  renameSync(temp, args.out);
  console.log(`SBOM written: ${args.out}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
