#!/usr/bin/env node
// ci-local.mjs — map a change's files to the checks it owes, run them, and post
// the gh-signoff `signoff` commit status when they pass.
//   [--base origin/main] [--no-signoff] | --map [--json] [--files a,b] | --status [--commit <sha>]
import { execFileSync, spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const CHECK_RULES = [
  { check: "lint", paths: ["src/", "bin/", "eslint.config.mjs"], run: "npm run lint" },
  { check: "typecheck", paths: ["src/", "bin/", "packages/", "scripts/", "tsconfig.json"], run: "npm run typecheck" },
  { check: "unit", paths: ["src/", "bin/", "test/", "fixtures/", "package.json", "package-lock.json"], run: "npm run build && npx vitest run --dir src --config vitest.offline.config.ts" },
  { check: "launcher", paths: ["bin/"], run: "node --test ./bin/dirgha.test.mjs" },
  { check: "lab", paths: ["packages/lab-*/**"], run: "npm run test:lab" },
  { check: "control-plane", paths: ["packages/control-plane/**"], run: "npm run test:control-plane" },
  { check: "rust", paths: ["crates/**", "Cargo.toml", "Cargo.lock"], run: "cargo test --workspace" },
  { check: "docs", paths: ["docs/**", "README.md", "CHANGELOG.md", "llms.txt", "modules.manifest.json"], run: "npm run docs:gates" },
  { check: "scripts", paths: ["scripts/**", ".github/workflows/**"], run: "node --test scripts/__tests__" },
];
export const DEFAULT_CHECKS = ["lint", "typecheck"];

export function matchesPath(file, pattern) {
  if (pattern.endsWith("/")) return file.startsWith(pattern);
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").split("**").map((part) => part.split("*").join("[^/]*")).join(".*");
  return new RegExp(`^${escaped}$`).test(file);
}

export function mapChecks(files) {
  const wanted = new Set();
  for (const raw of files) {
    const file = String(raw).replace(/\\/g, "/").replace(/^\.\//, "");
    for (const rule of CHECK_RULES) if (rule.paths.some((pattern) => matchesPath(file, pattern))) wanted.add(rule.check);
  }
  return wanted.size === 0 ? [...DEFAULT_CHECKS] : CHECK_RULES.filter((rule) => wanted.has(rule.check)).map((rule) => rule.check);
}

function git(args) {
  try {
    return execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  } catch (error) {
    throw new Error(`git ${args.join(" ")} failed: ${error.stderr?.toString().trim() || error.message}`);
  }
}

export function changedFiles(base) {
  const outputs = [git(["diff", "--name-only", `${base}...HEAD`]), git(["diff", "--name-only", "HEAD"]), git(["ls-files", "--others", "--exclude-standard"])];
  return [...new Set(outputs.flatMap((text) => text.split("\n")).map((line) => line.trim()).filter(Boolean))];
}

export function runChecks(checks, runner = (command) => spawnSync(command, { shell: true, stdio: "inherit" })) {
  for (const check of checks) {
    const rule = CHECK_RULES.find((entry) => entry.check === check);
    process.stdout.write(`\n==> ci-local: ${rule.check}: ${rule.run}\n`);
    if ((runner(rule.run).status ?? 1) !== 0) return check;
  }
  return null;
}

function parseArgs(argv) {
  const args = { base: "origin/main", map: false, json: false, status: false, signoff: true, files: null, commit: null };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--map") args.map = true;
    else if (arg === "--json") args.json = true;
    else if (arg === "--status") args.status = true;
    else if (arg === "--no-signoff") args.signoff = false;
    else if (arg === "--base") args.base = argv[++i];
    else if (arg === "--commit") args.commit = argv[++i];
    else if (arg === "--files") args.files = argv[++i].split(",").map((file) => file.trim()).filter(Boolean);
    else throw new Error(`unknown argument: ${arg}`);
  }
  return args;
}

export function main(argv) {
  const args = parseArgs(argv);
  if (args.status) {
    const status = spawnSync("gh", ["signoff", "status", ...(args.commit ? ["--commit", args.commit] : [])], { stdio: "inherit" });
    return status.error ? 1 : (status.status ?? 1);
  }
  const files = args.files ?? changedFiles(args.base);
  const checks = mapChecks(files);
  if (args.map) {
    process.stdout.write(args.json ? `${JSON.stringify({ base: args.base, files: files.length, checks }, null, 2)}\n` : `${checks.join("\n")}\n`);
    return 0;
  }
  const failed = runChecks(checks);
  if (failed) {
    process.stderr.write(`\nci-local: failed: ${failed} — no signoff posted\n`);
    return 1;
  }
  process.stdout.write(`\nci-local: ${checks.join(", ")} passed on ${files.length} changed file(s)\n`);
  if (!args.signoff) return 0;
  const signoff = spawnSync("gh", ["signoff"], { stdio: "inherit" });
  if (signoff.error || (signoff.status ?? 1) !== 0) {
    process.stderr.write("ci-local: checks passed but `gh signoff` did not post the status (push the commit first?)\n");
    return 1;
  }
  return 0;
}

try {
  if (fileURLToPath(import.meta.url) === resolve(process.argv[1] ?? ".")) process.exitCode = main(process.argv.slice(2));
} catch (error) {
  process.stderr.write(`ci-local: ${error.message}\n`);
  process.exitCode = 1;
}
