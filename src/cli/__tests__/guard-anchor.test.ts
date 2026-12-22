/**
 * `dirgha guard pin-head --anchor` / `anchor-head` / `verify-anchor` CLI
 * contract: exit codes 0/1/2, PASS/FAIL output, idempotent anchoring and a
 * rollback of log + pin detected while the anchor survives.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { guardSubcommand } from "../subcommands/guard.js";
import { createGuard, createGuardDecisionLog, type GuardCall } from "../../safety/guard/index.js";
import {
  TrustStore,
  publicKeyRawBytes,
  toPrivateKeyObject,
  toPublicKeyObject,
} from "../../receipts/index.js";

const tempDirs: string[] = [];
function makeTempDir(prefix = "dirgha-guard-anchor-cli-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

const KEY_ID = "guard-anchor-cli-2026";
const seed = Buffer.alloc(32, 0x3c);
const publicKey = toPublicKeyObject(toPrivateKeyObject(seed));

function receiptsTrustStore(dir: string): string {
  const store = new TrustStore();
  store.addKey(KEY_ID, publicKeyRawBytes(publicKey));
  const path = join(dir, "receipts-trust-store.json");
  writeFileSync(path, JSON.stringify(store.toDict()));
  return path;
}

function identityDir(withKey: boolean): string {
  const dir = makeTempDir("identity-");
  mkdirSync(dir, { recursive: true });
  if (withKey) {
    writeFileSync(
      join(dir, "private-keys.json"),
      JSON.stringify({
        schema: "dirgha.identity.private-keys/v1",
        keys: { [KEY_ID]: { private_key: seed.toString("base64"), created_at: "2026-12-22T00:00:00.000Z" } },
      }),
    );
  }
  return dir;
}

let out: string[] = [];
let err: string[] = [];
let prevIdentity: string | undefined;

beforeEach(() => {
  out = [];
  err = [];
  prevIdentity = process.env.DIRGHA_IDENTITY_DIR;
  vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
    out.push(String(chunk));
    return true;
  });
  vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
    err.push(String(chunk));
    return true;
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  if (prevIdentity === undefined) delete process.env.DIRGHA_IDENTITY_DIR;
  else process.env.DIRGHA_IDENTITY_DIR = prevIdentity;
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

const ALLOW: GuardCall = { tool: "fs_read", action: "read", target: "src/index.ts" };
const DENY: GuardCall = { tool: "fs_write", action: "write", target: "../escape.txt" };

async function makeLog(dir: string): Promise<string> {
  const logPath = join(dir, "guard-decisions.jsonl");
  const guard = createGuard({ cwd: dir, homeDir: makeTempDir("home-"), policyVersion: "cli.v1" });
  const log = createGuardDecisionLog({ path: logPath, receipts: { signer: { keyId: KEY_ID, privateKey: seed } } });
  await log.append({ decision: guard.check(ALLOW), call: ALLOW, module: "dirgha-cli" });
  return logPath;
}

function entries(anchorPath: string): Record<string, unknown>[] {
  return readFileSync(anchorPath, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

describe("guard pin-head --anchor", () => {
  it("exits 0, writes the pin and one 0600 anchor entry", async () => {
    const dir = makeTempDir();
    const logPath = await makeLog(dir);
    process.env.DIRGHA_IDENTITY_DIR = identityDir(true);
    const pinPath = join(dir, "pin.head.json");
    const anchorPath = join(dir, "anchors.jsonl");
    const code = await guardSubcommand.run(
      ["pin-head", logPath, `--out=${pinPath}`, "--anchor", `--anchor-path=${anchorPath}`, "--json"],
      { cwd: dir },
    );
    expect(code).toBe(0);
    expect(existsSync(anchorPath)).toBe(true);
    expect(entries(anchorPath)).toHaveLength(1);
    expect(out.join("")).not.toContain(seed.toString("base64"));
  });

  it("exits 1 and writes no anchor when no signing key exists", async () => {
    const dir = makeTempDir();
    const logPath = await makeLog(dir);
    process.env.DIRGHA_IDENTITY_DIR = identityDir(false);
    const anchorPath = join(dir, "anchors.jsonl");
    const code = await guardSubcommand.run(
      ["pin-head", logPath, "--anchor", `--anchor-path=${anchorPath}`],
      { cwd: dir },
    );
    expect(code).toBe(1);
    expect(existsSync(anchorPath)).toBe(false);
  });

  it("exits 2 for a missing log", async () => {
    const dir = makeTempDir();
    expect(await guardSubcommand.run(["anchor-head", join(dir, "missing.jsonl")], { cwd: dir })).toBe(2);
  });
});

describe("guard anchor-head / verify-anchor", () => {
  it("is idempotent for the same head and appends after the log extends", async () => {
    const dir = makeTempDir();
    const logPath = await makeLog(dir);
    process.env.DIRGHA_IDENTITY_DIR = identityDir(true);
    const pinPath = join(dir, "pin.head.json");
    const anchorPath = join(dir, "anchors.jsonl");
    expect(
      await guardSubcommand.run(
        ["anchor-head", logPath, `--out=${pinPath}`, `--anchor-path=${anchorPath}`],
        { cwd: dir },
      ),
    ).toBe(0);
    expect(
      await guardSubcommand.run(
        ["anchor-head", logPath, `--out=${pinPath}`, `--anchor-path=${anchorPath}`],
        { cwd: dir },
      ),
    ).toBe(0);
    expect(out.join("")).toContain("UNCHANGED");
    expect(entries(anchorPath)).toHaveLength(1);

    const guard = createGuard({ cwd: dir, homeDir: makeTempDir("home-"), policyVersion: "cli.v1" });
    const log = createGuardDecisionLog({
      path: logPath,
      receipts: { signer: { keyId: KEY_ID, privateKey: seed } },
    });
    await log.append({ decision: guard.check(DENY), call: DENY, module: "dirgha-cli" });
    expect(
      await guardSubcommand.run(
        ["anchor-head", logPath, `--out=${pinPath}`, `--anchor-path=${anchorPath}`],
        { cwd: dir },
      ),
    ).toBe(0);
    expect(entries(anchorPath)).toHaveLength(2);
  });

  it("PASSes when the log extends the anchor, FAILs with rollback when both are restored", async () => {
    const dir = makeTempDir();
    const logPath = await makeLog(dir);
    process.env.DIRGHA_IDENTITY_DIR = identityDir(true);
    const pinPath = join(dir, "pin.head.json");
    const anchorPath = join(dir, "anchors.jsonl");
    await guardSubcommand.run(["anchor-head", logPath, `--out=${pinPath}`, `--anchor-path=${anchorPath}`], { cwd: dir });
    const oldLog = readFileSync(logPath, "utf8");
    const oldPin = readFileSync(pinPath, "utf8");

    const guard = createGuard({ cwd: dir, homeDir: makeTempDir("home-"), policyVersion: "cli.v1" });
    const log = createGuardDecisionLog({ path: logPath, receipts: { signer: { keyId: KEY_ID, privateKey: seed } } });
    await log.append({ decision: guard.check(DENY), call: DENY, module: "dirgha-cli" });
    await guardSubcommand.run(["anchor-head", logPath, `--out=${pinPath}`, `--anchor-path=${anchorPath}`], { cwd: dir });

    const trust = receiptsTrustStore(dir);
    expect(
      await guardSubcommand.run(
        ["verify-anchor", logPath, pinPath, `--anchor-path=${anchorPath}`, `--trust-store=${trust}`],
        { cwd: dir },
      ),
    ).toBe(0);
    expect(out.join("")).toContain("PASS");

    writeFileSync(logPath, oldLog);
    writeFileSync(pinPath, oldPin);
    out = [];
    expect(
      await guardSubcommand.run(
        ["verify-anchor", logPath, pinPath, `--anchor-path=${anchorPath}`, `--trust-store=${trust}`],
        { cwd: dir },
      ),
    ).toBe(1);
    expect(out.join("")).toContain("FAIL");
    expect(out.join("")).toContain("rollback detected");
  });

  it("exits 1 for a tampered anchor and 2 for a missing registry", async () => {
    const dir = makeTempDir();
    const logPath = await makeLog(dir);
    process.env.DIRGHA_IDENTITY_DIR = identityDir(true);
    const pinPath = join(dir, "pin.head.json");
    const anchorPath = join(dir, "anchors.jsonl");
    await guardSubcommand.run(["anchor-head", logPath, `--out=${pinPath}`, `--anchor-path=${anchorPath}`], { cwd: dir });
    const trust = receiptsTrustStore(dir);

    const broken = entries(anchorPath);
    broken[0]!.count = 42;
    writeFileSync(anchorPath, `${broken.map((e) => JSON.stringify(e)).join("\n")}\n`);
    expect(
      await guardSubcommand.run(
        ["verify-anchor", logPath, pinPath, `--anchor-path=${anchorPath}`, `--trust-store=${trust}`],
        { cwd: dir },
      ),
    ).toBe(1);

    expect(
      await guardSubcommand.run(
        ["verify-anchor", logPath, pinPath, `--anchor-path=${join(dir, "nope.jsonl")}`, `--trust-store=${trust}`],
        { cwd: dir },
      ),
    ).toBe(2);
  });
});
