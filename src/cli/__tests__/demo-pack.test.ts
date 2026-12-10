/**
 * G16 pilot-pack tests: offline demo beats, deterministic pack output,
 * tamper-by-name, and claim->proof coverage (`demo --offline` / `--check`).
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { mkdtemp, readFile, rm } from "node:fs/promises";
import { existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CLAIM_PROOF_TABLE,
  checkDemoClaims,
  extractProofIds,
  renderOfflineDemo,
  runOfflineDemo,
  validateClaimCoverage,
} from "../demo-pack.js";
import { demoSubcommand } from "../subcommands/demo.js";

const FIXED_NOW = new Date("2026-12-10T12:00:00.000Z");
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

let directory: string;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "dirgha-demo-pack-"));
});

afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});

describe("dirgha demo --offline (pilot pack)", () => {
  it("runs all five beats and exits PASS with canonical receipts", async () => {
    const outDir = join(directory, "pack");
    const result = await runOfflineDemo({ outDir, now: FIXED_NOW });

    expect(result.status).toBe("PASS");
    expect(result.beats.map((beat) => beat.beat)).toEqual(["allow", "deny", "escalate", "timeout", "tamper"]);
    expect(result.beats.every((beat) => beat.ok)).toBe(true);

    const decisions = Object.fromEntries(result.receipts.map((r) => [r.receiptId, r.decision]));
    expect(decisions["demo-allow-workspace-edit"]).toBe("ALLOW");
    expect(decisions["demo-deny-destructive-shell"]).toBe("DENY");
    expect(decisions["demo-deny-secret-read"]).toBe("DENY");
    expect(decisions["demo-deny-confinement-edit"]).toBe("DENY");
    expect(decisions["demo-escalate-sensitive-push"]).toBe("ESCALATE");
    expect(decisions["demo-allow-after-approval"]).toBe("ALLOW");
    expect(decisions["demo-timeout-approval-expired"]).toBe("INDETERMINATE");

    expect(result.bundle.ok).toBe(true);
    expect(result.bundle.verified).toBe(result.receipts.length);
    expect(result.bundle.checkpointCount).toBe(result.receipts.length);
    expect(result.dsse.ok).toBe(true);

    // Tamper beat: fails, and names the exact field that was edited.
    expect(result.tamper.ok).toBe(true);
    expect(result.tamper.field).toBe("decision");
    expect(result.tamper.errors.some((error) => error.includes("tampered field: decision"))).toBe(true);

    const lines = renderOfflineDemo(result).join("\n");
    expect(lines).toContain("tampered field: decision");
    for (const beat of ["ALLOW", "DENY", "ESCALATE", "TIMEOUT", "TAMPER"]) {
      expect(lines).toContain(beat);
    }
  });

  it("is deterministic: two runs at the same instant write byte-identical pack files", async () => {
    const first = join(directory, "first");
    const second = join(directory, "second");
    await runOfflineDemo({ outDir: first, now: FIXED_NOW });
    await runOfflineDemo({ outDir: second, now: FIXED_NOW });

    for (const rel of [
      "pack-manifest.json",
      "evidence/evidence-bundle.json",
      "evidence/evidence-bundle.tampered.json",
      "evidence/dsse-receipt.json",
      "evidence/receipts.pub.pem",
      "evidence/ledger.jsonl",
    ]) {
      const a = await readFile(join(first, rel), "utf8");
      const b = await readFile(join(second, rel), "utf8");
      expect(a, rel).toBe(b);
    }
  });

  it("subcommand --offline returns 0 and writes the pack", async () => {
    const outDir = join(directory, "via-cli");
    const code = await demoSubcommand.run(["--offline", "--out", outDir], { cwd: directory });
    expect(code).toBe(0);
    expect(existsSync(join(outDir, "evidence", "evidence-bundle.json"))).toBe(true);
    expect(existsSync(join(outDir, "evidence", "evidence-bundle.tampered.json"))).toBe(true);
    expect(existsSync(join(outDir, "pack-manifest.json"))).toBe(true);
    // Generated private keys must not survive the run by default.
    expect(existsSync(join(outDir, "demo-workspace", "keys", "agent-signing.private.pem"))).toBe(false);
    expect(existsSync(join(outDir, "demo-workspace", "keys", "human-approver.private.pem"))).toBe(false);
  });

  it("subcommand --offline defaults to a fresh temp pack dir without private keys", async () => {
    const chunks: string[] = [];
    const spy = vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
      chunks.push(String(chunk));
      return true;
    });
    let packDir = "";
    try {
      const code = await demoSubcommand.run(["--offline"], { cwd: directory });
      expect(code).toBe(0);
    } finally {
      spy.mockRestore();
    }
    const match = /pack written to (.+)/.exec(chunks.join(""));
    expect(match?.[1]).toBeTruthy();
    packDir = (match?.[1] ?? "").trim();
    expect(packDir.startsWith(tmpdir())).toBe(true);
    expect(existsSync(join(packDir, "evidence", "evidence-bundle.json"))).toBe(true);
    expect(existsSync(join(packDir, "demo-workspace", "keys", "agent-signing.private.pem"))).toBe(false);
    expect(existsSync(join(packDir, "demo-workspace", "keys", "human-approver.private.pem"))).toBe(false);
    rmSync(packDir, { recursive: true, force: true });
  });

  it("subcommand --offline --keep-pack retains generated private keys", async () => {
    const outDir = join(directory, "via-cli-keep");
    const code = await demoSubcommand.run(["--offline", "--out", outDir, "--keep-pack"], { cwd: directory });
    expect(code).toBe(0);
    expect(existsSync(join(outDir, "demo-workspace", "keys", "agent-signing.private.pem"))).toBe(true);
  });
});

describe("dirgha demo --check (claim -> proof)", () => {
  it("passes against the real rendered output and pilot docs", async () => {
    const result = await checkDemoClaims({ cwd: REPO_ROOT, now: FIXED_NOW });
    expect(result.ok).toBe(true);
    expect(result.errors).toEqual([]);
    expect(result.offlineStatus).toBe("PASS");
    expect(result.docsScanned.length).toBeGreaterThan(0);

    const cliIds = new Set(extractProofIds(result.lines.join("\n")));
    for (const entry of CLAIM_PROOF_TABLE.filter((entry) => entry.surfaces.includes("cli"))) {
      expect(cliIds.has(entry.proofId), entry.proofId).toBe(true);
    }
  });

  it("fails on an unmapped claim marker", () => {
    const coverage = validateClaimCoverage({
      cliText: "some new claim [proof:G16.C99]",
      docs: [],
      requireDocs: false,
    });
    expect(coverage.ok).toBe(false);
    expect(coverage.errors.some((error) => error.includes("G16.C99"))).toBe(true);
  });

  it("fails when a mapped CLI claim no longer appears", () => {
    const coverage = validateClaimCoverage({
      cliText: "output with no proof markers at all",
      docs: [],
      requireDocs: false,
    });
    expect(coverage.ok).toBe(false);
    expect(coverage.errors.some((error) => error.includes("G16.C1"))).toBe(true);
  });

  it("subcommand --check returns 0", async () => {
    const code = await demoSubcommand.run(["--check"], { cwd: REPO_ROOT });
    expect(code).toBe(0);
  });
});
