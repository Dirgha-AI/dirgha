import { describe, expect, it } from "vitest";
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  computeEntryHash,
  PINNED_KEY_FINGERPRINT,
  PINNED_PUBLIC_KEY_PEM,
  runOfflineDemo,
  sealReceipt,
  TOOL_OUTPUT_FILE,
  verifyReceipt,
  verifyReceiptWithPin,
} from "../offline-demo.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..", "..", "..");

function sha256Hex(input) {
  return createHash("sha256").update(input).digest("hex");
}

/** A fully attacker-controlled Ed25519 keypair, shaped like demoSigningKey(). */
function attackerKey() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519", {
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
  const der = createPublicKey(publicKey).export({ type: "spki", format: "der" });
  return {
    privateKey: createPrivateKey(privateKey),
    publicKeyPem: publicKey,
    fingerprint: sha256Hex(der),
  };
}

/** Recompute every entry hash so the chain is internally consistent again. */
function rehash(document) {
  let prev = "GENESIS";
  for (const entry of document.entries) {
    entry.prevHash = prev;
    entry.hash = computeEntryHash(entry);
    prev = entry.hash;
  }
  document.chainHead = prev;
  document.entryCount = document.entries.length;
  return document;
}

describe("offline receipt: real tool loop, pinned-key verification, tamper refusal", () => {
  it("executes the allowed tool, refuses the shell tool, and verifies from disk against the pinned key", () => {
    const outDir = mkdtempSync(join(tmpdir(), "dirgha-receipt-loop-"));
    try {
      const result = runOfflineDemo({ outDir });
      expect(result.status).toBe("PASS");
      expect(result.pinnedKey.matches).toBe(true);
      expect(result.pinnedKey.fingerprint).toBe(PINNED_KEY_FINGERPRINT);

      // The allowed fs_read really read the fixture file: its recorded
      // digest is the digest of the bytes on disk, recomputed here.
      const fixtureBytes = readFileSync(join(repoRoot, "demo", "fixture", "src", "payments", "charge.ts"));
      const readStep = result.toolLoop.find((s) => s.tool === "fs_read");
      expect(readStep?.executed).toBe(true);
      expect(readStep?.inputSha256).toBe(sha256Hex(fixtureBytes));
      expect(readStep?.bytes).toBe(fixtureBytes.length);

      // ...and its result really was written back (fs_write), byte for byte
      // the content the receipt entry binds.
      const output = readFileSync(join(outDir, TOOL_OUTPUT_FILE), "utf8");
      expect(output).toBe(
        `src/payments/charge.ts\nsha256:${sha256Hex(fixtureBytes)}\nbytes:${fixtureBytes.length}\n`,
      );
      const writeStep = result.toolLoop.find((s) => s.tool === "fs_write");
      expect(writeStep?.executed).toBe(true);
      expect(writeStep?.outputSha256).toBe(sha256Hex(output));

      // The refused shell call was recorded as not executed.
      const shellStep = result.toolLoop.find((s) => s.tool === "shell");
      expect(shellStep?.verdict).toBe("REFUSE");
      expect(shellStep?.executed).toBe(false);

      // The receipt on disk binds those executions, not just the verdicts.
      const receipt = JSON.parse(readFileSync(join(outDir, "receipt.json"), "utf8"));
      const readEntry = receipt.entries.find((e) => e.subject.startsWith("tool_result fs_read:"));
      expect(readEntry?.detail).toMatchObject({ executed: true, input_sha256: sha256Hex(fixtureBytes) });
      const writeEntry = receipt.entries.find((e) => e.subject.startsWith("tool_result fs_write:"));
      expect(writeEntry?.detail).toMatchObject({ executed: true, output_file: TOOL_OUTPUT_FILE });
      const shellEntry = receipt.entries.find((e) => e.subject.startsWith("tool_result shell:"));
      expect(shellEntry?.verdict).toBe("REFUSE");
      expect(shellEntry?.detail).toMatchObject({ executed: false });

      // Offline verification against the pinned public key.
      const verified = verifyReceiptWithPin(receipt, readFileSync(join(outDir, "receipt.pub.pem"), "utf8"));
      expect(verified.valid).toBe(true);
      expect(verified.chainValid).toBe(true);
      expect(verified.signatureValid).toBe(true);
      expect(verified.pinnedKeyValid).toBe(true);
      expect(verified.entryCount).toBe(7);
      expect(receipt.signer_key_fingerprint).toBe(PINNED_KEY_FINGERPRINT);
      expect(result.verification.valid).toBe(true);

      // A swapped-in key file is refused by the pin, before signature checks.
      const attacker = attackerKey();
      const swapped = verifyReceiptWithPin(receipt, attacker.publicKeyPem);
      expect(swapped.valid).toBe(false);
      expect(swapped.pinnedKeyValid).toBe(false);
      expect(swapped.reason).toBe("pinned_public_key_mismatch");

      // A receipt forged and re-signed with the attacker key verifies
      // against its own key (plain verifier) but not against the pin -
      // neither with the attacker key supplied nor with the pinned key.
      const forged = rehash(JSON.parse(JSON.stringify(receipt)));
      const refused = forged.entries.find((e) => e.verdict === "REFUSE");
      refused.verdict = "ALLOW";
      const forgedSigned = sealReceipt(rehash(forged), attacker);
      expect(verifyReceipt(forgedSigned, attacker.publicKeyPem).valid).toBe(true);
      expect(verifyReceiptWithPin(forgedSigned).valid).toBe(false);
      expect(verifyReceiptWithPin(forgedSigned).pinnedKeyValid).toBe(false);
      expect(verifyReceiptWithPin(forgedSigned, attacker.publicKeyPem).reason).toBe(
        "pinned_public_key_mismatch",
      );

      // Tampered variants of the genuine receipt fail under the pin: the
      // edited copy breaks the chain, the re-hashed copy breaks the
      // signature - the same reasons the CLI reports.
      const edited = JSON.parse(JSON.stringify(receipt));
      edited.entries.find((e) => e.verdict === "REFUSE").verdict = "ALLOW";
      const editedResult = verifyReceiptWithPin(edited, PINNED_PUBLIC_KEY_PEM);
      expect(editedResult.valid).toBe(false);
      expect(editedResult.chainValid).toBe(false);
      expect(editedResult.reason).toBe("chain_broken_at_entry_6");

      const rehashed = rehash(JSON.parse(JSON.stringify(receipt)));
      rehashed.entries.find((e) => e.verdict === "REFUSE").verdict = "ALLOW";
      const rehashedSigned = rehash(rehashed);
      const rehashedResult = verifyReceiptWithPin(rehashedSigned, PINNED_PUBLIC_KEY_PEM);
      expect(rehashedResult.valid).toBe(false);
      expect(rehashedResult.chainValid).toBe(true);
      expect(rehashedResult.signatureValid).toBe(false);
      expect(rehashedResult.reason).toBe("signature_invalid:ed25519_verification_failed");
    } finally {
      rmSync(outDir, { recursive: true, force: true });
    }
  });

  it("fails closed when the on-disk public key no longer matches the pin", () => {
    const outDir = mkdtempSync(join(tmpdir(), "dirgha-receipt-loop-swap-"));
    try {
      const result = runOfflineDemo({ outDir });
      expect(result.status).toBe("PASS");
      writeFileSync(join(outDir, "receipt.pub.pem"), attackerKey().publicKeyPem, "utf8");
      const receipt = JSON.parse(readFileSync(join(outDir, "receipt.json"), "utf8"));
      const onDiskKey = readFileSync(join(outDir, "receipt.pub.pem"), "utf8");
      expect(onDiskKey).not.toBe(PINNED_PUBLIC_KEY_PEM);
      const verified = verifyReceiptWithPin(receipt, onDiskKey);
      expect(verified.valid).toBe(false);
      expect(verified.reason).toBe("pinned_public_key_mismatch");
    } finally {
      rmSync(outDir, { recursive: true, force: true });
    }
  });
});
