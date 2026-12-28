#!/usr/bin/env node
/**
 * secret-scan.mjs — scan added lines of a diff for secret patterns.
 *
 * Usage:
 *   node scripts/secret-scan.mjs [--base origin/main] [--diff-file pr.diff]
 *
 * Default: `git diff --unified=0 <base>...HEAD` (base defaults to origin/main).
 * Exits 1 when a pattern matches an added line; the matched value is never
 * printed (only the pattern name and the file:line). No dependencies.
 */

import { execFileSync } from "node:child_process";
import fs from "node:fs";

export const SECRET_PATTERNS = [
  { name: "openai-style key", pattern: /\bsk-[A-Za-z0-9_-]{20,}\b/ },
  { name: "github classic token", pattern: /\bghp_[A-Za-z0-9]{20,}\b/ },
  { name: "github fine-grained token", pattern: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/ },
  { name: "github oauth token", pattern: /\bgho_[A-Za-z0-9]{20,}\b/ },
  { name: "aws access key", pattern: /\bAKIA[0-9A-Z]{16}\b/ },
  { name: "private key block", pattern: /-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----/ },
  { name: "bearer token", pattern: /\bBearer\s+[A-Za-z0-9._-]{20,}\b/ },
  { name: "token query parameter", pattern: /[?&]token=[A-Za-z0-9._-]{16,}/ },
  { name: "slack token", pattern: /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/ },
  { name: "stripe live key", pattern: /\bsk_live_[A-Za-z0-9]{16,}\b/ },
  { name: "npm token", pattern: /\bnpm_[A-Za-z0-9]{30,}\b/ },
  { name: "pypi token", pattern: /\bpypi-[A-Za-z0-9_-]{30,}\b/ },
  { name: "google api key", pattern: /\bAIza[0-9A-Za-z_-]{30,}\b/ },
];

export function scanDiff(diffText) {
  const hits = [];
  let currentFile = "";
  let lineNumber = 0;
  for (const raw of diffText.split(/\r?\n/)) {
    const header = /^\+\+\+ b\/(.+)$/.exec(raw);
    if (header) {
      currentFile = header[1];
      continue;
    }
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(raw);
    if (hunk) {
      lineNumber = Number(hunk[1]);
      continue;
    }
    if (!raw.startsWith("+") || raw.startsWith("+++")) continue;
    const line = raw.slice(1);
    for (const { name, pattern } of SECRET_PATTERNS) {
      if (pattern.test(line)) {
        hits.push({ pattern: name, file: currentFile || "(unknown)", line: lineNumber });
      }
    }
    lineNumber += 1;
  }
  return hits;
}

function parseArgs(argv) {
  const out = { base: "origin/main" };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--base") out.base = argv[++i];
    else if (arg === "--diff-file") out.diffFile = argv[++i];
    else if (arg === "--json") out.json = true;
    else if (arg === "--help" || arg === "-h") out.help = true;
  }
  return out;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    process.stdout.write("usage: secret-scan.mjs [--base origin/main] [--diff-file pr.diff] [--json]\n");
    return;
  }
  const diffText = args.diffFile
    ? fs.readFileSync(args.diffFile, "utf8")
    : execFileSync("git", ["diff", "--unified=0", `${args.base}...HEAD`], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  const hits = scanDiff(diffText);
  if (args.json) {
    process.stdout.write(`${JSON.stringify({ hits, ok: hits.length === 0 }, null, 2)}\n`);
  } else if (hits.length === 0) {
    process.stdout.write("secret-scan: no secret patterns in added lines\n");
  } else {
    process.stdout.write(`secret-scan: ${hits.length} possible secret(s) in added lines\n`);
    for (const hit of hits) process.stdout.write(`  ${hit.pattern} at ${hit.file}:${hit.line}\n`);
  }
  if (hits.length > 0) process.exitCode = 1;
}

const isMain = process.argv[1] && process.argv[1].endsWith("secret-scan.mjs");
if (isMain) {
  try {
    main();
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
