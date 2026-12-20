#!/usr/bin/env node
// Offline, dry-run release planning for the Dirgha Lab packages.
//
// Usage:
//   node scripts/lab-release.mjs --dry-run [--version <v>] [--out <dir>] [--changelog <file>]
//
// Produces a deterministic plan plus the release notes and SBOM under
// --out (default sbom/release, which is gitignored). It never publishes,
// tags, pushes or edits package versions: those steps are human-gated.
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildLabSbom, checkLabSbom, checkRuntimeLicenses, installedLicense } from "./lab-sbom.mjs";
import { extractReleaseNotes, renderReleaseNotes } from "./lab-release-notes.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const RELEASE_PLAN_SCHEMA = "dirgha.lab.release-plan/1";

function compareNames(left, right) {
  return left.name < right.name ? -1 : left.name > right.name ? 1 : 0;
}

/** Sorted Lab package inventory (name, version, declared license). */
export function readLabPackages(root = ROOT) {
  return readdirSync(join(root, "packages"), { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name.startsWith("lab-"))
    .map((entry) => JSON.parse(readFileSync(join(root, "packages", entry.name, "package.json"), "utf8")))
    .map((manifest) => ({
      name: String(manifest.name),
      version: String(manifest.version),
      license: typeof manifest.license === "string" ? manifest.license : "UNLICENSED",
    }))
    .sort(compareNames);
}

/**
 * Assemble the deterministic release plan. Pure: no filesystem or clock.
 * `dry_run` and `publish` are fixed so a plan can never authorize a publish.
 */
export function createReleasePlan(input) {
  const { version, packageName, packageVersion, changelogPath, packages, sbom, runtime, notesPath, planPath } = input;
  if (typeof version !== "string" || !/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(version)) {
    throw new Error(`invalid release version: ${String(version)}`);
  }
  if (packages.length === 0) throw new Error("no Lab packages found");
  if (sbom.components === 0) throw new Error("SBOM has no Lab components");
  if (runtime.violations > 0) throw new Error(`runtime license violations: ${runtime.errors.join("; ")}`);
  const checks = [
    { name: "sbom-cyclonedx", ok: sbom.bomFormat === "CycloneDX" },
    { name: "copyleft-runtime-free", ok: runtime.violations === 0 },
    { name: "release-notes", ok: notesPath !== null },
  ];
  return {
    schema: RELEASE_PLAN_SCHEMA,
    dry_run: true,
    publish: false,
    version,
    source: { package: packageName, package_version: packageVersion, changelog: changelogPath },
    packages,
    sbom: {
      bom_format: sbom.bomFormat,
      spec_version: sbom.specVersion,
      components: sbom.components + 1,
      runtime_dependencies: runtime.runtime_dependencies,
      copyleft_runtime: 0,
      path: input.sbomPath,
    },
    notes: { version, date: input.notesDate, path: notesPath },
    checks,
    plan_path: planPath,
  };
}

function parseArgs(argv) {
  const args = { dryRun: false, version: null, out: join(ROOT, "sbom", "release"), changelog: join(ROOT, "CHANGELOG.md") };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--dry-run") args.dryRun = true;
    else if (arg === "--version" && argv[index + 1] !== undefined) args.version = argv[(index += 1)];
    else if (arg === "--out" && argv[index + 1] !== undefined) args.out = resolve(argv[(index += 1)]);
    else if (arg === "--changelog" && argv[index + 1] !== undefined) args.changelog = resolve(argv[(index += 1)]);
    else if (arg === "--publish" || arg === "--tag" || arg === "--push") {
      console.error(`release: ${arg} is refused; this tool is dry-run only and publishing is human-gated`);
      process.exit(2);
    } else if (arg === "--help" || arg === "-h") {
      console.log("Usage: node scripts/lab-release.mjs --dry-run [--version <v>] [--out <dir>] [--changelog <file>]");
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
  if (!args.dryRun) {
    console.error("release: only --dry-run is supported; publishing is human-gated");
    process.exit(2);
  }
  const rootManifest = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
  const version = args.version ?? rootManifest.version;
  let changelog;
  try {
    changelog = readFileSync(args.changelog, "utf8");
  } catch (error) {
    console.error(`release: cannot read ${args.changelog}: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
  let notes;
  try {
    notes = extractReleaseNotes(changelog, version);
  } catch (error) {
    console.error(`release: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
  if (notes === null) {
    console.error(`release: version ${version} is not in ${args.changelog}`);
    process.exit(1);
  }

  const packages = readLabPackages();
  const labDirs = readdirSync(join(ROOT, "packages"), { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name.startsWith("lab-"))
    .map((entry) => entry.name)
    .sort();
  const manifests = [rootManifest, ...labDirs.map((dir) => JSON.parse(readFileSync(join(ROOT, "packages", dir, "package.json"), "utf8")))];
  const document = buildLabSbom();
  const runtime = checkRuntimeLicenses(document, manifests, installedLicense);
  const sbomPath = join(args.out, "lab-sbom.cdx.json");
  const errors = checkLabSbom(document, sbomPath, runtime);
  if (errors.length > 0) {
    for (const error of errors) console.error(`release: ${error}`);
    process.exit(1);
  }

  const notesPath = join(args.out, `lab-${version}-release-notes.md`);
  const planPath = join(args.out, `lab-${version}-plan.json`);
  const plan = createReleasePlan({
    version,
    packageName: rootManifest.name,
    packageVersion: rootManifest.version,
    changelogPath: args.changelog,
    packages,
    sbom: document,
    runtime,
    notesDate: notes.date,
    notesPath,
    planPath,
    sbomPath,
  });
  mkdirSync(args.out, { recursive: true });
  writeFileSync(sbomPath, `${JSON.stringify(document, null, 2)}\n`, "utf8");
  writeFileSync(notesPath, renderReleaseNotes(notes), "utf8");
  writeFileSync(planPath, `${JSON.stringify(plan, null, 2)}\n`, "utf8");
  console.log(JSON.stringify(plan));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
