#!/usr/bin/env node
// Generate a CycloneDX + SPDX SBOM for this repository with Syft (T-159).
//
// Usage:
//   node scripts/sbom.mjs [--target <dir>] [--out <dir>]
//
// Defaults: target = repository root, out = <repo>/sbom/
// Outputs:  sbom.cyclonedx.json, sbom.spdx.json
//
// If Syft is not installed the script prints the exact command to run and
// exits 1 (state: needs-a-tool — see docs/SUPPLY-CHAIN.md). Syft is not
// vendored or installed by this script.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function parseArgs(argv) {
  const args = { target: ROOT, out: resolve(ROOT, "sbom") };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--target" && argv[i + 1]) {
      args.target = resolve(argv[(i += 1)]);
    } else if (arg === "--out" && argv[i + 1]) {
      args.out = resolve(argv[(i += 1)]);
    } else if (arg === "--help" || arg === "-h") {
      console.log("Usage: node scripts/sbom.mjs [--target <dir>] [--out <dir>]");
      process.exit(0);
    } else {
      console.error(`Unknown or incomplete argument: ${arg}`);
      console.error("Usage: node scripts/sbom.mjs [--target <dir>] [--out <dir>]");
      process.exit(2);
    }
  }
  return args;
}

const { target, out } = parseArgs(process.argv.slice(2));
const cyclonedxPath = resolve(out, "sbom.cyclonedx.json");
const spdxPath = resolve(out, "sbom.spdx.json");
const syftArgs = [
  "packages",
  target,
  "-o",
  `cyclonedx-json=${cyclonedxPath}`,
  "-o",
  `spdx-json=${spdxPath}`,
];
const documentedCommand = `syft ${syftArgs.join(" ")}`;

const probe = spawnSync("syft", ["--version"], { encoding: "utf8" });
if (probe.error?.code === "ENOENT" || probe.status !== 0) {
  console.error("SBOM: Syft not found on PATH (needs-a-tool).");
  console.error("Install Syft: https://github.com/anchore/syft/releases");
  console.error("Then run exactly:");
  console.error(`  ${documentedCommand}`);
  if (probe.stderr?.trim()) console.error(probe.stderr.trim());
  process.exit(1);
}

mkdirSync(out, { recursive: true });
const result = spawnSync("syft", syftArgs, { stdio: "inherit" });
if (result.error) {
  console.error(`SBOM: failed to run Syft: ${result.error.message}`);
  process.exit(1);
}
if (result.status !== 0) {
  process.exit(result.status ?? 1);
}
for (const file of [cyclonedxPath, spdxPath]) {
  if (!existsSync(file)) {
    console.error(`SBOM: Syft exited 0 but did not write ${file}`);
    process.exit(1);
  }
}
console.log(`SBOM written: ${cyclonedxPath}`);
console.log(`SBOM written: ${spdxPath}`);
