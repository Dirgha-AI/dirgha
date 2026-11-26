/**
 * Verifies signed sequential Gateway audit entries and tampered-payload detection
 * in disposable workspace and home directories.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  logActivity,
  verifyGatewayAuditLedger,
  getOrCreateAuditKeyPair,
} from "../dist/gateway/interceptor.js";

function main() {
  const temporaryRoot = fs.mkdtempSync(path.join(os.tmpdir(), "dirgha-gateway-ledger-"));
  const workspace = path.join(temporaryRoot, "workspace");
  const home = path.join(temporaryRoot, "home");
  const previousHome = process.env.HOME;
  const previousUserProfile = process.env.USERPROFILE;
  fs.mkdirSync(workspace);
  fs.mkdirSync(home);
  process.env.HOME = home;
  process.env.USERPROFILE = home;

  try {
    console.log("=== Testing S2 Gateway Tamper-Evident Ed25519 Ledger ===");

    const testAuditFile = path.join(workspace, "data", "test_gateway_audit.jsonl");
    const keyPair = getOrCreateAuditKeyPair(workspace);
    console.log(`[Key Check] Host Ed25519 Public Key: ${keyPair.pubKeyHex}`);
    if (keyPair.pubKeyHex.length !== 64) {
      throw new Error("Expected 64-char hex (32-byte) Ed25519 public key");
    }

    console.log("[Ledger Check] Generating 5 signed audit entries...");
    for (let i = 1; i <= 5; i++) {
      const entry = logActivity({
        tool: i % 2 === 0 ? "bash" : "read_file",
        action: i % 2 === 0 ? "exec" : "read",
        target: `/test/target_${i}`,
        verdict: i === 3 ? "REFUSE" : "ALLOW",
        reason: i === 3 ? "LOKAHI Invariant violation" : "Passed deterministic gate",
      }, workspace);
      console.log(`  Entry #${entry.index} | Hash: ${entry.hash.slice(0, 16)}... | Sig: ${entry.ed25519_sig_hex.slice(0, 16)}...`);
    }

    const auditPath = path.join(workspace, "data", "gateway_audit.jsonl");
    const checkReal = verifyGatewayAuditLedger(auditPath, keyPair.pubKeyHex);
    console.log(`[Chain Verification] Isolated audit file (${auditPath}):`);
    console.log(`  Valid: ${checkReal.valid}`);
    console.log(`  Entries Verified: ${checkReal.entriesVerified}`);
    if (!checkReal.valid) {
      throw new Error(`Audit verification failed: ${checkReal.error}`);
    }

    console.log("[Tamper Test] Testing anti-tamper detection...");
    const originalContent = fs.readFileSync(auditPath, "utf-8");
    const lines = originalContent.trim().split("\n");
    const lastEntry = JSON.parse(lines[lines.length - 1]);
    const tamperedEntry = { ...lastEntry, reason: "HACKED_FORGED_REASON" };
    const tamperedLines = [...lines.slice(0, -1), JSON.stringify(tamperedEntry)];
    fs.writeFileSync(testAuditFile, tamperedLines.join("\n") + "\n", "utf-8");

    const tamperCheck = verifyGatewayAuditLedger(testAuditFile, keyPair.pubKeyHex);
    console.log(`  Tamper detected: ${!tamperCheck.valid} (Reason: ${tamperCheck.error})`);
    if (tamperCheck.valid) {
      throw new Error("Tampered entry was NOT caught!");
    }

    console.log("=== S2 Cryptographic Ledger Verification: ALL PASS ===");
  } finally {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = previousUserProfile;
    fs.rmSync(temporaryRoot, { recursive: true, force: true });
  }
}

try {
  main();
} catch (error) {
  console.error("FAIL:", error);
  process.exitCode = 1;
}
