/**
 * Offline CLI tests for Trace-Safety G6: `dirgha evidence bridge emit` and
 * `dirgha evidence bridge verify`.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { createPublicKey } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { evidenceSubcommand } from "../evidence.js";
import {
  G6_BRIDGE_KEY_ID,
  G6_FIXTURE_NOW,
  buildG6FixturePackage,
} from "../../../evidence/__tests__/support/g6-fixtures.js";
import {
  BRIDGE_VERIFICATION_SCHEMA,
  canonicalizeJcs,
  parseBridgeEntries,
  type BridgeVerificationReport,
} from "../../../evidence/index.js";
import type { ChainEntry } from "../../../receipts/schema.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "..", "..", "..", "evidence", "fixtures", "trace-safety-g6");
const BRIDGE_TRUST = join(ROOT, "bridge-trust-store.json");
const SOURCE_TRUST = join(ROOT, "source-trust-store.json");
const SAVVY_TEST_TRUST = join(ROOT, "savvy-test-trust.json");
const SAVVY_RESEARCH_TRUST = join(ROOT, "savvy-trust.json");
const WRONG_BRIDGE_TRUST = join(ROOT, "wrong-bridge-trust-store.json");
const WRONG_SOURCE_TRUST = join(ROOT, "wrong-source-trust-store.json");
const ENTRIES = join(ROOT, "entries.jsonl");
const LEGACY_ENTRIES = join(ROOT, "entries.legacy-only.jsonl");
const ARTIFACTS = join(ROOT, "artifacts");
const SOURCES = join(ROOT, "sources");

let directory: string;
let bridgeKeyPath: string;
let stdout: ReturnType<typeof vi.spyOn>;
let stderr: ReturnType<typeof vi.spyOn>;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "dirgha-evidence-g6-cli-"));
  const fixture = buildG6FixturePackage();
  bridgeKeyPath = join(directory, "bridge-key.pem");
  await writeFile(
    bridgeKeyPath,
    fixture.keys.bridge.export({ type: "pkcs8", format: "pem" }).toString(),
    "utf8",
  );
  stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await rm(directory, { recursive: true, force: true });
});

function stdoutText(): string {
  return stdout.mock.calls.map(([chunk]) => String(chunk)).join("");
}

function stderrText(): string {
  return stderr.mock.calls.map(([chunk]) => String(chunk)).join("");
}

function artifact(name: string): string {
  return join(ARTIFACTS, name);
}

function source(name: string): string {
  return join(SOURCES, name);
}

function verifyArgs(entries: string, extra: string[] = []): string[] {
  return [
    "bridge",
    "verify",
    entries,
    "--trust-store",
    BRIDGE_TRUST,
    "--source-trust-store",
    SOURCE_TRUST,
    "--now",
    G6_FIXTURE_NOW,
    ...extra,
  ];
}

function emitArgs(sourcePath: string, format: string, extra: string[] = []): string[] {
  return [
    "bridge",
    "emit",
    sourcePath,
    "--source",
    format,
    "--bridge-key",
    bridgeKeyPath,
    "--bridge-key-id",
    G6_BRIDGE_KEY_ID,
    "--source-trust-store",
    SOURCE_TRUST,
    "--now",
    G6_FIXTURE_NOW,
    ...extra,
  ];
}

describe("dirgha evidence bridge verify", () => {
  it("verifies the committed mixed chain and reports legacy entries explicitly", async () => {
    const exit = await evidenceSubcommand.run(verifyArgs(ENTRIES), { cwd: directory });
    expect(exit).toBe(1);
    const report = JSON.parse(stdoutText()) as BridgeVerificationReport;
    expect(report.schema).toBe(BRIDGE_VERIFICATION_SCHEMA);
    expect(report.verified).toBe(false);
    expect(report.state).toBe("legacy-unchecked");
    expect(report.counts).toEqual({ total: 5, verified: 3, legacyUnchecked: 2, failed: 0 });
    expect(report.entries.map((entry) => entry.state)).toEqual([
      "verified",
      "verified",
      "verified",
      "legacy-unchecked",
      "legacy-unchecked",
    ]);
    expect(report.chain.ok).toBe(true);
    expect(report.legal_conformance).toBe("NOT_ASSESSED");
    expect(report.trustedTime).toBe(false);
  });

  it("verifies the committed legacy-only chain as legacy-unchecked", async () => {
    const exit = await evidenceSubcommand.run(verifyArgs(LEGACY_ENTRIES), { cwd: directory });
    expect(exit).toBe(1);
    const report = JSON.parse(stdoutText()) as BridgeVerificationReport;
    expect(report.state).toBe("legacy-unchecked");
    expect(report.verified).toBe(false);
    expect(report.counts).toEqual({ total: 2, verified: 0, legacyUnchecked: 2, failed: 0 });
    expect(report.chain.ok).toBe(true);
  });

  it("prints an escaped text report with legal_conformance NOT_ASSESSED", async () => {
    const exit = await evidenceSubcommand.run(verifyArgs(ENTRIES, ["--text"]), {
      cwd: directory,
    });
    expect(exit).toBe(1);
    const text = stdoutText();
    expect(text).toContain("Receipt bridge verification");
    expect(text).toContain("State: legacy-unchecked");
    expect(text).toContain("Legal conformance: NOT_ASSESSED");
    expect(text).toContain("Trusted time: false");
    expect(text).toContain("Entries: 5 (verified 3, legacy-unchecked 2, failed 0)");
  });

  it("writes the report to --out", async () => {
    const out = join(directory, "report.json");
    const exit = await evidenceSubcommand.run(verifyArgs(ENTRIES, ["--out", out]), {
      cwd: directory,
    });
    expect(exit).toBe(1);
    expect(stdoutText()).toBe("");
    const report = JSON.parse(await readFile(out, "utf8")) as BridgeVerificationReport;
    expect(report.schema).toBe(BRIDGE_VERIFICATION_SCHEMA);
    expect(report.counts.total).toBe(5);
  });

  it("fails a tampered source signature while the envelope hash stays correct", async () => {
    const exit = await evidenceSubcommand.run(
      verifyArgs(artifact("entries.tampered-source-signature.jsonl")),
      { cwd: directory },
    );
    expect(exit).toBe(1);
    const report = JSON.parse(stdoutText()) as BridgeVerificationReport;
    expect(report.state).toBe("failed");
    expect(report.chain.ok).toBe(true);
    expect(report.entries[0]!.errors).toContain("native_verification_failed: signature_invalid");
  });

  it("fails a promoted legacy entry", async () => {
    const exit = await evidenceSubcommand.run(
      verifyArgs(artifact("entries.promoted-legacy.jsonl")),
      { cwd: directory },
    );
    expect(exit).toBe(1);
    const report = JSON.parse(stdoutText()) as BridgeVerificationReport;
    expect(report.entries[4]!.errors).toContain(
      "native_state_mismatch: recorded verified, verified legacy-unchecked",
    );
  });

  it("fails an unknown source version entry", async () => {
    const exit = await evidenceSubcommand.run(
      verifyArgs(artifact("entries.unknown-source-version.jsonl")),
      { cwd: directory },
    );
    expect(exit).toBe(1);
    const report = JSON.parse(stdoutText()) as BridgeVerificationReport;
    expect(report.entries[0]!.errors).toContain(
      "unsupported_source_version: savvy.signed-v1 version 2",
    );
  });

  it("fails a tampered canonical signature and reordered entries", async () => {
    const tampered = await evidenceSubcommand.run(
      verifyArgs(artifact("entries.tampered-canonical-signature.jsonl")),
      { cwd: directory },
    );
    expect(tampered).toBe(1);
    const tamperedReport = JSON.parse(stdoutText()) as BridgeVerificationReport;
    expect(tamperedReport.entries[0]!.errors).toContain("receipt signature_invalid");
    stdout.mockClear();
    const reordered = await evidenceSubcommand.run(
      verifyArgs(artifact("entries.reordered.jsonl")),
      { cwd: directory },
    );
    expect(reordered).toBe(1);
    const reorderedReport = JSON.parse(stdoutText()) as BridgeVerificationReport;
    expect(reorderedReport.chain.ok).toBe(false);
    expect(reorderedReport.entries[0]!.errors).toContain("sequence mismatch (expected 0)");
  });

  it("fails with the wrong bridge or source trust store", async () => {
    const wrongBridge = await evidenceSubcommand.run(
      [
        "bridge",
        "verify",
        ENTRIES,
        "--trust-store",
        WRONG_BRIDGE_TRUST,
        "--source-trust-store",
        SOURCE_TRUST,
        "--now",
        G6_FIXTURE_NOW,
      ],
      { cwd: directory },
    );
    expect(wrongBridge).toBe(1);
    const wrongBridgeReport = JSON.parse(stdoutText()) as BridgeVerificationReport;
    expect(wrongBridgeReport.entries[0]!.errors).toContain("receipt signature_invalid");
    stdout.mockClear();
    const wrongSource = await evidenceSubcommand.run(
      [
        "bridge",
        "verify",
        ENTRIES,
        "--trust-store",
        BRIDGE_TRUST,
        "--source-trust-store",
        WRONG_SOURCE_TRUST,
        "--now",
        G6_FIXTURE_NOW,
      ],
      { cwd: directory },
    );
    expect(wrongSource).toBe(1);
    const wrongSourceReport = JSON.parse(stdoutText()) as BridgeVerificationReport;
    expect(wrongSourceReport.entries[0]!.errors).toContain(
      "native_verification_failed: key_id_mismatch",
    );
    expect(wrongSourceReport.entries[2]!.errors).toContain(
      "native_verification_failed: issuer_mismatch",
    );
  });

  it("fails signed sources without a source trust store and expired keys", async () => {
    const noSourceTrust = await evidenceSubcommand.run(
      ["bridge", "verify", ENTRIES, "--trust-store", BRIDGE_TRUST, "--now", G6_FIXTURE_NOW],
      { cwd: directory },
    );
    expect(noSourceTrust).toBe(1);
    const noSourceReport = JSON.parse(stdoutText()) as BridgeVerificationReport;
    expect(noSourceReport.entries[0]!.errors).toContain(
      "native_verification_failed: trust_store_required",
    );
    stdout.mockClear();
    const expired = await evidenceSubcommand.run(
      [
        "bridge",
        "verify",
        ENTRIES,
        "--trust-store",
        BRIDGE_TRUST,
        "--source-trust-store",
        SOURCE_TRUST,
        "--now",
        "2027-06-01T00:00:00Z",
      ],
      { cwd: directory },
    );
    expect(expired).toBe(1);
    const expiredReport = JSON.parse(stdoutText()) as BridgeVerificationReport;
    expect(expiredReport.entries[0]!.errors).toContain("key_expired");
  });

  it("verifies with a pinned bridge public key instead of a trust store", async () => {
    const fixture = buildG6FixturePackage();
    const publicKeyPath = join(directory, "bridge-public.pem");
    await writeFile(
      publicKeyPath,
      createPublicKey(fixture.keys.bridge).export({ type: "spki", format: "pem" }).toString(),
      "utf8",
    );
    const exit = await evidenceSubcommand.run(
      [
        "bridge",
        "verify",
        ENTRIES,
        "--bridge-public-key",
        publicKeyPath,
        "--source-trust-store",
        SOURCE_TRUST,
        "--now",
        G6_FIXTURE_NOW,
      ],
      { cwd: directory },
    );
    expect(exit).toBe(1);
    const report = JSON.parse(stdoutText()) as BridgeVerificationReport;
    expect(report.chain.ok).toBe(true);
    expect(report.counts).toEqual({ total: 5, verified: 3, legacyUnchecked: 2, failed: 0 });
    expect(report.entries.map((entry) => entry.state)).toEqual([
      "verified",
      "verified",
      "verified",
      "legacy-unchecked",
      "legacy-unchecked",
    ]);
  });

  it("fails with a wrong pinned bridge public key", async () => {
    const fixture = buildG6FixturePackage();
    const wrongPublicKeyPath = join(directory, "wrong-bridge-public.pem");
    await writeFile(
      wrongPublicKeyPath,
      createPublicKey(fixture.keys.wrong).export({ type: "spki", format: "pem" }).toString(),
      "utf8",
    );
    const exit = await evidenceSubcommand.run(
      [
        "bridge",
        "verify",
        ENTRIES,
        "--bridge-public-key",
        wrongPublicKeyPath,
        "--source-trust-store",
        SOURCE_TRUST,
        "--now",
        G6_FIXTURE_NOW,
      ],
      { cwd: directory },
    );
    expect(exit).toBe(1);
    const report = JSON.parse(stdoutText()) as BridgeVerificationReport;
    expect(report.entries[0]!.errors).toContain("receipt signature_invalid");
  });

  it("rejects combining --trust-store and --bridge-public-key", async () => {
    const fixture = buildG6FixturePackage();
    const publicKeyPath = join(directory, "bridge-public.pem");
    await writeFile(
      publicKeyPath,
      createPublicKey(fixture.keys.bridge).export({ type: "spki", format: "pem" }).toString(),
      "utf8",
    );
    const exit = await evidenceSubcommand.run(
      [
        "bridge",
        "verify",
        ENTRIES,
        "--trust-store",
        BRIDGE_TRUST,
        "--bridge-public-key",
        publicKeyPath,
        "--now",
        G6_FIXTURE_NOW,
      ],
      { cwd: directory },
    );
    expect(exit).toBe(2);
    expect(stderrText()).toContain("pass either --trust-store or --bridge-public-key, not both");
  });

  it("rejects invalid verify inputs with exit 2", async () => {
    expect(
      await evidenceSubcommand.run(["bridge", "verify", ENTRIES, "--now", G6_FIXTURE_NOW], {
        cwd: directory,
      }),
    ).toBe(2);
    expect(stderrText()).toContain("--trust-store");
    stderr.mockClear();
    expect(
      await evidenceSubcommand.run(["bridge", "verify", "--trust-store", BRIDGE_TRUST], {
        cwd: directory,
      }),
    ).toBe(2);
    stderr.mockClear();
    const malformed = join(directory, "malformed.jsonl");
    await writeFile(malformed, "{not json}\n", "utf8");
    expect(
      await evidenceSubcommand.run(
        ["bridge", "verify", malformed, "--trust-store", BRIDGE_TRUST],
        { cwd: directory },
      ),
    ).toBe(2);
    expect(stderrText()).toContain("malformed bridge entry JSON");
    stderr.mockClear();
    const empty = join(directory, "empty.jsonl");
    await writeFile(empty, "\n\n", "utf8");
    expect(
      await evidenceSubcommand.run(["bridge", "verify", empty, "--trust-store", BRIDGE_TRUST], {
        cwd: directory,
      }),
    ).toBe(2);
    expect(stderrText()).toContain("empty");
    stderr.mockClear();
    expect(
      await evidenceSubcommand.run(
        [
          "bridge",
          "verify",
          ENTRIES,
          "--trust-store",
          BRIDGE_TRUST,
          "--source-trust-store",
          SOURCE_TRUST,
          "--now",
          "not-a-time",
        ],
        { cwd: directory },
      ),
    ).toBe(2);
    expect(stderrText()).toContain("EVIDENCE_INPUT_INVALID");
    stderr.mockClear();
    const badTrust = join(directory, "bad-trust.json");
    await writeFile(badTrust, JSON.stringify({ schema: "wrong", keys: [] }), "utf8");
    expect(
      await evidenceSubcommand.run(
        ["bridge", "verify", ENTRIES, "--trust-store", badTrust, "--now", G6_FIXTURE_NOW],
        { cwd: directory },
      ),
    ).toBe(2);
    expect(stderrText()).toContain("EVIDENCE_INPUT_INVALID");
    stderr.mockClear();
    const unknownKey = await evidenceSubcommand.run(
      ["bridge", "verify", ENTRIES, "--trust-store", SOURCE_TRUST, "--now", G6_FIXTURE_NOW],
      { cwd: directory },
    );
    expect(unknownKey).toBe(1);
    const unknownKeyReport = JSON.parse(stdoutText()) as BridgeVerificationReport;
    expect(unknownKeyReport.entries[0]!.errors).toContain("unknown bridge key_id");
    stdout.mockClear();
    stderr.mockClear();
    expect(
      await evidenceSubcommand.run(["bridge", "unknown"], { cwd: directory }),
    ).toBe(2);
    expect(stderrText()).toContain("Unknown bridge command");
  });
});

describe("dirgha evidence bridge emit", () => {
  it("emits Savvy signed-v1 entries that verify offline", async () => {
    const out = join(directory, "savvy-entries.jsonl");
    const exit = await evidenceSubcommand.run(
      emitArgs(source("savvy-signed-v1.jsonl"), "savvy.signed-v1", ["--out", out]),
      { cwd: directory },
    );
    expect(exit).toBe(0);
    const entries = parseBridgeEntries(await readFile(out, "utf8")) as ChainEntry[];
    expect(entries).toHaveLength(2);
    expect(entries[0]!.seq).toBe(0);
    expect(entries[0]!.prev_hash).toBeNull();
    expect(entries[1]!.prev_hash).toBe(entries[0]!.entry_hash);
    expect(entries[0]!.receipt.kind).toBe("evidence.bridge");
    expect(entries[0]!.receipt.payload.source).toMatchObject({
      format: "savvy.signed-v1",
      version: "1",
      kind: "action",
    });
    expect(entries[0]!.receipt.payload.native).toMatchObject({ state: "verified" });
    const verify = await evidenceSubcommand.run(verifyArgs(out), { cwd: directory });
    expect(verify).toBe(0);
    const report = JSON.parse(stdoutText()) as BridgeVerificationReport;
    expect(report.verified).toBe(true);
    expect(report.state).toBe("verified");
    expect(report.counts).toEqual({ total: 2, verified: 2, legacyUnchecked: 0, failed: 0 });
  });

  it("emits from the Savvy trace-safety trust store format", async () => {
    const out = join(directory, "savvy-trust-format.jsonl");
    const exit = await evidenceSubcommand.run(
      [
        "bridge",
        "emit",
        source("savvy-signed-v1.jsonl"),
        "--source",
        "savvy.signed-v1",
        "--bridge-key",
        bridgeKeyPath,
        "--bridge-key-id",
        G6_BRIDGE_KEY_ID,
        "--source-trust-store",
        SAVVY_TEST_TRUST,
        "--now",
        G6_FIXTURE_NOW,
        "--out",
        out,
      ],
      { cwd: directory },
    );
    expect(exit).toBe(0);
    const verify = await evidenceSubcommand.run(
      [
        "bridge",
        "verify",
        out,
        "--trust-store",
        BRIDGE_TRUST,
        "--source-trust-store",
        SAVVY_TEST_TRUST,
        "--now",
        G6_FIXTURE_NOW,
      ],
      { cwd: directory },
    );
    expect(verify).toBe(0);
    const report = JSON.parse(stdoutText()) as BridgeVerificationReport;
    expect(report.verified).toBe(true);
  });

  it("emits and verifies the committed Savvy signed-v1 research vector", async () => {
    const out = join(directory, "savvy-research.jsonl");
    const exit = await evidenceSubcommand.run(
      [
        "bridge",
        "emit",
        join(ROOT, "savvy-signed-v1.jsonl"),
        "--source",
        "savvy.signed-v1",
        "--bridge-key",
        bridgeKeyPath,
        "--bridge-key-id",
        G6_BRIDGE_KEY_ID,
        "--source-trust-store",
        SAVVY_RESEARCH_TRUST,
        "--now",
        G6_FIXTURE_NOW,
        "--out",
        out,
      ],
      { cwd: directory },
    );
    expect(exit).toBe(0);
    const verify = await evidenceSubcommand.run(
      [
        "bridge",
        "verify",
        out,
        "--trust-store",
        BRIDGE_TRUST,
        "--source-trust-store",
        SAVVY_RESEARCH_TRUST,
        "--now",
        G6_FIXTURE_NOW,
      ],
      { cwd: directory },
    );
    expect(verify).toBe(0);
    const report = JSON.parse(stdoutText()) as BridgeVerificationReport;
    expect(report.verified).toBe(true);
    expect(report.counts).toEqual({ total: 3, verified: 3, legacyUnchecked: 0, failed: 0 });
    expect(report.entries.map((entry) => entry.sourceKind)).toEqual(["action", "replay", "note"]);
  });

  it("emits a signed Dirgha decision receipt that verifies offline", async () => {
    const out = join(directory, "dirgha-entry.jsonl");
    const exit = await evidenceSubcommand.run(
      emitArgs(source("dirgha-decision.json"), "dirgha.decision-receipt", ["--out", out]),
      { cwd: directory },
    );
    expect(exit).toBe(0);
    const entries = parseBridgeEntries(await readFile(out, "utf8")) as ChainEntry[];
    expect(entries).toHaveLength(1);
    expect(entries[0]!.receipt.payload.source).toMatchObject({
      format: "dirgha.decision-receipt",
      version: "1",
      kind: "decision",
    });
    expect(entries[0]!.receipt.payload.meaning).toMatchObject({
      decision: "DENY",
      action_id: "savvy:action:1",
    });
    const verify = await evidenceSubcommand.run(verifyArgs(out), { cwd: directory });
    expect(verify).toBe(0);
    const report = JSON.parse(stdoutText()) as BridgeVerificationReport;
    expect(report.verified).toBe(true);
    expect(report.entries[0]!.keyId).toBe("dirgha-guard-2026");
  });

  it("emits an unsigned Abundance order receipt as legacy-unchecked", async () => {
    const out = join(directory, "abundance-entry.jsonl");
    const exit = await evidenceSubcommand.run(
      emitArgs(source("abundance-order-receipt.json"), "abundance.order-receipt", ["--out", out]),
      { cwd: directory },
    );
    expect(exit).toBe(0);
    const entries = parseBridgeEntries(await readFile(out, "utf8")) as ChainEntry[];
    expect(entries).toHaveLength(1);
    expect(entries[0]!.receipt.payload.native).toMatchObject({
      state: "legacy-unchecked",
      keyId: null,
    });
    const verify = await evidenceSubcommand.run(verifyArgs(out), { cwd: directory });
    expect(verify).toBe(1);
    const report = JSON.parse(stdoutText()) as BridgeVerificationReport;
    expect(report.state).toBe("legacy-unchecked");
    expect(report.verified).toBe(false);
    expect(report.counts).toEqual({ total: 1, verified: 0, legacyUnchecked: 1, failed: 0 });
  });

  it("emits a Savvy legacy hash-only record as legacy-unchecked", async () => {
    const out = join(directory, "savvy-legacy-entry.jsonl");
    const exit = await evidenceSubcommand.run(
      emitArgs(source("savvy-legacy.jsonl"), "savvy.legacy-hash-chain", ["--out", out]),
      { cwd: directory },
    );
    expect(exit).toBe(0);
    const verify = await evidenceSubcommand.run(verifyArgs(out), { cwd: directory });
    expect(verify).toBe(1);
    const report = JSON.parse(stdoutText()) as BridgeVerificationReport;
    expect(report.state).toBe("legacy-unchecked");
    expect(report.entries[0]!.adapter).toBe("savvy.legacy-hash-chain");
  });

  it("emits an unsigned Dirgha decision receipt as legacy-unchecked", async () => {
    const out = join(directory, "dirgha-unsigned.jsonl");
    const exit = await evidenceSubcommand.run(
      emitArgs(source("dirgha-decision-unsigned.json"), "dirgha.decision-receipt", ["--out", out]),
      { cwd: directory },
    );
    expect(exit).toBe(0);
    const verify = await evidenceSubcommand.run(verifyArgs(out), { cwd: directory });
    expect(verify).toBe(1);
    const report = JSON.parse(stdoutText()) as BridgeVerificationReport;
    expect(report.state).toBe("legacy-unchecked");
    expect(report.entries[0]!.nativeState).toBe("legacy-unchecked");
  });

  it("appends to an existing chain with --seq and --prev-hash", async () => {
    const first = join(directory, "first.jsonl");
    const combined = join(directory, "combined.jsonl");
    expect(
      await evidenceSubcommand.run(
        emitArgs(source("savvy-signed-v1.jsonl"), "savvy.signed-v1", ["--out", first]),
        { cwd: directory },
      ),
    ).toBe(0);
    const firstEntries = parseBridgeEntries(await readFile(first, "utf8")) as ChainEntry[];
    const prevHash = firstEntries[1]!.entry_hash;
    const second = join(directory, "second.jsonl");
    expect(
      await evidenceSubcommand.run(
        emitArgs(source("dirgha-decision.json"), "dirgha.decision-receipt", [
          "--seq",
          "2",
          "--prev-hash",
          prevHash,
          "--out",
          second,
        ]),
        { cwd: directory },
      ),
    ).toBe(0);
    const secondEntries = parseBridgeEntries(await readFile(second, "utf8")) as ChainEntry[];
    expect(secondEntries[0]!.seq).toBe(2);
    expect(secondEntries[0]!.prev_hash).toBe(prevHash);
    await writeFile(
      combined,
      `${await readFile(first, "utf8")}${await readFile(second, "utf8")}`,
      "utf8",
    );
    const verify = await evidenceSubcommand.run(verifyArgs(combined), { cwd: directory });
    expect(verify).toBe(0);
    const report = JSON.parse(stdoutText()) as BridgeVerificationReport;
    expect(report.verified).toBe(true);
    expect(report.counts.total).toBe(3);
  });

  it("refuses unknown source versions with exit 2", async () => {
    for (const [file, format] of [
      ["savvy-v2.jsonl", "savvy.signed-v1"],
      ["dirgha-v2.json", "dirgha.decision-receipt"],
      ["abundance-v2.json", "abundance.order-receipt"],
    ] as const) {
      stderr.mockClear();
      const exit = await evidenceSubcommand.run(emitArgs(source(file), format), {
        cwd: directory,
      });
      expect(exit).toBe(2);
      expect(stderrText()).toContain("unsupported source version");
    }
  });

  it("refuses a forbidden Savvy payload key and non-canonical Savvy lines", async () => {
    const forbidden = await evidenceSubcommand.run(
      emitArgs(source("savvy-forbidden.jsonl"), "savvy.signed-v1"),
      { cwd: directory },
    );
    expect(forbidden).toBe(2);
    expect(stderrText()).toContain("forbidden");
    stderr.mockClear();
    const nonCanonicalLine = join(directory, "non-canonical.jsonl");
    const firstRecord = JSON.parse(
      (await readFile(source("savvy-signed-v1.jsonl"), "utf8")).split("\n")[0]!,
    ) as Record<string, unknown>;
    await writeFile(
      nonCanonicalLine,
      `${JSON.stringify(firstRecord).replace(":", ": ")}\n`,
      "utf8",
    );
    const nonCanonical = await evidenceSubcommand.run(
      emitArgs(nonCanonicalLine, "savvy.signed-v1"),
      { cwd: directory },
    );
    expect(nonCanonical).toBe(2);
    expect(stderrText()).toContain("not canonical RFC 8785 JSON");
  });

  it("refuses a signed source without a trust store or with the wrong key", async () => {
    const noTrust = await evidenceSubcommand.run(
      [
        "bridge",
        "emit",
        source("savvy-signed-v1.jsonl"),
        "--source",
        "savvy.signed-v1",
        "--bridge-key",
        bridgeKeyPath,
        "--bridge-key-id",
        G6_BRIDGE_KEY_ID,
        "--now",
        G6_FIXTURE_NOW,
      ],
      { cwd: directory },
    );
    expect(noTrust).toBe(2);
    expect(stderrText()).toContain("trust_store_required");
    stderr.mockClear();
    const wrongKey = await evidenceSubcommand.run(
      [
        "bridge",
        "emit",
        source("savvy-signed-v1.jsonl"),
        "--source",
        "savvy.signed-v1",
        "--bridge-key",
        bridgeKeyPath,
        "--bridge-key-id",
        G6_BRIDGE_KEY_ID,
        "--source-trust-store",
        WRONG_SOURCE_TRUST,
        "--now",
        G6_FIXTURE_NOW,
      ],
      { cwd: directory },
    );
    expect(wrongKey).toBe(2);
    expect(stderrText()).toContain("native verification failed");
  });

  it("refuses a source that does not match --source", async () => {
    const canonicalDirgha = join(directory, "dirgha-canonical.jsonl");
    const fixture = buildG6FixturePackage();
    await writeFile(canonicalDirgha, `${canonicalizeJcs(fixture.dirghaDecision)}\n`, "utf8");
    const exit = await evidenceSubcommand.run(
      emitArgs(canonicalDirgha, "savvy.signed-v1"),
      { cwd: directory },
    );
    expect(exit).toBe(2);
    expect(stderrText()).toContain("does not match --source");
  });

  it("rejects invalid emit flags with exit 2", async () => {
    expect(
      await evidenceSubcommand.run(["bridge", "emit", source("savvy-signed-v1.jsonl")], {
        cwd: directory,
      }),
    ).toBe(2);
    stderr.mockClear();
    expect(
      await evidenceSubcommand.run(
        ["bridge", "emit", source("savvy-signed-v1.jsonl"), "--source", "bogus"],
        { cwd: directory },
      ),
    ).toBe(2);
    expect(stderrText()).toContain("unsupported --source format");
    stderr.mockClear();
    expect(
      await evidenceSubcommand.run(
        [
          "bridge",
          "emit",
          source("savvy-signed-v1.jsonl"),
          "--source",
          "savvy.signed-v1",
          "--bridge-key",
          bridgeKeyPath,
          "--bridge-key-id",
          G6_BRIDGE_KEY_ID,
        ],
        { cwd: directory },
      ),
    ).toBe(2);
    stderr.mockClear();
    expect(
      await evidenceSubcommand.run(
        emitArgs(source("savvy-signed-v1.jsonl"), "savvy.signed-v1", ["--seq", "2"]),
        { cwd: directory },
      ),
    ).toBe(2);
    expect(stderrText()).toContain("--seq > 0 requires --prev-hash");
    stderr.mockClear();
    expect(
      await evidenceSubcommand.run(
        emitArgs(source("savvy-signed-v1.jsonl"), "savvy.signed-v1", [
          "--prev-hash",
          "a".repeat(64),
        ]),
        { cwd: directory },
      ),
    ).toBe(2);
    expect(stderrText()).toContain("--prev-hash requires --seq > 0");
    stderr.mockClear();
    expect(
      await evidenceSubcommand.run(
        emitArgs(source("savvy-signed-v1.jsonl"), "savvy.signed-v1", ["--seq", "-1"]),
        { cwd: directory },
      ),
    ).toBe(2);
    expect(stderrText()).toContain("--seq must be a non-negative integer");
    stderr.mockClear();
    expect(
      await evidenceSubcommand.run(["bridge", "emit"], { cwd: directory }),
    ).toBe(2);
  });
});
