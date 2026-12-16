#!/usr/bin/env node
// Dependency-free secret scanner for tracked Dirgha Lab files.
//
// Usage:
//   node scripts/lab-secrets-scan.mjs
//   node scripts/lab-secrets-scan.mjs --json
//   node scripts/lab-secrets-scan.mjs --self-test
//
// Scope: files tracked by git under packages/lab-*, docs/lab/, examples/lab-*
// and scripts/lab-*. Untracked files are not scanned (git ls-files is the
// source of truth), so run this after staging or committing a change.
//
// Rules: private key blocks, AWS access key IDs, bearer tokens, GitHub, Slack
// and Stripe shaped tokens, and generic assignments of long random-looking
// values to secret-named keys.
//
// Matched values are never printed, stored, or included in the JSON output:
// a finding is only a path, a line number and a rule id.
//
// --self-test runs embedded fixtures with obviously fake values, asserting
// true positives and true negatives. It exits 0 only when every case passes.
// --json prints { ok, scanned, findings: [{ path, line, rule }] }.
// Default mode scans the repository and exits 1 when anything is found.
import { execFileSync } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** Tracked path prefixes that make up the Lab surface. */
const SCOPES = ["packages/lab-", "docs/lab/", "examples/lab-", "scripts/lab-"];

/** Skip very large files: a secret belongs in a small config or source file. */
const MAX_FILE_BYTES = 2 * 1024 * 1024;

const RULES = [
  {
    id: "aws-access-key-id",
    pattern: /\b(?:AKIA|ASIA|ABIA|ACCA|AGPA|AIDA|AROA|AIPA|ANPA|ANVA|APKA)[0-9A-Z]{16}\b/,
  },
  {
    // Long opaque credential after the Bearer scheme; "[REDACTED]" is not a secret.
    id: "bearer-token",
    pattern: /\bBearer\s+(?!\[REDACTED\])[A-Za-z0-9._~+/=-]{20,}/,
  },
  {
    id: "github-token",
    pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{22,})\b/,
  },
  {
    id: "slack-token",
    pattern: /\b(?:xox[abprs]-[A-Za-z0-9-]{10,}|xapp-\d-[A-Za-z0-9-]{10,})\b/,
  },
  {
    // Secret and restricted Stripe keys only; pk_ publishable keys are public.
    id: "stripe-key",
    pattern: /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}\b/,
  },
  {
    id: "generic-secret-assignment",
    test: hasGenericSecretAssignment,
  },
];

const GENERIC_KEY =
  /(?:^|[^A-Za-z0-9])((?:api[_-]?key|apikey|secret(?:[_-]?key)?|token|access[_-]?token|refresh[_-]?token|auth[_-]?token|bearer[_-]?token|password|passwd|pwd|private[_-]?key|client[_-]?secret|credentials?|hmac[_-]?key|signing[_-]?key|encryption[_-]?key|master[_-]?key))["']?\s*[:=]\s*["']?([^\s"'`,;)}\]]+)/gi;

/**
 * A value is interesting only when it is long, mixed, and not an obvious
 * placeholder or expression. This is deliberately conservative: false
 * negatives are cheaper than a scanner everybody learns to ignore.
 */
function looksLikeSecretValue(value) {
  if (typeof value !== "string" || value.length < 20) return false;
  if (!/[A-Za-z]/.test(value) || !/[0-9]/.test(value)) return false;
  if (!/^[A-Za-z0-9+/=_.:@!~-]+$/.test(value)) return false;
  if (/^(?:example|sample|dummy|fake|placeholder|changeme|redacted|your|xxx)/i.test(value)) return false;
  if (/[<>$]/.test(value)) return false;
  if (value.includes("://")) return false;
  if (new Set(value).size < 8) return false;
  return true;
}

function hasGenericSecretAssignment(line) {
  GENERIC_KEY.lastIndex = 0;
  let match;
  while ((match = GENERIC_KEY.exec(line)) !== null) {
    if (looksLikeSecretValue(match[2])) return true;
  }
  return false;
}

const PRIVATE_KEY_BEGIN = /-----BEGIN (?:[A-Z0-9]+ )?PRIVATE KEY-----/;

/**
 * A PEM header alone is not a secret: source code and docs legitimately
 * mention `-----BEGIN PRIVATE KEY-----` in comparisons and prose. A real
 * block carries base64 key material, either escaped on the same line or on a
 * following line.
 */
function isPrivateKeyBlock(lines, index) {
  const line = lines[index];
  const match = PRIVATE_KEY_BEGIN.exec(line);
  if (match === null) return false;
  const tail = line.slice(match.index + match[0].length);
  if (/[A-Za-z0-9+/=]{32,}/.test(tail)) return true;
  return lines
    .slice(index + 1, index + 4)
    .some((next) => /^[A-Za-z0-9+/=]{20,}$/.test(next.trim()));
}

/** Scan one file's text and return findings without any matched value. */
export function scanText(path, text) {
  const findings = [];
  const lines = text.split(/\r?\n/);
  lines.forEach((line, index) => {
    if (isPrivateKeyBlock(lines, index)) findings.push({ path, line: index + 1, rule: "private-key-block" });
    let specificOnLine = false;
    for (const rule of RULES) {
      // A specific token rule already explains this line; the generic
      // assignment heuristic would only duplicate it.
      if (rule.pattern === undefined && specificOnLine) continue;
      const hit = rule.pattern !== undefined
        ? (rule.pattern.lastIndex = 0, rule.pattern.test(line))
        : rule.test(line);
      if (hit) {
        if (rule.pattern !== undefined) specificOnLine = true;
        findings.push({ path, line: index + 1, rule: rule.id });
      }
    }
  });
  return findings;
}

function inScope(path) {
  return SCOPES.some((scope) => path.startsWith(scope));
}

function trackedLabFiles() {
  let output;
  try {
    output = execFileSync("git", ["ls-files", "-z"], { cwd: ROOT, maxBuffer: 128 * 1024 * 1024 });
  } catch {
    console.error("lab-secrets-scan: git ls-files failed; run from a git checkout");
    process.exit(2);
  }
  return output
    .toString("utf8")
    .split("\0")
    .filter((path) => path.length > 0 && inScope(path))
    .sort();
}

/** Read and scan one tracked file; null means skipped (missing, binary, too large). */
function scanTrackedFile(path) {
  const absolute = resolve(ROOT, path);
  let stats;
  try {
    stats = statSync(absolute);
  } catch {
    return null;
  }
  if (!stats.isFile() || stats.size > MAX_FILE_BYTES) return null;
  let text;
  try {
    text = readFileSync(absolute, "utf8");
  } catch {
    return null;
  }
  if (text.includes("\0")) return null;
  return scanText(path, text);
}

/**
 * Fixture values are assembled from fragments so this file never contains a
 * complete token-shaped literal. Every value is obviously fake.
 */
function fakeValues() {
  return {
    aws: ["AKIA", "IOSFODNN7EXAMPLE"].join(""),
    github: ["ghp", "_", "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8"].join(""),
    slack: ["xoxb", "-", "123456789012-123456789012-", "AbCdEfGhIjKlMnOpQrStUvWx"].join(""),
    stripe: ["sk", "_test_", "4eC39HqLyjWDarjtT1zdp7dc"].join(""),
    bearer: ["A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6"].join(""),
    generic: ["Zx9", "Qw8", "Er7", "Ty6", "Ui5", "Op4", "As3", "Df2", "Gh1"].join(""),
    privateKey: ["-----BEGIN ", "PRIVATE KEY-----"].join(""),
    publicKey: ["-----BEGIN ", "PUBLIC KEY-----"].join(""),
  };
}

function selfTestCases() {
  const fake = fakeValues();
  return [
    {
      name: "private key block",
      text: `${fake.privateKey}\nMIIBVwIBADANBgkqhkiG9w0BAQEFAASCAUEwggE9AgEAAiEA\n`,
      expect: ["private-key-block"],
    },
    { name: "aws access key id", text: `aws_access_key_id = ${fake.aws}\n`, expect: ["aws-access-key-id"] },
    { name: "bearer token", text: `Authorization: Bearer ${fake.bearer}\n`, expect: ["bearer-token"] },
    { name: "github token", text: `GITHUB_TOKEN=${fake.github}\n`, expect: ["github-token"] },
    { name: "slack token", text: `slack_token: ${fake.slack}\n`, expect: ["slack-token"] },
    { name: "stripe secret key", text: `stripe = "${fake.stripe}"\n`, expect: ["stripe-key"] },
    {
      name: "generic secret assignment",
      text: `"api_key": "${fake.generic}"\n`,
      expect: ["generic-secret-assignment"],
    },
    {
      name: "generic env assignment",
      text: `CLIENT_SECRET=${fake.generic}\n`,
      expect: ["generic-secret-assignment"],
    },
    { name: "public key is not a secret", text: `${fake.publicKey}\nMFwwDQYJKoZIhvcNAQEBBQADSwAwSAJBAK0=\n`, expect: [] },
    {
      name: "pem header comparison is not a key block",
      text: `if (!key.startsWith("${fake.privateKey}")) return null;\n`,
      expect: [],
    },
    { name: "redacted bearer is not a secret", text: `Authorization: Bearer [REDACTED]\n`, expect: [] },
    { name: "placeholder api key", text: `api_key: "your-api-key-here"\n`, expect: [] },
    { name: "env indirection", text: `const key = process.env.DIRGHA_FLEET_HMAC_KEY;\n`, expect: [] },
    { name: "short hmac option", text: `sealFleetRelease(manifest, { hmacKey: key })\n`, expect: [] },
    { name: "protocol hash is not a secret", text: `protocol_sha256 = "${"a".repeat(64)}"\n`, expect: [] },
    { name: "numeric limit", text: `const MAX_TOKENS = 4096;\n`, expect: [] },
    { name: "plain password prose", text: `password = "correct horse battery staple"\n`, expect: [] },
  ];
}

function runSelfTest() {
  let passed = 0;
  const failures = [];
  for (const testCase of selfTestCases()) {
    const found = [...new Set(scanText(`fixtures/${testCase.name}`, testCase.text).map((finding) => finding.rule))].sort();
    const expected = [...new Set(testCase.expect)].sort();
    const ok = found.length === expected.length && found.every((rule, index) => rule === expected[index]);
    if (ok) {
      passed += 1;
    } else {
      failures.push({ name: testCase.name, expected: expected.join(",") || "none", found: found.join(",") || "none" });
    }
  }
  const cases = selfTestCases().length;
  console.log(`lab secrets scan self-test: ${passed}/${cases} passed`);
  for (const failure of failures) {
    console.log(`  FAIL ${failure.name} (expected: ${failure.expected}; found: ${failure.found})`);
  }
  return passed === cases;
}

function usage() {
  console.log("Usage: node scripts/lab-secrets-scan.mjs [--json | --self-test]");
  console.log("  --json       print { ok, scanned, findings } as JSON");
  console.log("  --self-test  run embedded fake-fixture assertions and exit 0 only if all pass");
}

function main() {
  const args = process.argv.slice(2);
  for (const arg of args) {
    if (arg !== "--json" && arg !== "--self-test" && arg !== "--help" && arg !== "-h") {
      console.error(`lab-secrets-scan: unknown argument: ${arg}`);
      usage();
      process.exit(2);
    }
  }
  if (args.includes("--help") || args.includes("-h")) {
    usage();
    process.exit(0);
  }

  if (args.includes("--self-test")) {
    process.exit(runSelfTest() ? 0 : 1);
  }

  const files = trackedLabFiles();
  const findings = [];
  let scanned = 0;
  for (const file of files) {
    const result = scanTrackedFile(file);
    if (result === null) continue;
    scanned += 1;
    findings.push(...result);
  }

  if (args.includes("--json")) {
    console.log(JSON.stringify({ ok: findings.length === 0, scanned, findings }));
  } else {
    for (const finding of findings) console.log(`${finding.path}:${finding.line} ${finding.rule}`);
    console.log(`Lab secrets scan: ${scanned} file(s) scanned, ${findings.length} finding(s)`);
  }
  process.exit(findings.length === 0 ? 0 : 1);
}

const entry = process.argv[1];
if (entry !== undefined && import.meta.url === pathToFileURL(resolve(entry)).href) main();
