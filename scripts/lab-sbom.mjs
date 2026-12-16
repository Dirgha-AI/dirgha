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
// --check validates the package set and, when the output file exists, that the
// committed bytes match a fresh generation.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_OUT = resolve(ROOT, "sbom", "lab-sbom.cdx.json");
const EPOCH = Number(process.env.SOURCE_DATE_EPOCH ?? 0);
if (!Number.isInteger(EPOCH) || EPOCH < 0) {
  console.error("SBOM: SOURCE_DATE_EPOCH must be a non-negative integer");
  process.exit(2);
}
const TIMESTAMP = new Date(EPOCH * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");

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

function purl(name, version) {
  const [scope, base] = name.startsWith("@") ? name.slice(1).split("/") : [null, name];
  return scope === null
    ? `pkg:npm/${base}@${version}`
    : `pkg:npm/%40${scope}/${base}@${version}`;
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

function build() {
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
        licenses: [{ license: { id: "Apache-2.0" } }],
      };
    })
    .sort((left, right) => left.name.localeCompare(right.name));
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

function check(document, out) {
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
  if (existsSync(out)) {
    const existing = readFileSync(out, "utf8");
    if (existing !== `${JSON.stringify(document, null, 2)}\n`) errors.push(`existing SBOM differs from a fresh generation: ${out}`);
  }
  return errors;
}

const args = parseArgs(process.argv.slice(2));
let document;
try {
  document = build();
} catch (error) {
  console.error(`SBOM: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}

if (args.check) {
  const errors = check(document, args.out);
  if (errors.length > 0) {
    for (const error of errors) console.error(`SBOM CHECK: ${error}`);
    process.exit(1);
  }
  console.log(`SBOM check passed: ${document.components.length + 1} components`);
  process.exit(0);
}

mkdirSync(dirname(args.out), { recursive: true });
const temp = `${args.out}.${process.pid}.tmp`;
writeFileSync(temp, `${JSON.stringify(document, null, 2)}\n`, "utf8");
renameSync(temp, args.out);
console.log(`SBOM written: ${args.out}`);
