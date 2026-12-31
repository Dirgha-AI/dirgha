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

import { generateKeyPairSync } from "node:crypto";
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
  assert.equal(result.signed, false);
  assert.equal(result.receipt_signed, true);
  const plan = JSON.parse(readFileSync(planOut, "utf8"));
  assert.equal(plan.schema, SIGNING_PLAN_SCHEMA);
  assert.equal(plan.certificates_present, true);
  const text = plan.steps.join("\n");
  assert.match(text, /codesign --force --options runtime --timestamp/);
  assert.match(text, /ditto -c -k --keepParent/);
  assert.match(text, /notarytool submit/);
  assert.doesNotMatch(text, /stapler staple/);
  const receipt = JSON.parse(readFileSync(receiptOut, "utf8"));
  assert.equal(receipt.schema, SIGNING_RECEIPT_SCHEMA);
  assert.equal(receipt.signed, false);
  assert.equal(receipt.artifact_signed, false);
  assert.equal(receipt.receipt_signed, true);
  assert.equal(receipt.receipt_key, "ephemeral");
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
  assert.match(lin.plan.steps.join("\n"), /gpg --batch --yes --local-user <LINUX_GPG_KEY_ID> --detach-sign --armor/);
  assert.match(lin.plan.steps.join("\n"), /gpg --verify/);
  assert.ok(!JSON.stringify(lin).includes("DIRGHA-TEST-KEY"));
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
    { env: linuxEnv(dir), runner: (step) => calls.push(step) },
  );
  assert.equal(result.ok, true);
  assert.equal(result.signed, true);
  assert.deepEqual(calls.map((step) => step.tool), ["gpg", "gpg"]);
  assert.ok(calls.every((step) => !step.args.some((arg) => String(arg).includes("<"))), "executable plan substitutes real credentials");
  assert.ok(calls[0].args.includes("DIRGHA-TEST-KEY"));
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


test("missing artifact fails closed in every mode", (t) => {
  const dir = tempDir(t);
  for (const mode of ["signed", "dry-run", "unsigned"]) {
    const result = runSigning({ platform: "linux", artifact: join(dir, "nope"), mode }, { env: linuxEnv(dir), runner: () => {} });
    assert.equal(result.ok, false, mode);
    assert.equal(result.code, 1, mode);
    assert.equal(result.reason, "artifact_missing", mode);
  }
});

test("signed mode passes real secrets to the runner while plan and receipt stay redacted", (t) => {
  const dir = tempDir(t);
  const artifact = artifactFile(dir);
  const receiptOut = join(dir, "win-receipt.json");
  const planOut = join(dir, "win-plan.json");
  const calls = [];
  const env = windowsEnv(dir);
  const result = runSigning(
    { platform: "windows", artifact, mode: "signed", receiptOut, planOut },
    { env, runner: (step) => calls.push(step) },
  );
  assert.equal(result.ok, true);
  assert.equal(calls.length, 2);
  assert.ok(calls[0].args.includes("super-secret-pfx-password"));
  assert.ok(calls[0].args.includes(env.WINDOWS_CERTIFICATE));
  const plan = readFileSync(planOut, "utf8");
  const receipt = readFileSync(receiptOut, "utf8");
  for (const text of [plan, receipt]) {
    assert.ok(!text.includes("super-secret-pfx-password"));
    assert.ok(!text.includes(env.WINDOWS_CERTIFICATE));
    assert.match(text, /<WINDOWS_CERTIFICATE_PASSWORD>/);
  }
  assert.equal(verifySigningReceipt(JSON.parse(receipt)), true);
});

test("a provided receipt key marks the receipt as provided and still verifies", (t) => {
  const dir = tempDir(t);
  const artifact = artifactFile(dir);
  const keyPath = join(dir, "receipt.pem");
  const { privateKey } = generateKeyPairSync("ed25519");
  writeFileSync(keyPath, privateKey.export({ type: "pkcs8", format: "pem" }));
  const result = runSigning(
    { platform: "linux", artifact, mode: "dry-run", receiptKey: keyPath },
    { env: linuxEnv(dir), runner: () => {} },
  );
  assert.equal(result.receipt.receipt_key, "provided");
  assert.equal(verifySigningReceipt(result.receipt), true);
});


test("macOS signed execution substitutes identity and notary secrets from the environment", (t) => {
  const dir = tempDir(t);
  const artifact = artifactFile(dir, "dirgha-2.2.10-darwin-x64");
  const calls = [];
  const result = runSigning(
    { platform: "macos", artifact, mode: "signed" },
    { env: macEnv(), runner: (step) => calls.push(step) },
  );
  assert.equal(result.ok, true);
  const flat = calls.flatMap((step) => step.args);
  assert.ok(calls.some((step) => step.tool === "ditto"));
  assert.ok(calls.some((step) => step.tool === "xcrun notarytool"));
  assert.ok(flat.includes("Developer ID Application: Dirgha (TESTTEAM)"));
  assert.ok(flat.includes("super-secret-app-password"));
  assert.ok(flat.every((arg) => !String(arg).includes("<")));
});
