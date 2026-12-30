import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { runRobot } from "../robot.js";

/**
 * Contract tests for `dirgha robot verify-receipt`. The verifier runs fully
 * offline: it recomputes the canonical SHA-256 digest, re-runs every per-step
 * verdict against the embedded policy contract, and checks the Ed25519
 * signature with the embedded key or a pinned trusted key outside the workspace.
 */

const FIXTURE = resolve(process.cwd(), "data", "robots", "receipts", "robot_episode_v1.fixture.json");
const TAMPERED = resolve(process.cwd(), "data", "robots", "receipts", "robot_episode_v1.tampered.json");
const FIXTURE_PUBKEY = "2d46d5d492b117417419baad45c26696e52c0fba964b7aba7e705a5211fc85d0";

function captureOutput(): { out: () => string; err: () => string } {
  const out: string[] = [];
  const err: string[] = [];
  vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown) => {
    out.push(String(chunk));
    return true;
  }) as typeof process.stdout.write);
  vi.spyOn(process.stderr, "write").mockImplementation(((chunk: unknown) => {
    err.push(String(chunk));
    return true;
  }) as typeof process.stderr.write);
  return { out: () => out.join(""), err: () => err.join("") };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("dirgha robot verify-receipt", () => {
  it("verifies the checked-in signed fixture offline", () => {
    const output = captureOutput();
    const code = runRobot(["verify-receipt", FIXTURE, "--json"], { cwd: process.cwd() });
    expect(code).toBe(0);
    const parsed = JSON.parse(output.out()) as { ok: boolean; episode_id: string; schema: string; summary: { allowed: number } };
    expect(parsed.ok).toBe(true);
    expect(parsed.schema).toBe("dirgha.robot_episode/v1");
    expect(parsed.episode_id).toBe("ep_r04_fixture_001");
    expect(parsed.summary.allowed).toBe(1);
  });

  it("fails the tampered fixture for the named digest reason", () => {
    const output = captureOutput();
    const code = runRobot(["verify-receipt", TAMPERED, "--json"], { cwd: process.cwd() });
    expect(code).toBe(1);
    expect((JSON.parse(output.out()) as { reason: string }).reason).toBe("digest_mismatch");
  });

  it("fails when exactly one action byte is flipped", async () => {
    const dir = await mkdtemp(join(tmpdir(), "dirgha-robot-receipt-flip-"));
    try {
      const raw = await readFile(FIXTURE);
      const text = raw.toString("utf8");
      const index = text.indexOf("0.25");
      expect(index).toBeGreaterThan(-1);
      const flipped = text.slice(0, index) + "0.35" + text.slice(index + 4);
      expect(Buffer.byteLength(flipped) - Buffer.byteLength(text)).toBe(0);
      const path = join(dir, "flipped.json");
      await writeFile(path, flipped, "utf8");
      const output = captureOutput();
      const code = runRobot(["verify-receipt", path, "--json"], { cwd: dir });
      expect(code).toBe(1);
      expect((JSON.parse(output.out()) as { reason: string }).reason).toBe("digest_mismatch");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("refuses a trusted key path inside the workspace by name", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "dirgha-robot-receipt-ws-"));
    try {
      const fixture = await readFile(FIXTURE);
      const receiptPath = join(workspace, "receipt.json");
      await writeFile(receiptPath, fixture);
      const insideKey = join(workspace, "trusted.pub");
      await writeFile(insideKey, FIXTURE_PUBKEY, "utf8");
      const output = captureOutput();
      const code = runRobot(["verify-receipt", receiptPath, "--public-key", insideKey, "--json"], { cwd: workspace });
      expect(code).toBe(1);
      expect((JSON.parse(output.out()) as { reason: string }).reason).toBe("trusted_key_inside_workspace");
    } finally {
      await rm(workspace, { recursive: true, force: true });
    }
  });

  it("accepts a trusted key outside the workspace that matches the embedded key", async () => {
    const outside = await mkdtemp(join(tmpdir(), "dirgha-robot-receipt-key-"));
    try {
      const keyPath = join(outside, "trusted.pub");
      await writeFile(keyPath, FIXTURE_PUBKEY, "utf8");
      const output = captureOutput();
      const code = runRobot(["verify-receipt", FIXTURE, "--public-key", keyPath, "--json"], { cwd: process.cwd() });
      expect(code).toBe(0);
      const parsed = JSON.parse(output.out()) as { ok: boolean; trusted_key: boolean };
      expect(parsed.ok).toBe(true);
      expect(parsed.trusted_key).toBe(true);
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });

  it("rejects a trusted key that does not match the embedded key", async () => {
    const outside = await mkdtemp(join(tmpdir(), "dirgha-robot-receipt-other-"));
    try {
      const keyPath = join(outside, "other.pub");
      await writeFile(keyPath, "11".repeat(32), "utf8");
      const output = captureOutput();
      const code = runRobot(["verify-receipt", FIXTURE, "--public-key", keyPath, "--json"], { cwd: process.cwd() });
      expect(code).toBe(1);
      expect((JSON.parse(output.out()) as { reason: string }).reason).toBe("trusted_key_mismatch");
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });

  it("accepts chunk_horizon up to 128 and refuses 129 as malformed", async () => {
    const dir = await mkdtemp(join(tmpdir(), "dirgha-robot-receipt-horizon-"));
    try {
      const base = JSON.parse(await readFile(FIXTURE, "utf8")) as Record<string, unknown>;
      for (const [horizon, reason] of [[64, "digest_mismatch"], [100, "digest_mismatch"], [128, "digest_mismatch"], [129, "receipt_malformed"]] as const) {
        const path = join(dir, `horizon-${horizon}.json`);
        await writeFile(path, JSON.stringify({ ...base, chunk_horizon: horizon }), "utf8");
        const output = captureOutput();
        expect(runRobot(["verify-receipt", path, "--json"], { cwd: dir })).toBe(1);
        expect((JSON.parse(output.out()) as { reason: string }).reason).toBe(reason);
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("requires a receipt path", () => {
    const output = captureOutput();
    const code = runRobot(["verify-receipt"], { cwd: process.cwd() });
    expect(code).toBe(2);
    expect(output.err()).toContain("<receipt.json> is required");
  });
});
