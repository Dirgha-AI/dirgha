import { describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  traceDocumentSha256,
  verifyTraceDocument,
  type TraceDocument,
} from "../../safety/lokahi-trace.js";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..", "..", "..");
const cliPath = join(repoRoot, "bin", "dirgha.mjs");

/**
 * The demo receipt is written by a dependency-free `.mjs` proof so it can run
 * without a build. This test proves the fork is byte-compatible: the server's
 * own TypeScript verifier accepts the demo receipt, computes the same digest
 * and rejects the same tampered copies for the same reasons.
 */
describe("demo receipt cross-verifies with the TypeScript verifier", () => {
  it("agrees on the digest, the signature and both tamper verdicts", () => {
    const outDir = mkdtempSync(join(tmpdir(), "dirgha-demo-cross-"));
    try {
      const run = spawnSync(process.execPath, [cliPath, "demo", "--json", `--out=${outDir}`], {
        encoding: "utf8",
        cwd: repoRoot,
        timeout: 60_000,
        env: { ...process.env, NO_COLOR: "1" },
      });
      expect(run.status, run.stderr ?? "").toBe(0);
      const result = JSON.parse(run.stdout);

      const receipt = JSON.parse(readFileSync(join(outDir, "receipt.json"), "utf8")) as TraceDocument;
      const publicKeyPem = readFileSync(join(outDir, "receipt.pub.pem"), "utf8");

      // Same bytes, same digest: the demo's receipt digest is the server's.
      expect(traceDocumentSha256(receipt)).toBe(result.receipt.digest);

      const verified = verifyTraceDocument(receipt, publicKeyPem);
      expect(verified.valid).toBe(true);
      expect(verified.chainValid).toBe(true);
      expect(verified.signatureValid).toBe(true);
      expect(verified.entryCount).toBe(7);
      expect(verified.signerKeyFingerprint).toBe(
        "d4e8844655c56a3a1613e0af9da970c374954300bdf8fd9de2dd5ff82f6c5907",
      );
      expect(verified.chainHead).toBe(result.receipt.chainHead);

      const tampered = JSON.parse(readFileSync(join(outDir, "receipt.tampered.json"), "utf8")) as TraceDocument;
      const edited = verifyTraceDocument(tampered, publicKeyPem);
      expect(edited.valid).toBe(false);
      expect(edited.reason).toBe("chain_broken_at_entry_6");

      const rehashed = JSON.parse(readFileSync(join(outDir, "receipt.rehashed.json"), "utf8")) as TraceDocument;
      const rewritten = verifyTraceDocument(rehashed, publicKeyPem);
      expect(rewritten.valid).toBe(false);
      expect(rewritten.chainValid).toBe(true);
      expect(rewritten.reason ?? "").toMatch(/^signature_invalid:/);

      // A foreign key must not verify the demo receipt.
      expect(verifyTraceDocument(receipt, "").valid).toBe(false);
    } finally {
      rmSync(outDir, { recursive: true, force: true });
    }
  });
});
