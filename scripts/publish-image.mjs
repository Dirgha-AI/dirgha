#!/usr/bin/env node
/**
 * publish-image.mjs — tag, build and publish the Dirgha control-plane image
 * from the release version vector.
 *
 * The version vector is the set of files that carry the release version:
 * package.json, package-lock.json, the built-in modules in
 * modules.manifest.json, the desktop version files, the Helm chart
 * (Chart.yaml appVersion + values.yaml image tag), the release module's
 * image_tag default and the three cloud templates' image tag. Every one must
 * agree with package.json before an image is tagged; a mismatch fails closed
 * with the file and the version it carries.
 *
 * Tags come from that vector: `<version>`, `v<version>`, `<major>.<minor>`,
 * `sha-<12>` and, for non-prerelease versions, `latest`.
 *
 * Usage:
 *   node scripts/publish-image.mjs [--root <dir>] [--repository <repo>]
 *     --expect-tag <vX.Y.Z>   fail unless the vector version's tag matches
 *     --print-tags            print one tag per line
 *     --json                  print the vector, tags and sources as JSON
 *     --dry-run               print the tags and the publish commands (default)
 *     --push                  build, push, cosign-sign and optionally attest
 *     --sbom <file>           CycloneDX SBOM to attest with --push
 *
 * `--push` needs docker (buildx) and cosign on PATH. The GitHub Actions
 * workflow (.github/workflows/container-publish.yml) is the release path; it
 * signs keyless with OIDC and attests provenance and SBOM. This script never
 * signs with a long-lived key.
 *
 * Apache-2.0.
 */

import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(HERE, "..");
export const DEFAULT_REPOSITORY = "ghcr.io/dirgha/control-plane";

function readText(root, rel) {
  return fs.readFileSync(path.join(root, rel), "utf8");
}

function readJson(root, rel) {
  return JSON.parse(readText(root, rel));
}

function firstMatch(text, re, label, rel) {
  const m = text.match(re);
  if (!m) throw new Error(`version vector: cannot read ${label} from ${rel}`);
  return m[1];
}

/** The release version vector: every file that carries the release version. */
export function readVersionVector(root = REPO_ROOT) {
  const pkg = readJson(root, "package.json");
  const version = pkg.version;
  if (typeof version !== "string" || !/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(version)) {
    throw new Error(`package.json has no semver version (got ${JSON.stringify(version)})`);
  }

  const sources = [];
  const add = (file, value) => sources.push({ file, version: value ?? "(missing)" });

  add("package.json", version);
  const lock = readJson(root, "package-lock.json");
  add("package-lock.json", lock.version ?? lock.packages?.[""]?.version);

  const manifest = readJson(root, "modules.manifest.json");
  for (const id of ["dirgha", "avatars", "receipts", "jobs"]) {
    const mod = (manifest.modules ?? []).find((m) => m.id === id);
    add(`modules.manifest.json#${id}`, mod?.version);
  }

  add("desktop/package.json", readJson(root, "desktop/package.json").version);
  add("desktop/src-tauri/tauri.conf.json", readJson(root, "desktop/src-tauri/tauri.conf.json").version);
  add(
    "desktop/src-tauri/Cargo.toml",
    firstMatch(readText(root, "desktop/src-tauri/Cargo.toml"), /^\s*version\s*=\s*"([^"]+)"/m, "version", "desktop/src-tauri/Cargo.toml"),
  );

  const chart = readText(root, "deploy/helm/dirgha/Chart.yaml");
  add("deploy/helm/dirgha/Chart.yaml", firstMatch(chart, /^appVersion:\s*"([^"]+)"/m, "appVersion", "deploy/helm/dirgha/Chart.yaml"));

  const values = readText(root, "deploy/helm/dirgha/values.yaml");
  const imageBlock = values.slice(values.indexOf("image:"), values.indexOf("imagePullSecrets:"));
  add(
    "deploy/helm/dirgha/values.yaml",
    firstMatch(imageBlock, /^\s+tag:\s*"([^"]+)"/m, "image.tag", "deploy/helm/dirgha/values.yaml"),
  );

  const releaseVars = readText(root, "deploy/terraform/dirgha-release/variables.tf");
  const imageTagBlock = releaseVars.slice(releaseVars.indexOf('variable "image_tag"'));
  add(
    "deploy/terraform/dirgha-release/variables.tf",
    firstMatch(imageTagBlock, /default\s*=\s*"([^"]+)"/, "image_tag default", "deploy/terraform/dirgha-release/variables.tf"),
  );

  const imageTagRe = /ghcr\.io\/dirgha\/control-plane:([^@"\s]+)@sha256:/;
  add(
    "deploy/aws/ecs-task-definition.json",
    firstMatch(readText(root, "deploy/aws/ecs-task-definition.json"), imageTagRe, "image tag", "deploy/aws/ecs-task-definition.json"),
  );
  add(
    "deploy/gcp/cloud-run.yaml",
    firstMatch(readText(root, "deploy/gcp/cloud-run.yaml"), imageTagRe, "image tag", "deploy/gcp/cloud-run.yaml"),
  );
  add(
    "deploy/azure/container-app.yaml",
    firstMatch(readText(root, "deploy/azure/container-app.yaml"), imageTagRe, "image tag", "deploy/azure/container-app.yaml"),
  );

  const mismatches = sources.filter((s) => s.version !== version);
  if (mismatches.length > 0) {
    const detail = mismatches.map((s) => `  ${s.file}: ${s.version} (expected ${version})`).join("\n");
    throw new Error(`version vector mismatch at ${version}:\n${detail}`);
  }

  let commit = "";
  try {
    commit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    commit = "";
  }
  return { version, tag: `v${version}`, commit, sources };
}

/** Tags for the image, derived from the version vector. */
export function imageTags(vector) {
  const { version, commit } = vector;
  const prerelease = version.includes("-");
  const [major, minor] = version.split(".");
  const tags = [version, `v${version}`];
  if (!prerelease) tags.push(`${major}.${minor}`, "latest");
  if (commit) tags.push(`sha-${commit.slice(0, 12)}`);
  return [...new Set(tags)];
}

export function publishCommands({ repository, vector, sbom }) {
  const tags = imageTags(vector);
  const tagArgs = tags.map((t) => `--tag ${repository}:${t}`).join(" ");
  const commands = [
    `docker buildx build --push --file deploy/Dockerfile ${tagArgs} --provenance mode=max --sbom true .`,
    `docker buildx imagetools inspect ${repository}:${vector.version} --format '{{json .Manifest.Digest}}'`,
  ];
  const digest = `<digest from the build metadata>`;
  commands.push(`cosign sign --yes ${repository}@${digest}`);
  if (sbom) commands.push(`cosign attest --yes --predicate ${sbom} --type cyclonedx ${repository}@${digest}`);
  return { tags, commands };
}

function parseArgs(argv) {
  const opts = { root: REPO_ROOT, repository: DEFAULT_REPOSITORY, push: false, json: false, printTags: false, dryRun: false, expectTag: "", sbom: "", help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    const value = () => {
      const v = argv[i + 1];
      if (v === undefined || v.startsWith("--")) throw new Error(`${a} needs a value`);
      i += 1;
      return v;
    };
    if (a === "--root") opts.root = path.resolve(value());
    else if (a === "--repository") opts.repository = value();
    else if (a === "--expect-tag") opts.expectTag = value();
    else if (a === "--sbom") opts.sbom = value();
    else if (a === "--push") opts.push = true;
    else if (a === "--json") opts.json = true;
    else if (a === "--print-tags") opts.printTags = true;
    else if (a === "--dry-run") opts.dryRun = true;
    else if (a === "--help" || a === "-h") opts.help = true;
    else throw new Error(`unknown option: ${a}`);
  }
  return opts;
}

function help() {
  process.stdout.write(`Usage: node scripts/publish-image.mjs [options]

  --root <dir>          repository root (default: this checkout)
  --repository <repo>   image repository (default: ${DEFAULT_REPOSITORY})
  --expect-tag <tag>    fail unless the vector version's tag (vX.Y.Z) matches
  --print-tags          print one tag per line
  --json                print the vector, tags and sources as JSON
  --dry-run             print the tags and the publish commands (default)
  --push                build, push, cosign-sign and optionally attest
  --sbom <file>         CycloneDX SBOM to attest with --push
`);
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    help();
    return 0;
  }
  const vector = readVersionVector(opts.root);
  if (opts.expectTag && opts.expectTag !== vector.tag) {
    process.stderr.write(`publish-image: tag ${opts.expectTag} does not match the version vector (${vector.tag})\n`);
    return 1;
  }
  const tags = imageTags(vector);
  const { commands } = publishCommands({ repository: opts.repository, vector, sbom: opts.sbom });

  if (opts.json) {
    process.stdout.write(`${JSON.stringify({ repository: opts.repository, version: vector.version, tag: vector.tag, commit: vector.commit, tags, sources: vector.sources }, null, 2)}\n`);
    return 0;
  }
  if (opts.printTags) {
    process.stdout.write(`${tags.join("\n")}\n`);
    return 0;
  }
  if (!opts.push) {
    process.stdout.write(`Version vector: ${vector.version} (${vector.sources.length} sources agree)\n`);
    process.stdout.write(`Repository:     ${opts.repository}\n`);
    process.stdout.write(`Tags:           ${tags.join(", ")}\n`);
    process.stdout.write(`Dry run — commands the release workflow runs:\n${commands.map((c) => `  $ ${c}`).join("\n")}\n`);
    return 0;
  }

  if (opts.sbom && !fs.existsSync(opts.sbom)) {
    process.stderr.write(`publish-image: SBOM file not found: ${opts.sbom}\n`);
    return 1;
  }
  const meta = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "dirgha-image-")), "metadata.json");
  const buildArgs = ["buildx", "build", "--push", "--file", path.join(opts.root, "deploy/Dockerfile"), "--metadata-file", meta];
  for (const t of tags) buildArgs.push("--tag", `${opts.repository}:${t}`);
  buildArgs.push(opts.root);
  const build = spawnSync("docker", buildArgs, { stdio: "inherit" });
  if (build.status !== 0) return build.status ?? 1;
  const digest = JSON.parse(fs.readFileSync(meta, "utf8"))["containerimage.digest"];
  if (!/^sha256:[0-9a-f]{64}$/.test(digest ?? "")) {
    process.stderr.write("publish-image: build did not report a sha256 digest\n");
    return 1;
  }
  const ref = `${opts.repository}@${digest}`;
  const sign = spawnSync("cosign", ["sign", "--yes", ref], { stdio: "inherit" });
  if (sign.error || sign.status !== 0) {
    process.stderr.write(`publish-image: image pushed as ${ref} but cosign sign failed; do not pin it until signed\n`);
    return sign.status ?? 1;
  }
  if (opts.sbom) {
    const attest = spawnSync("cosign", ["attest", "--yes", "--predicate", opts.sbom, "--type", "cyclonedx", ref], { stdio: "inherit" });
    if (attest.error || attest.status !== 0) {
      process.stderr.write(`publish-image: cosign attest failed for ${ref}\n`);
      return attest.status ?? 1;
    }
  }
  process.stdout.write(`\nimage digest: ${digest}\nimage reference: ${opts.repository}:${vector.version}@${digest}\n`);
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = main();
  } catch (err) {
    process.stderr.write(`publish-image: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  }
}
