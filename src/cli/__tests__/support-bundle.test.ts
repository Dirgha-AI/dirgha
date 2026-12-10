/**
 * Support bundle tests (G13, lane L8).
 *
 * Covers: bundle file set, versions/lock/policies collection, last-N
 * receipt header reduction (signature/fieldDigests excluded), log
 * redaction, and the `dirgha support bundle --out` zip output.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  collectSupportBundle,
  redactText,
  writeStoredZip,
} from "../support-bundle.js";
import { evidenceLedgerPath } from "../../evidence/ledger.js";
import { supportSubcommand } from "../subcommands/support.js";

let directory: string;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "dirgha-support-bundle-"));
});

afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});

describe("collectSupportBundle", () => {
  it("collects versions, lock (package-lock fallback), policy ids, empty receipt headers, redacted-logs note", async () => {
    const cwd = directory;
    const files = await collectSupportBundle(cwd, 5);

    expect(Object.keys(files).sort()).toEqual(
      [
        "lock.json",
        "manifest.json",
        "policies.json",
        "redacted-logs.txt",
        "receipt-headers.json",
        "versions.json",
      ].sort(),
    );

    const manifest = JSON.parse(files["manifest.json"]) as {
      schema: string;
      files: string[];
      counts: { receipts: number; logsFiles: number };
    };
    expect(manifest.schema).toBe("dirgha.support-bundle/1");
    expect(manifest.files).toContain("versions.json");
    expect(manifest.counts.receipts).toBe(0);
    expect(manifest.counts.logsFiles).toBe(0);

    const versions = JSON.parse(files["versions.json"]) as {
      cli: string;
      node: string;
      platform: string;
    };
    expect(versions.node).toBe(process.version);
    expect(versions.platform).toBe(process.platform);
    expect(versions.cli).not.toBe("unknown");

    const lock = JSON.parse(files["lock.json"]) as { found: boolean };
    // No stack lock in the temp cwd: falls back to the CLI package-lock.
    expect(lock.found).toBe(true);

    const policies = JSON.parse(files["policies.json"]) as Array<{
      id: string;
      effect: string;
      reason: string;
    }>;
    expect(policies.length).toBeGreaterThan(0);
    for (const policy of policies) {
      expect(typeof policy.id).toBe("string");
      expect(["allow", "deny", "require_approval"]).toContain(policy.effect);
      expect(typeof policy.reason).toBe("string");
    }

    expect(JSON.parse(files["receipt-headers.json"])).toEqual([]);
    expect(files["redacted-logs.txt"]).toContain("no logs found");
  });

  it("reduces the last N receipt records to header fields (no signature / fieldDigests)", async () => {
    const cwd = directory;
    const ledgerPath = evidenceLedgerPath(cwd);
    await mkdir(dirname(ledgerPath), { recursive: true });
    const receipt = {
      schema: "dirgha.decision-receipt/1",
      receiptId: "r-1",
      actionId: "a-1",
      actionDigest: "d-1",
      decision: "ALLOW",
      reasonCode: "demo.allow.test",
      policy: { verdict: "ALLOW" },
      approvals: [],
      obligations: [],
      evidenceRefs: [],
      outcomeRef: null,
      issuedAt: "2026-01-01T00:00:00Z",
      issuer: null,
      signature: { alg: "Ed25519", kid: "k", value: "v" },
      fieldDigests: { decision: "sha256:x" },
    };
    await writeFile(ledgerPath, `${JSON.stringify(receipt)}\n`, "utf8");

    const files = await collectSupportBundle(cwd, 5);
    const headers = JSON.parse(files["receipt-headers.json"]) as Array<Record<string, unknown>>;
    expect(headers).toHaveLength(1);
    expect(headers[0].receiptId).toBe("r-1");
    expect("signature" in headers[0]).toBe(false);
    expect("fieldDigests" in headers[0]).toBe(false);
    expect(headers[0].actionDigest).toBe("d-1");
  });

  it("redactText redacts home paths and secret-shaped tokens", () => {
    const home = homedir();
    const text = `log line: ${home}/secret.log sk-abcdefghijklmnopqrst and abcdefghijklmnopqrstuvwxyz0123456789 end`;
    const redacted = redactText(text);
    expect(redacted).not.toContain(home);
    expect(redacted).not.toContain("sk-abcdefghijklmnopqrst");
    expect(redacted).not.toContain("abcdefghijklmnopqrstuvwxyz0123456789");
    expect(redacted).toContain("[REDACTED]");
  });

  it("redacts log files found under <cwd>/.dirgha/logs", async () => {
    const cwd = directory;
    const logsDir = join(cwd, ".dirgha", "logs");
    await mkdir(logsDir, { recursive: true });
    await writeFile(
      join(logsDir, "app.log"),
      "run with sk-abcdefghijklmnopqrst and abcdefghijklmnopqrstuvwxyz0123456789\n",
      "utf8",
    );
    const files = await collectSupportBundle(cwd, 5);
    const logs = files["redacted-logs.txt"] as string;
    expect(logs).toContain("### app.log");
    expect(logs).not.toContain("sk-abcdefghijklmnopqrst");
    expect(logs).not.toContain("abcdefghijklmnopqrstuvwxyz0123456789");
    expect(logs).toContain("[REDACTED]");
  });
});

describe("writeStoredZip", () => {
  it("writes a stored zip that contains the entry names", () => {
    const zip = writeStoredZip([
      ["versions.json", "{\"a\":1}\n"],
      ["redacted-logs.txt", "no logs found"],
    ]);
    expect(zip.subarray(0, 4).toString("utf8")).toBe("PK\x03\x04");
    expect(zip.includes(Buffer.from("versions.json"))).toBe(true);
    expect(zip.includes(Buffer.from("redacted-logs.txt"))).toBe(true);
  });
});

describe("dirgha support bundle CLI", () => {
  it("writes the bundle zip to --out", async () => {
    const outPath = join(directory, "support.zip");
    const code = await supportSubcommand.run(
      ["bundle", "--out", outPath],
      { cwd: directory },
    );
    expect(code).toBe(0);
    expect(existsSync(outPath)).toBe(true);
    const zip = await readFile(outPath);
    expect(zip.subarray(0, 4).toString("utf8")).toBe("PK\x03\x04");
    expect(zip.includes(Buffer.from("manifest.json"))).toBe(true);
  });

  it("requires --out", async () => {
    const code = await supportSubcommand.run(["bundle"], { cwd: directory });
    expect(code).toBe(2);
  });
});
