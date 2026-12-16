#!/usr/bin/env node
/**
 * Fail when the npm package would contain internal workspace material.
 * Uses npm's own dry-run file inventory, then reads those exact paths.
 */
import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const forbiddenText = [
  ["local workspace path", /D:\\Programs\\Capy/i],
  ["internal provider routing", /TokenRouter|Coarena/i],
  ["internal wave label", /\bW-?\d{2,}\b|\bWave\s+\d+\b/i],
  ["real session id", /\bses_[A-Za-z0-9]{20,}\b/],
  ["internal strategy", /internal strategy/i],
];
const forbiddenPaths = [
  ["nested agent instructions", /packages\/integrations\/AGENTS\.md$/i],
  ["internal release note", /docs\/release\/(desktop-evidence-viewer-m39|science-sync-26)\.md$/i],
];

const npmCli =
  process.env.npm_execpath ??
  (process.platform === "win32"
    ? resolve(dirname(process.execPath), "node_modules/npm/bin/npm-cli.js")
    : null);
const packArgs = npmCli ? [npmCli, "pack", "--dry-run", "--json"] : ["pack", "--dry-run", "--json"];
const result = JSON.parse(
  execFileSync(npmCli ? process.execPath : "npm", packArgs, {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  }),
)[0];
const violations = [];
for (const file of result.files ?? []) {
  for (const [label, pattern] of forbiddenPaths) {
    if (pattern.test(file.path)) violations.push(`${file.path}: ${label}`);
  }
  if (file.size > 2 * 1024 * 1024) continue;
  let text;
  try {
    text = await readFile(resolve(root, file.path), "utf8");
  } catch {
    continue;
  }
  if (text.includes("\0")) continue;
  for (const [label, pattern] of forbiddenText) {
    const match = pattern.exec(text);
    if (match) {
      const line = text.slice(0, match.index).split("\n").length;
      violations.push(`${file.path}:${line}: ${label}`);
    }
  }
}
if (violations.length > 0) {
  console.error("pack hygiene failed:");
  for (const violation of violations) console.error(`- ${violation}`);
  process.exit(1);
}
console.log(`pack hygiene passed — ${result.files?.length ?? 0} packaged files checked`);
