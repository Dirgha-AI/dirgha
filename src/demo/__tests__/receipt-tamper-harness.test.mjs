import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  computeEntryHash,
  demoSigningKey,
  PINNED_PUBLIC_KEY_PEM,
  runOfflineDemo,
  sealReceipt,
  verifyReceiptWithPin,
} from "../offline-demo.mjs";
import { verifyTraceDocument } from "../../safety/lokahi-trace.js";

/**
 * T-21: receipt-tamper harness.
 *
 * Takes the genuine signed receipt produced by the T-20 offline demo fixture
 * (`runOfflineDemo`, verified from disk against the pinned demo key) and
 * applies a matrix of tampering operations to independent clones. Every case
 * must be DETECTED (invalid) by both verifiers that accept this bundle:
 *
 *   - the demo verifier `verifyReceiptWithPin` (src/demo/offline-demo.mjs), and
 *   - the server TypeScript verifier `verifyTraceDocument`
 *     (src/safety/lokahi-trace.ts, via lokahi-crypto.ts).
 *
 * "Detected" alone is not enough: each case asserts the exact reason string,
 * because the verifiers check in a fixed order - schema, empty entries,
 * per-entry hash chain (prevHash + recomputed hash), entryCount/chainHead,
 * signature format, signer fingerprint, then Ed25519 over the canonical
 * signed body. The first failing stage is the expected reason; e.g. a
 * re-hashed chain must sail through the chain stage and die at Ed25519, and
 * a truncated tail with a repaired head/count must die there too.
 *
 * The collected rows are printed as a table (case -> detected -> reason)
 * BEFORE any assertion runs, so a case that slips through shows up in the
 * table as detected=no and fails the test as a finding, not silently.
 */

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..", "..", "..");

function sha256Hex(input) {
  return createHash("sha256").update(input).digest("hex");
}

function clone(document) {
  return JSON.parse(JSON.stringify(document));
}

/** Replace the first character with a different one (a one-byte edit for ASCII). */
function flipFirstChar(text) {
  const replacement = text[0] === "a" ? "b" : "a";
  return replacement + text.slice(1);
}

/** Replace the first hex character with a different hex character. */
function flipFirstHexChar(text) {
  return (text[0] === "0" ? "1" : "0") + text.slice(1);
}

/** Replace the char at `index` with a different base64 character. */
function flipBase64CharAt(text, index) {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  const current = text[index];
  const replacement = alphabet[(alphabet.indexOf(current) + 1) % alphabet.length];
  return text.slice(0, index) + replacement + text.slice(index + 1);
}

/** Fully attacker-controlled Ed25519 keypair, shaped for sealReceipt(). */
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

/** Recompute every entry hash/link plus head and count, as an attacker with the receipt could. */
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

const SIG_FAILED = "signature_invalid:ed25519_verification_failed";
const SIG_FORMAT = "signature_invalid:signature_format_invalid: expected 'ed25519:<base64>'";
const SIG_FINGERPRINT = "signature_invalid:signer_fingerprint_mismatch";

describe("T-21 receipt tamper harness (demo fixture x tamper matrix)", () => {
  it("detects every tamper case with the expected reason, in both verifiers", () => {
    const outDir = mkdtempSync(join(tmpdir(), "dirgha-tamper-harness-"));
    try {
      // The genuine, valid signed bundle from the T-20 demo fixture.
      const demo = runOfflineDemo({ outDir });
      expect(demo.status).toBe("PASS");
      const genuine = JSON.parse(readFileSync(join(outDir, "receipt.json"), "utf8"));
      expect(genuine.entries.length).toBeGreaterThanOrEqual(3);
      expect(genuine.entryCount).toBe(genuine.entries.length);

      // Baseline: the untouched bundle verifies under both verifiers.
      const baselinePin = verifyReceiptWithPin(clone(genuine), PINNED_PUBLIC_KEY_PEM);
      const baselineTs = verifyTraceDocument(clone(genuine), PINNED_PUBLIC_KEY_PEM);
      expect(baselinePin.valid).toBe(true);
      expect(baselineTs.valid).toBe(true);

      const attacker = attackerKey();

      // Foreign fixtures: each is a genuinely valid signature - for other
      // data. Transplanting either signature onto the genuine receipt must
      // still be detected. Built (and self-checked) before the matrix.
      const foreignSameKeyDoc = clone(genuine);
      foreignSameKeyDoc.traceId = "foreign-receipt-same-key";
      foreignSameKeyDoc.entries[0].subject = flipFirstChar(foreignSameKeyDoc.entries[0].subject);
      const foreignSameKey = sealReceipt(rehash(foreignSameKeyDoc), demoSigningKey());
      expect(verifyReceiptWithPin(foreignSameKey, PINNED_PUBLIC_KEY_PEM).valid).toBe(true);

      const foreignAttackerDoc = clone(genuine);
      foreignAttackerDoc.traceId = "foreign-receipt-attacker-key";
      foreignAttackerDoc.entries[0].subject = flipFirstChar(foreignAttackerDoc.entries[0].subject);
      const foreignAttacker = sealReceipt(rehash(foreignAttackerDoc), attacker);
      expect(foreignAttacker.signer_key_fingerprint).toBe(attacker.fingerprint);

      // Target entry for the "edit a payload entry" cases: seq 2, so the
      // expected broken-at seq is known independent of the fixture layout.
      const editedSeq = genuine.entries[1].seq;

      const cases = [
        {
          name: "edit_one_byte_of_payload_entry",
          expectedPinReason: `chain_broken_at_entry_${editedSeq}`,
          expectedTsReason: `chain_broken_at_entry_${editedSeq}`,
          expectedChainValid: false,
          expectedSignatureValid: false,
          mutate(doc) {
            doc.entries[1].subject = flipFirstChar(doc.entries[1].subject);
            return doc;
          },
        },
        {
          name: "rehash_tampered_entry",
          expectedPinReason: SIG_FAILED,
          expectedTsReason: SIG_FAILED,
          expectedChainValid: true,
          expectedSignatureValid: false,
          mutate(doc) {
            const target = doc.entries.find((e) => e.verdict === "REFUSE") ?? doc.entries[1];
            target.verdict = target.verdict === "ALLOW" ? "REFUSE" : "ALLOW";
            return rehash(doc);
          },
        },
        {
          name: "delete_middle_entry",
          expectedPinReason: `chain_broken_at_entry_${genuine.entries[3].seq}`,
          expectedTsReason: `chain_broken_at_entry_${genuine.entries[3].seq}`,
          expectedChainValid: false,
          expectedSignatureValid: false,
          mutate(doc) {
            doc.entries.splice(2, 1);
            return doc;
          },
        },
        {
          name: "duplicate_entry",
          expectedPinReason: `chain_broken_at_entry_${genuine.entries[1].seq}`,
          expectedTsReason: `chain_broken_at_entry_${genuine.entries[1].seq}`,
          expectedChainValid: false,
          expectedSignatureValid: false,
          mutate(doc) {
            doc.entries.splice(2, 0, clone(doc.entries[1]));
            return doc;
          },
        },
        {
          name: "reorder_entries",
          expectedPinReason: `chain_broken_at_entry_${genuine.entries[2].seq}`,
          expectedTsReason: `chain_broken_at_entry_${genuine.entries[2].seq}`,
          expectedChainValid: false,
          expectedSignatureValid: false,
          mutate(doc) {
            const [entry] = doc.entries.splice(1, 2, doc.entries[2]);
            doc.entries.splice(2, 0, entry);
            return doc;
          },
        },
        {
          name: "truncate_tail_drop_last_entry",
          expectedPinReason: "chain_head_mismatch",
          expectedTsReason: "chain_head_mismatch",
          expectedChainValid: false,
          expectedSignatureValid: false,
          mutate(doc) {
            doc.entries.pop();
            return doc;
          },
        },
        {
          name: "truncate_tail_repaired_head_and_count",
          expectedPinReason: SIG_FAILED,
          expectedTsReason: SIG_FAILED,
          expectedChainValid: true,
          expectedSignatureValid: false,
          mutate(doc) {
            doc.entries.pop();
            doc.entryCount = doc.entries.length;
            doc.chainHead = doc.entries[doc.entries.length - 1].hash;
            return doc;
          },
        },
        {
          name: "truncate_json_bytes",
          raw: true,
          expectedPinReason: "unparseable:SyntaxError",
          expectedTsReason: "unparseable:SyntaxError",
          mutate(doc) {
            const text = JSON.stringify(doc);
            return { rawText: text.slice(0, Math.floor(text.length / 2)) };
          },
        },
        {
          name: "alter_entry_count",
          expectedPinReason: "chain_head_mismatch",
          expectedTsReason: "chain_head_mismatch",
          expectedChainValid: false,
          expectedSignatureValid: false,
          mutate(doc) {
            doc.entryCount += 1;
            return doc;
          },
        },
        {
          name: "swap_public_key",
          keyPem: attacker.publicKeyPem,
          expectedPinReason: "pinned_public_key_mismatch",
          expectedTsReason: SIG_FINGERPRINT,
          expectedChainValid: true,
          expectedSignatureValid: false,
          mutate(doc) {
            return doc;
          },
        },
        {
          name: "alter_signature_one_byte",
          expectedPinReason: SIG_FAILED,
          expectedTsReason: SIG_FAILED,
          expectedChainValid: true,
          expectedSignatureValid: false,
          mutate(doc) {
            doc.signature = flipBase64CharAt(doc.signature, "ed25519:".length + 10);
            return doc;
          },
        },
        {
          name: "alter_chain_head",
          expectedPinReason: "chain_head_mismatch",
          expectedTsReason: "chain_head_mismatch",
          expectedChainValid: false,
          expectedSignatureValid: false,
          mutate(doc) {
            doc.chainHead = flipFirstHexChar(doc.chainHead);
            return doc;
          },
        },
        {
          name: "foreign_receipt_signature_same_key",
          expectedPinReason: SIG_FAILED,
          expectedTsReason: SIG_FAILED,
          expectedChainValid: true,
          expectedSignatureValid: false,
          mutate(doc) {
            doc.signature = foreignSameKey.signature;
            return doc;
          },
        },
        {
          name: "foreign_receipt_signature_attacker_key",
          expectedPinReason: SIG_FINGERPRINT,
          expectedTsReason: SIG_FINGERPRINT,
          expectedChainValid: true,
          expectedSignatureValid: false,
          mutate(doc) {
            doc.signature = foreignAttacker.signature;
            doc.signer_key_fingerprint = foreignAttacker.signer_key_fingerprint;
            return doc;
          },
        },
        {
          name: "alter_top_level_signed_field",
          expectedPinReason: SIG_FAILED,
          expectedTsReason: SIG_FAILED,
          expectedChainValid: true,
          expectedSignatureValid: false,
          mutate(doc) {
            doc.workspace = `${doc.workspace}-tampered`;
            return doc;
          },
        },
        {
          name: "alter_signer_fingerprint_field",
          expectedPinReason: SIG_FINGERPRINT,
          expectedTsReason: SIG_FINGERPRINT,
          expectedChainValid: true,
          expectedSignatureValid: false,
          mutate(doc) {
            doc.signer_key_fingerprint = attacker.fingerprint;
            return doc;
          },
        },
        {
          name: "strip_signature",
          expectedPinReason: SIG_FORMAT,
          expectedTsReason: SIG_FORMAT,
          expectedChainValid: true,
          expectedSignatureValid: false,
          mutate(doc) {
            delete doc.signature;
            return doc;
          },
        },
        {
          name: "delete_all_entries",
          expectedPinReason: "trace_has_no_entries",
          expectedTsReason: "trace_has_no_entries",
          expectedChainValid: false,
          expectedSignatureValid: false,
          mutate(doc) {
            doc.entries = [];
            return doc;
          },
        },
        {
          name: "edit_entry_hash_field_only",
          expectedPinReason: `chain_broken_at_entry_${genuine.entries[3].seq}`,
          expectedTsReason: `chain_broken_at_entry_${genuine.entries[3].seq}`,
          expectedChainValid: false,
          expectedSignatureValid: false,
          mutate(doc) {
            doc.entries[3].hash = flipFirstHexChar(doc.entries[3].hash);
            return doc;
          },
        },
        {
          name: "edit_entry_prevhash_field_only",
          expectedPinReason: `chain_broken_at_entry_${genuine.entries[3].seq}`,
          expectedTsReason: `chain_broken_at_entry_${genuine.entries[3].seq}`,
          expectedChainValid: false,
          expectedSignatureValid: false,
          mutate(doc) {
            doc.entries[3].prevHash = flipFirstHexChar(doc.entries[3].prevHash);
            return doc;
          },
        },
      ];

      // Run the whole matrix first, collecting rows, so the table is printed
      // even when a case is not detected (that is the finding to report).
      const rows = cases.map((testCase) => {
        const keyPem = testCase.keyPem ?? PINNED_PUBLIC_KEY_PEM;
        const mutated = testCase.mutate(clone(genuine));

        if (testCase.raw) {
          let pinReason;
          try {
            JSON.parse(mutated.rawText);
            pinReason = "(parsed without error)";
          } catch (error) {
            pinReason = `unparseable:${error?.constructor?.name ?? "Error"}`;
          }
          return {
            testCase,
            detected: pinReason.startsWith("unparseable:"),
            pinReason,
            tsReason: pinReason,
            pinResult: null,
            tsResult: null,
          };
        }

        const pinResult = verifyReceiptWithPin(mutated, keyPem);
        const tsResult = verifyTraceDocument(mutated, keyPem);
        return {
          testCase,
          detected: pinResult.valid === false && tsResult.valid === false,
          pinReason: pinResult.reason ?? "(valid: no reason)",
          tsReason: tsResult.reason ?? "(valid: no reason)",
          pinResult,
          tsResult,
        };
      });

      const nameWidth = Math.max(...rows.map((r) => r.testCase.name.length), "case".length);
      const tableLines = [
        "T-21 tamper harness: case -> detected -> reason",
        `${"case".padEnd(nameWidth)} | detected | reason`,
        `${"-".repeat(nameWidth)} | -------- | ------`,
        ...rows.map((row) => {
          const reason =
            row.pinReason === row.tsReason
              ? row.pinReason
              : `pin=${row.pinReason} | ts=${row.tsReason}`;
          return `${row.testCase.name.padEnd(nameWidth)} | ${row.detected ? "yes" : "no"} | ${reason}`;
        }),
        `detected ${rows.filter((r) => r.detected).length}/${rows.length}`,
      ];
      process.stdout.write(tableLines.join("\n") + "\n");

      // Every case must be detected, with the right reason, in both verifiers.
      for (const row of rows) {
        const { testCase } = row;
        expect(row.detected, `${testCase.name} was NOT detected (pin=${row.pinReason} ts=${row.tsReason})`).toBe(true);
        expect(row.pinReason, `${testCase.name} pin reason`).toBe(testCase.expectedPinReason);
        expect(row.tsReason, `${testCase.name} ts reason`).toBe(testCase.expectedTsReason);
        if (!testCase.raw) {
          expect(row.tsResult.chainValid, `${testCase.name} ts chainValid`).toBe(testCase.expectedChainValid);
          expect(row.tsResult.signatureValid, `${testCase.name} ts signatureValid`).toBe(
            testCase.expectedSignatureValid,
          );
          expect(row.pinResult.valid, `${testCase.name} pin valid`).toBe(false);
          expect(row.tsResult.valid, `${testCase.name} ts valid`).toBe(false);
        }
      }
      expect(rows.every((r) => r.detected)).toBe(true);
    } finally {
      rmSync(outDir, { recursive: true, force: true });
    }
  });
});
