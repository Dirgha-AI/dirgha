/**
 * Tests for scripts/sign-installer.mjs — stubbed certificate requirements,
 * fail-closed named reasons, command plans, signed receipts and the unsigned
 * fallback. No real signing tool is executed.
 *
 * See docs/release/SIGNED-INSTALLERS.md.
 */
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  SIGNING_PLAN_SCHEMA,
  SIGNING_RECEIPT_SCHEMA,
  certificateRequirements,
  main,
  planSummary,
  runSigning,
  verifySigningReceipt,
} from "../sign-installer.mjs";

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "dirgha-sign-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function artifactFile(dir, name = "dirgha-2.2.10-linux-x64") {
  const path = join(dir, name);
  writeFileSync(path, "binary-bytes");
  return path;
}

function macEnv() {
  return {
    APPLE_SIGNING_IDENTITY: "Developer ID Application: Dirgha (TESTTEAM)",
    APPLE_ID: "support@dirgha.ai",
    APPLE_PASSWORD: "super-secret-app-password",
    APPLE_TEAM_ID: "TESTTEAM",
  };
}

function windowsEnv(dir) {
  const pfx = join(dir, "cert.pfx");
  writeFileSync(pfx, "pfx-bytes");
  return { WINDOWS_CERTIFICATE: pfx, WINDOWS_CERTIFICATE_PASSWORD: "super-secret-pfx-password" };
}

function linuxEnv(dir) {
  const key = join(dir, "gpg.key");
  writeFileSync(key, "gpg-key-bytes");
  return { LINUX_GPG_PRIVATE_KEY: key, LINUX_GPG_KEY_ID: "DIRGHA-TEST-KEY" };
}

test("missing certificates fail closed with a named reason per platform", (t) => {
  const dir = tempDir(t);
  const artifact = artifactFile(dir);
  const cases = [
    ["macos", "macos_signing_certificate_missing", ["APPLE_SIGNING_IDENTITY"]],
    ["windows", "windows_signing_certificate_missing", ["WINDOWS_CERTIFICATE"]],
    ["linux", "linux_gpg_key_missing", ["LINUX_GPG_PRIVATE_KEY"]],
  ];
  for (const [platform, reason, missing] of cases) {
    const receiptOut = join(dir, `${platform}-receipt.json`);
    let ran = 0;
    const result = runSigning(
      { platform, artifact, mode: "signed", receiptOut },
      { env: {}, runner: () => { ran += 1; } },
    );
    assert.equal(result.ok, false, platform);
    assert.equal(result.code, 1, platform);
    assert.equal(result.signed, false, platform);
    assert.equal(result.reason, reason, platform);
    for (const name of missing) assert.ok(result.missing.includes(name), `${platform} missing ${name}`);
    assert.equal(ran, 0, `${platform} runs no signing command`);
    assert.equal(existsSync(receiptOut), false, `${platform} writes no receipt`);
  }
});

test("macOS notarization credentials are required separately from the certificate", () => {
  const env = { APPLE_SIGNING_IDENTITY: "Developer ID Application: Dirgha (TESTTEAM)" };
  const cert = certificateRequirements("macos", env);
  assert.equal(cert.ok, false);
  assert.equal(cert.reason, "macos_notarization_credentials_missing");
  assert.deepEqual(cert.missing, ["APPLE_ID", "APPLE_PASSWORD", "APPLE_TEAM_ID"]);
});

test("dry-run emits the command plan and a verifiable signed receipt when certificates are present", (t) => {
  const dir = tempDir(t);
  const artifact = artifactFile(dir);
  const receiptOut = join(dir, "macos-receipt.json");
  const planOut = join(dir, "macos-plan.json");
  const result = runSigning(
    { platform: "macos", artifact, mode: "dry-run", receiptOut, planOut },
    { env: macEnv(), runner: (() => {
      throw new Error("dry-run must not execute signing commands");
    }) },
  );
  assert.equal(result.ok, true);
  assert.equal(result.code, 0);
  assert.equal(result.signed, true);
  const plan = JSON.parse(readFileSync(planOut, "utf8"));
  assert.equal(plan.schema, SIGNING_PLAN_SCHEMA);
  assert.equal(plan.certificates_present, true);
  const text = plan.steps.join("\n");
  assert.match(text, /codesign --force --options runtime --timestamp/);
  assert.match(text, /notarytool submit/);
  assert.match(text, /stapler staple/);
  const receipt = JSON.parse(readFileSync(receiptOut, "utf8"));
  assert.equal(receipt.schema, SIGNING_RECEIPT_SCHEMA);
  assert.equal(receipt.signed, true);
  assert.equal(receipt.mode, "dry-run");
  assert.equal(receipt.artifact_sha256.length, 64);
  assert.equal(verifySigningReceipt(receipt), true);
  const serialised = JSON.stringify({ plan, receipt });
  assert.ok(!serialised.includes("super-secret-app-password"));
  assert.ok(!serialised.includes("support@dirgha.ai"));
});

test("windows and linux dry-run plans name signtool and gpg without leaking secrets", (t) => {
  const dir = tempDir(t);
  const artifact = artifactFile(dir);
  const win = runSigning(
    { platform: "windows", artifact, mode: "dry-run", receiptOut: join(dir, "win.json") },
    { env: windowsEnv(dir), runner: () => {} },
  );
  assert.equal(win.ok, true);
  assert.match(win.plan.steps.join("\n"), /signtool sign \/fd SHA256/);
  assert.match(win.plan.steps.join("\n"), /signtool verify \/pa/);
  assert.ok(!JSON.stringify(win).includes("super-secret-pfx-password"));
  const lin = runSigning(
    { platform: "linux", artifact, mode: "dry-run", receiptOut: join(dir, "lin.json") },
    { env: linuxEnv(dir), runner: () => {} },
  );
  assert.equal(lin.ok, true);
  assert.match(lin.plan.steps.join("\n"), /gpg --batch --yes --local-user DIRGHA-TEST-KEY --detach-sign --armor/);
  assert.match(lin.plan.steps.join("\n"), /gpg --verify/);
  assert.equal(verifySigningReceipt(lin.receipt), true);
  assert.equal(verifySigningReceipt(win.receipt), true);
});

test("signed mode runs the plan and writes a signed receipt only after every step succeeds", (t) => {
  const dir = tempDir(t);
  const artifact = artifactFile(dir);
  const receiptOut = join(dir, "linux-receipt.json");
  const calls = [];
  const result = runSigning(
    { platform: "linux", artifact, mode: "signed", receiptOut },
    { env: linuxEnv(dir), runner: (step) => calls.push(step.tool) },
  );
  assert.equal(result.ok, true);
  assert.equal(result.signed, true);
  assert.deepEqual(calls, ["gpg", "gpg"]);
  const receipt = JSON.parse(readFileSync(receiptOut, "utf8"));
  assert.equal(receipt.mode, "signed");
  assert.equal(receipt.signed, true);
  assert.equal(verifySigningReceipt(receipt), true);
});

test("a failed signing command returns signing_command_failed and leaves no signed receipt", (t) => {
  const dir = tempDir(t);
  const artifact = artifactFile(dir);
  const receiptOut = join(dir, "failed-receipt.json");
  const result = runSigning(
    { platform: "linux", artifact, mode: "signed", receiptOut },
    {
      env: linuxEnv(dir),
      runner: (step) => {
        if (step.tool === "gpg" && step.args.includes("--verify")) throw new Error("gpg verify exited 1");
      },
    },
  );
  assert.equal(result.ok, false);
  assert.equal(result.code, 1);
  assert.equal(result.signed, false);
  assert.equal(result.reason, "signing_command_failed");
  assert.equal(existsSync(receiptOut), false);
});

test("unsigned mode produces an explicitly unsigned manifest and never a signed label", (t) => {
  const dir = tempDir(t);
  const artifact = artifactFile(dir);
  const manifestOut = join(dir, "unsigned.json");
  const result = runSigning(
    { platform: "macos", artifact, mode: "unsigned", receiptOut: manifestOut },
    { env: {}, runner: (() => { throw new Error("unsigned mode must not sign"); }) },
  );
  assert.equal(result.ok, true);
  assert.equal(result.signed, false);
  const manifest = JSON.parse(readFileSync(manifestOut, "utf8"));
  assert.equal(manifest.signed, false);
  assert.equal(manifest.mode, "unsigned");
  assert.equal(manifest.labelled, "unsigned");
  assert.equal(verifySigningReceipt(manifest), false);
  const refused = runSigning({ platform: "macos", artifact, mode: "unsigned", labelSigned: true }, { env: {} });
  assert.equal(refused.ok, false);
  assert.equal(refused.reason, "unsigned_label_refused");
});

test("a tampered receipt fails verification", (t) => {
  const dir = tempDir(t);
  const artifact = artifactFile(dir);
  const result = runSigning(
    { platform: "linux", artifact, mode: "dry-run" },
    { env: linuxEnv(dir), runner: () => {} },
  );
  assert.equal(verifySigningReceipt(result.receipt), true);
  const tampered = { ...result.receipt, artifact_sha256: "f".repeat(64) };
  assert.equal(verifySigningReceipt(tampered), false);
});

test("planSummary lists the steps and CLI exit codes match the mode", (t) => {
  const dir = tempDir(t);
  const artifact = artifactFile(dir);
  const summary = planSummary("linux", artifact, linuxEnv(dir));
  assert.equal(summary.schema, SIGNING_PLAN_SCHEMA);
  assert.equal(summary.steps.length, 2);
  assert.equal(main(["--platform", "linux", "--artifact", artifact, "--mode", "signed"], { env: {}, json: true }), 1);
  assert.equal(main(["--platform", "nope", "--artifact", artifact], { env: {} }), 2);
  assert.equal(main(["--platform", "linux", "--artifact", artifact, "--mode", "unsigned"], { env: {} }), 0);
});
