#!/usr/bin/env node
/**
 * sign-installer.mjs — platform signing pipeline for release installers with
 * certificate steps stubbed behind an explicit flag.
 *
 * Three platforms:
 *   macOS   codesign (Developer ID, hardened runtime) + notarytool + stapler
 *   Windows signtool (OV/EV Authenticode) + signtool verify
 *   Linux   gpg detached signature (.asc) + gpg verify
 *
 * Modes:
 *   signed    (default) require the platform certificate material; fail closed
 *             with a named reason when any credential is missing. The signing
 *             commands run in order and a receipt is written only when every
 *             step succeeds.
 *   dry-run   print the exact command plan and write a signed receipt when the
 *             certificate material is present; nothing is executed.
 *   unsigned  run no signing commands and write an unsigned manifest with
 *             signed:false. An unsigned artefact is never labelled signed.
 *
 * Secrets are only ever referenced by placeholder in the plan and receipt
 * (for example <APPLE_PASSWORD>); their values never enter an emitted file.
 *
 * Usage:
 *   node scripts/sign-installer.mjs --platform macos|windows|linux
 *        --artifact <path> [--mode signed|dry-run|unsigned]
 *        [--plan-out <path>] [--receipt-out <path>]
 *        [--receipt-key <pem-path>] [--json]
 *
 * Exit codes: 0 ok, 1 signing failed or certificate missing, 2 usage error.
 * Node standard library only. Apache-2.0.
 */

import { spawnSync } from "node:child_process";
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign as cryptoSign, verify as cryptoVerify } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import process from "node:process";

export const SIGNING_RECEIPT_SCHEMA = "dirgha.signing-receipt/v1";
export const SIGNING_PLAN_SCHEMA = "dirgha.signing-plan/v1";
export const DEFAULT_TIMESTAMP_URL = "https://timestamp.digicert.com";

const PLATFORM_ALIASES = {
  macos: "macos",
  darwin: "macos",
  mac: "macos",
  windows: "windows",
  win32: "windows",
  win: "windows",
  linux: "linux",
};

export class SigningError extends Error {
  constructor(reason, message, missing = []) {
    super(message);
    this.name = "SigningError";
    this.reason = reason;
    this.missing = missing;
  }
}

function isNonEmpty(value) {
  return typeof value === "string" && value.trim().length > 0;
}

function existingFile(value) {
  return isNonEmpty(value) && existsSync(value.trim());
}

/** Named requirements per platform; secrets are read only from env. */
export function certificateRequirements(platform, env = process.env) {
  if (platform === "macos") {
    const missing = [];
    if (!isNonEmpty(env.APPLE_SIGNING_IDENTITY)) missing.push("APPLE_SIGNING_IDENTITY");
    for (const name of ["APPLE_ID", "APPLE_PASSWORD", "APPLE_TEAM_ID"]) {
      if (!isNonEmpty(env[name])) missing.push(name);
    }
    if (!isNonEmpty(env.APPLE_SIGNING_IDENTITY)) {
      return { ok: false, reason: "macos_signing_certificate_missing", missing };
    }
    const notaryMissing = missing.filter((name) => name !== "APPLE_SIGNING_IDENTITY");
    if (notaryMissing.length > 0) {
      return { ok: false, reason: "macos_notarization_credentials_missing", missing: notaryMissing };
    }
    return { ok: true, reason: null, missing: [] };
  }
  if (platform === "windows") {
    const missing = [];
    if (!existingFile(env.WINDOWS_CERTIFICATE)) missing.push("WINDOWS_CERTIFICATE");
    if (!isNonEmpty(env.WINDOWS_CERTIFICATE_PASSWORD)) missing.push("WINDOWS_CERTIFICATE_PASSWORD");
    if (missing.length > 0) return { ok: false, reason: "windows_signing_certificate_missing", missing };
    return { ok: true, reason: null, missing: [] };
  }
  if (platform === "linux") {
    const missing = [];
    if (!existingFile(env.LINUX_GPG_PRIVATE_KEY)) missing.push("LINUX_GPG_PRIVATE_KEY");
    if (!isNonEmpty(env.LINUX_GPG_KEY_ID)) missing.push("LINUX_GPG_KEY_ID");
    if (missing.length > 0) return { ok: false, reason: "linux_gpg_key_missing", missing };
    return { ok: true, reason: null, missing: [] };
  }
  throw new SigningError("unsupported_platform", `unsupported platform: ${platform}`);
}

/** Build the command plan. Redacted plans use placeholders for secrets; executable plans use env values. */
export function buildCommandPlan(platform, { artifact, env = process.env, redact = true }) {
  const name = basename(artifact);
  const secret = (value, placeholder) => (!redact && isNonEmpty(value) ? value.trim() : placeholder);
  if (platform === "macos") {
    const identity = secret(env.APPLE_SIGNING_IDENTITY, "<APPLE_SIGNING_IDENTITY>");
    const archive = `${artifact}.zip`;
    const bundleLike = /\.(pkg|dmg|xip)$/i.test(name) || name.endsWith(".app");
    const steps = [
      { tool: "codesign", args: ["--force", "--options", "runtime", "--timestamp", "--sign", identity, artifact] },
      { tool: "codesign", args: ["--verify", "--deep", "--strict", "--verbose=2", artifact] },
    ];
    if (bundleLike) {
      steps.push({ tool: "xcrun notarytool", args: ["submit", artifact, "--apple-id", secret(env.APPLE_ID, "<APPLE_ID>"), "--team-id", secret(env.APPLE_TEAM_ID, "<APPLE_TEAM_ID>"), "--password", secret(env.APPLE_PASSWORD, "<APPLE_PASSWORD>"), "--wait"] });
      steps.push({ tool: "xcrun stapler", args: ["staple", artifact] });
    } else {
      steps.push({ tool: "ditto", args: ["-c", "-k", "--keepParent", artifact, archive] });
      steps.push({ tool: "xcrun notarytool", args: ["submit", archive, "--apple-id", secret(env.APPLE_ID, "<APPLE_ID>"), "--team-id", secret(env.APPLE_TEAM_ID, "<APPLE_TEAM_ID>"), "--password", secret(env.APPLE_PASSWORD, "<APPLE_PASSWORD>"), "--wait"] });
    }
    steps.push({ tool: "spctl", args: ["--assess", "--type", "execute", "--verbose=4", artifact] });
    return steps;
  }
  if (platform === "windows") {
    const cert = !redact && isNonEmpty(env.WINDOWS_CERTIFICATE) ? env.WINDOWS_CERTIFICATE.trim() : "<WINDOWS_CERTIFICATE>";
    const timestamp = isNonEmpty(env.WINDOWS_TIMESTAMP_URL) ? env.WINDOWS_TIMESTAMP_URL.trim() : DEFAULT_TIMESTAMP_URL;
    return [
      {
        tool: "signtool",
        args: ["sign", "/fd", "SHA256", "/tr", timestamp, "/td", "SHA256", "/f", cert, "/p", secret(env.WINDOWS_CERTIFICATE_PASSWORD, "<WINDOWS_CERTIFICATE_PASSWORD>"), artifact],
      },
      { tool: "signtool", args: ["verify", "/pa", "/v", artifact] },
    ];
  }
  if (platform === "linux") {
    const keyId = secret(env.LINUX_GPG_KEY_ID, "<LINUX_GPG_KEY_ID>");
    return [
      { tool: "gpg", args: ["--batch", "--yes", "--local-user", keyId, "--detach-sign", "--armor", "--output", `${artifact}.asc`, artifact] },
      { tool: "gpg", args: ["--verify", `${artifact}.asc`, artifact] },
    ];
  }
  throw new SigningError("unsupported_platform", `unsupported platform: ${platform}`);
}

export function planSummary(platform, artifact, env = process.env) {
  const plan = buildCommandPlan(platform, { artifact, env });
  return {
    schema: SIGNING_PLAN_SCHEMA,
    platform,
    artifact: basename(artifact),
    steps: plan.map((step) => `${step.tool} ${step.args.join(" ")}`),
  };
}

function sha256File(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function canonicalize(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalize).join(",")}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalize(value[key])}`).join(",")}}`;
}

function loadReceiptKey(path) {
  if (path) return createPrivateKey(readFileSync(path, "utf8"));
  const { privateKey } = generateKeyPairSync("ed25519");
  return privateKey;
}

/** Sign a receipt body with Ed25519; the public key travels in the receipt. */
export function signReceipt(body, privateKey) {
  const publicKey = createPublicKey(privateKey).export({ type: "spki", format: "der" }).toString("base64");
  const unsigned = { ...body, public_key: publicKey };
  const signature = cryptoSign(null, Buffer.from(canonicalize(unsigned)), privateKey).toString("base64");
  return { ...unsigned, signature };
}

export function verifySigningReceipt(receipt) {
  if (!receipt || receipt.schema !== SIGNING_RECEIPT_SCHEMA) return false;
  const { signature, public_key: publicKey, ...unsigned } = receipt;
  if (typeof signature !== "string" || typeof publicKey !== "string") return false;
  try {
    const key = createPublicKey({ key: Buffer.from(publicKey, "base64"), format: "der", type: "spki" });
    return cryptoVerify(
      null,
      Buffer.from(canonicalize({ ...unsigned, public_key: publicKey })),
      key,
      Buffer.from(signature, "base64"),
    );
  } catch {
    return false;
  }
}

function defaultRunner(step) {
  const [tool, ...prefix] = step.tool.split(" ");
  const result = spawnSync(tool, [...prefix, ...step.args], { stdio: "inherit" });
  if (result.error) throw new Error(`${step.tool}: ${result.error.message}`);
  if (result.status !== 0) throw new Error(`${step.tool} exited ${result.status}`);
}

function writeJson(path, value) {
  mkdirSync(dirname(resolve(path)), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

function parseArgs(argv) {
  const options = { mode: "signed", json: false };
  const need = (index, flag) => {
    const value = argv[index];
    if (value === undefined || value.startsWith("--")) throw new SigningError("usage_error", `${flag} requires a value`);
    return value;
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") return { help: true };
    if (arg === "--json") {
      options.json = true;
      continue;
    }
    if (arg === "--platform") {
      options.platform = need(++i, arg);
      continue;
    }
    if (arg === "--artifact") {
      options.artifact = need(++i, arg);
      continue;
    }
    if (arg === "--mode") {
      options.mode = need(++i, arg);
      continue;
    }
    if (arg === "--plan-out") {
      options.planOut = need(++i, arg);
      continue;
    }
    if (arg === "--receipt-out") {
      options.receiptOut = need(++i, arg);
      continue;
    }
    if (arg === "--receipt-key") {
      options.receiptKey = need(++i, arg);
      continue;
    }
    throw new SigningError("usage_error", `unknown option: ${arg}`);
  }
  return options;
}

const HELP = `Usage: node scripts/sign-installer.mjs --platform <macos|windows|linux> --artifact <path> [options]

Options:
  --mode signed|dry-run|unsigned   Signing mode (default signed, fails closed)
  --plan-out <path>                Write the command plan JSON
  --receipt-out <path>             Write the signed receipt / unsigned manifest
  --receipt-key <pem-path>         Ed25519 private key for the receipt
  --json                           Print the result to stdout
  --help, -h                       Show this help

Exit codes: 0 ok, 1 certificate missing or signing failed, 2 usage error.`;

/**
 * Run the pipeline. `runner` is injectable for tests; each step object is
 * `{tool, args}`. Returns `{ok, mode, reason, ...}` and never throws for
 * expected fail-closed or signing failures.
 */
export function runSigning(options, { env = process.env, runner, now = () => new Date() } = {}) {
  const platform = PLATFORM_ALIASES[String(options.platform ?? "").toLowerCase()];
  if (!platform) return { ok: false, code: 2, reason: "unsupported_platform", message: `unsupported platform: ${options.platform}` };
  if (!options.artifact) return { ok: false, code: 2, reason: "usage_error", message: "--artifact is required" };
  if (!["signed", "dry-run", "unsigned"].includes(options.mode)) {
    return { ok: false, code: 2, reason: "usage_error", message: `unknown mode: ${options.mode}` };
  }
  if (options.receiptOut) {
    try {
      rmSync(resolve(options.receiptOut), { force: true });
    } catch {
      // a stale path that cannot be removed is reported by the write below
    }
  }
  const artifact = resolve(options.artifact);
  if (!existsSync(artifact)) {
    return { ok: false, code: 1, reason: "artifact_missing", message: `artifact not found: ${options.artifact}` };
  }
  const infoFor = () => ({ artifact: basename(artifact), artifact_sha256: sha256File(artifact), size_bytes: statSync(artifact).size });

  if (options.mode === "unsigned") {
    if (options.labelSigned) {
      return { ok: false, code: 2, reason: "unsigned_label_refused", message: "an unsigned artefact can never be labelled signed" };
    }
    const manifest = {
      schema: "dirgha.signing-manifest/v1",
      platform,
      mode: "unsigned",
      signed: false,
      artifact_signed: false,
      labelled: "unsigned",
      ...infoFor(),
      issued_at: now().toISOString(),
      plan: [],
    };
    if (options.planOut) writeJson(options.planOut, { schema: SIGNING_PLAN_SCHEMA, platform, steps: [], mode: "unsigned" });
    if (options.receiptOut) writeJson(options.receiptOut, manifest);
    return { ok: true, code: 0, mode: "unsigned", signed: false, manifest };
  }

  const cert = certificateRequirements(platform, env);
  const redactedPlan = buildCommandPlan(platform, { artifact, env, redact: true });
  const planDoc = {
    schema: SIGNING_PLAN_SCHEMA,
    platform,
    artifact: basename(artifact),
    mode: options.mode,
    certificates_present: cert.ok,
    ...(cert.ok ? {} : { missing_reason: cert.reason, missing: cert.missing }),
    steps: redactedPlan.map((step) => `${step.tool} ${step.args.join(" ")}`),
  };
  if (options.planOut) writeJson(options.planOut, planDoc);
  if (!cert.ok) {
    return {
      ok: false,
      code: 1,
      mode: options.mode,
      signed: false,
      reason: cert.reason,
      missing: cert.missing,
      message: `refusing to label an artefact signed: ${cert.missing.join(", ")} missing (${cert.reason})`,
      plan: planDoc,
    };
  }

  const receiptKeyPath = options.receiptKey ?? env.SIGNING_RECEIPT_KEY;
  const receiptKeyKind = receiptKeyPath ? "provided" : "ephemeral";
  if (options.mode === "dry-run") {
    const body = {
      schema: SIGNING_RECEIPT_SCHEMA,
      platform,
      mode: "dry-run",
      signed: false,
      artifact_signed: false,
      receipt_signed: true,
      receipt_key: receiptKeyKind,
      ...infoFor(),
      certificates_present: true,
      plan: planDoc.steps,
      issued_at: now().toISOString(),
    };
    let receipt;
    try {
      receipt = signReceipt(body, loadReceiptKey(receiptKeyPath));
    } catch (error) {
      return { ok: false, code: 1, mode: "dry-run", signed: false, reason: "receipt_signing_failed", message: error.message };
    }
    if (options.receiptOut) writeJson(options.receiptOut, receipt);
    return { ok: true, code: 0, mode: "dry-run", signed: false, receipt_signed: true, plan: planDoc, receipt };
  }

  const executablePlan = buildCommandPlan(platform, { artifact, env, redact: false });
  const execute = runner ?? defaultRunner;
  try {
    for (const step of executablePlan) execute(step);
  } catch (error) {
    return { ok: false, code: 1, mode: "signed", signed: false, reason: "signing_command_failed", message: error.message, plan: planDoc };
  }
  const body = {
    schema: SIGNING_RECEIPT_SCHEMA,
    platform,
    mode: "signed",
    signed: true,
    artifact_signed: true,
    receipt_signed: true,
    receipt_key: receiptKeyKind,
    ...infoFor(),
    certificates_present: true,
    plan: planDoc.steps,
    issued_at: now().toISOString(),
  };
  let receipt;
  try {
    receipt = signReceipt(body, loadReceiptKey(receiptKeyPath));
  } catch (error) {
    return { ok: false, code: 1, mode: "signed", signed: false, reason: "receipt_signing_failed", message: error.message };
  }
  if (options.receiptOut) writeJson(options.receiptOut, receipt);
  return { ok: true, code: 0, mode: "signed", signed: true, receipt_signed: true, plan: planDoc, receipt };
}

export function main(argv = process.argv.slice(2), deps = {}) {
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    process.stderr.write(`${error.message}\n${HELP}\n`);
    return 2;
  }
  if (options.help) {
    process.stdout.write(`${HELP}\n`);
    return 0;
  }
  const result = runSigning(options, deps);
  if (options.json || (!options.planOut && !options.receiptOut)) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  }
  if (!result.ok && result.message) process.stderr.write(`sign-installer: ${result.message}\n`);
  return result.code;
}

const invokedDirectly = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) process.exitCode = main();
