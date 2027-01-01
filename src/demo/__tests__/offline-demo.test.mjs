import { describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..", "..", "..");
const cliPath = join(repoRoot, "bin", "dirgha.mjs");

/**
 * The digest is a contract with docs/demo.md: if a fixture, a policy pin or a
 * receipt entry changes, this test fails until the documented digest is
 * updated. That is intentional - the docs promise a stranger they can compare.
 */
const EXPECTED_DIGEST = "f67df0db4514b63461174a89d2b752f88f8dd239bbc97fac9fc7894720db860f";
const EXPECTED_CHAIN_HEAD = "5ce4bb7a263c8ebf0ba3ec19fbd8c330ee3a31e622fd9aa35bf06a08127402fb";

function runDemo(args, env = {}) {
  const result = spawnSync(process.execPath, [cliPath, "demo", ...args], {
    encoding: "utf8",
    cwd: repoRoot,
    timeout: 60_000,
    env: { ...process.env, NO_COLOR: "1", ...env },
  });
  return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

describe("offline demo", () => {
  it("runs from a bare checkout with one command and exits 0", () => {
    const { status, stdout, stderr } = runDemo([]);
    expect(stderr).toBe("");
    expect(status).toBe(0);
    expect(stdout).toContain("RESULT PASS  7/7 checks");
    expect(stdout).toContain(`receipt digest sha256:${EXPECTED_DIGEST}`);
    expect(stdout).toContain(`chain head ${EXPECTED_CHAIN_HEAD.slice(0, 16)}`);
    // Deterministic output may not leak the machine it ran on.
    expect(stdout).not.toContain(repoRoot);
    expect(stdout).not.toMatch(/[A-Za-z]:[\\/]/);
    expect(stdout).not.toMatch(/\b(?:localhost|127\.0\.0\.1)\b/);
  });

  it("prints exactly the output block documented in docs/demo.md", () => {
    const doc = readFileSync(join(repoRoot, "docs", "demo.md"), "utf8");
    const block = doc.match(/```text\n([\s\S]*?)\n```/)?.[1] ?? "";
    expect(block).toContain("RESULT PASS  7/7 checks");
    const { status, stdout } = runDemo([]);
    expect(status).toBe(0);
    expect(stdout.trimEnd()).toBe(block.trimEnd());
  });

  it("runs from a copied tree with no dist/, no node_modules/ and no install", () => {
    const dir = mkdtempSync(join(tmpdir(), "dirgha-demo-clean-"));
    try {
      // The exact files the package ships for the demo, nothing else.
      mkdirSync(join(dir, "bin"), { recursive: true });
      mkdirSync(join(dir, "src", "demo"), { recursive: true });
      mkdirSync(join(dir, "extensions", "firefox-mv3"), { recursive: true });
      cpSync(join(repoRoot, "bin", "dirgha.mjs"), join(dir, "bin", "dirgha.mjs"));
      cpSync(join(repoRoot, "package.json"), join(dir, "package.json"));
      cpSync(join(repoRoot, "src", "demo", "offline-demo.mjs"), join(dir, "src", "demo", "offline-demo.mjs"));
      cpSync(join(repoRoot, "demo"), join(dir, "demo"), { recursive: true });
      cpSync(
        join(repoRoot, "extensions", "firefox-mv3", "lokahi_gate.wasm"),
        join(dir, "extensions", "firefox-mv3", "lokahi_gate.wasm"),
      );
      expect(existsSync(join(dir, "node_modules"))).toBe(false);
      expect(existsSync(join(dir, "dist"))).toBe(false);

      const result = spawnSync(process.execPath, [join(dir, "bin", "dirgha.mjs"), "demo"], {
        encoding: "utf8",
        cwd: dir,
        timeout: 60_000,
        env: { ...process.env, NO_COLOR: "1" },
      });
      expect(result.status).toBe(0);
      expect(result.stdout).toContain("RESULT PASS  7/7 checks");
      expect(result.stdout).toContain(`receipt digest sha256:${EXPECTED_DIGEST}`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("prints byte-identical output on two runs", () => {
    const first = runDemo([]);
    const second = runDemo([]);
    expect(first.status).toBe(0);
    expect(second.status).toBe(0);
    expect(second.stdout).toBe(first.stdout);
  });

  it("writes a receipt, verifies it and fails a tampered copy for the expected reason", () => {
    const outDir = mkdtempSync(join(tmpdir(), "dirgha-demo-test-"));
    try {
      const { status, stdout } = runDemo(["--json", `--out=${outDir}`]);
      expect(status).toBe(0);
      const result = JSON.parse(stdout);

      expect(result.status).toBe("PASS");
      expect(result.receipt.digest).toBe(EXPECTED_DIGEST);
      expect(result.receipt.entryCount).toBe(7);
      expect(result.verification.valid).toBe(true);
      expect(result.verification.chainValid).toBe(true);
      expect(result.verification.signatureValid).toBe(true);
      expect(result.verification.pinnedKeyValid).toBe(true);
      expect(result.pinnedKey.matches).toBe(true);
      // The tool loop really ran: allowed fs_read executed and wrote its
      // output back; the refused shell call was not executed.
      expect(result.toolLoop.find((s) => s.tool === "fs_read")?.executed).toBe(true);
      expect(result.toolLoop.find((s) => s.tool === "fs_write")?.executed).toBe(true);
      expect(result.toolLoop.find((s) => s.tool === "shell")?.executed).toBe(false);
      expect(result.actions.control.verdict).toBe("ALLOW");
      expect(result.actions.proposed.verdict).toBe("REFUSE");

      // The tamper step is the point: an edited copy must break the chain, and
      // a fully re-hashed copy must still fail the Ed25519 head signature.
      expect(result.tamper.edited.valid).toBe(false);
      expect(result.tamper.edited.reason).toBe("chain_broken_at_entry_6");
      expect(result.tamper.rehashed.valid).toBe(false);
      expect(result.tamper.rehashed.chainValid).toBe(true);
      expect(result.tamper.rehashed.reason).toBe("signature_invalid:ed25519_verification_failed");

      for (const file of ["receipt.json", "receipt.pub.pem", "receipt.tampered.json", "receipt.rehashed.json", "tool-output.txt"]) {
        expect(existsSync(join(outDir, file))).toBe(true);
      }
      // The written receipt is the verified one, not a second object.
      const onDisk = JSON.parse(readFileSync(join(outDir, "receipt.json"), "utf8"));
      expect(onDisk.chainHead).toBe(EXPECTED_CHAIN_HEAD);
      expect(onDisk.signature).toMatch(/^ed25519:/);
      expect(onDisk.createdAt).toBeUndefined();
      expect(JSON.stringify(onDisk)).not.toContain(repoRoot);
    } finally {
      rmSync(outDir, { recursive: true, force: true });
    }
  });

  it("exits 2 on a usage error and 0 on --help", () => {
    const bad = runDemo(["--bogus"]);
    expect(bad.status).toBe(2);
    expect(bad.stderr).toContain("unknown option: --bogus");
    expect(bad.stderr).toContain("Exit codes: 0 every step passed, 1 a step failed, 2 usage error.");

    const help = runDemo(["--help"]);
    expect(help.status).toBe(0);
    expect(help.stdout).toContain("Usage: dirgha demo");
  });

  it("exits 1, never 0, when it cannot run its own gate", () => {
    const dir = mkdtempSync(join(tmpdir(), "dirgha-demo-gate-"));
    try {
      const brokenGate = join(dir, "not-the-pinned-gate.wasm");
      writeFileSync(brokenGate, "not a wasm module\n");
      const { status, stdout } = runDemo([], { DIRGHA_DEMO_GATE_PATH: brokenGate });
      expect(status).toBe(1);
      expect(stdout).toContain("RESULT FAIL");
      expect(stdout).toContain("MISMATCH");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("makes no network call (asserted at the socket, DNS, HTTP and fetch layer)", () => {
    const dir = mkdtempSync(join(tmpdir(), "dirgha-demo-net-"));
    try {
      const log = join(dir, "net.log");
      const ready = join(dir, "net.ready");
      const guard = pathToFileURL(join(here, "net-guard.mjs")).href;
      const result = spawnSync(process.execPath, ["--import", guard, cliPath, "demo"], {
        encoding: "utf8",
        cwd: repoRoot,
        timeout: 60_000,
        env: { ...process.env, NO_COLOR: "1", DIRGHA_DEMO_NET_LOG: log, DIRGHA_DEMO_NET_READY: ready },
      });
      expect(result.status, result.stderr ?? "").toBe(0);
      expect(result.stdout).toContain("RESULT PASS");
      // The guard was actually installed, and nothing touched it.
      expect(readFileSync(ready, "utf8")).toBe("installed\n");
      expect(readFileSync(log, "utf8")).toBe("");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
