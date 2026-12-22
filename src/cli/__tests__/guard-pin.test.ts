/**
 * `dirgha guard pin-head` / `guard verify-head` / `guard check --wasm-gate`
 * CLI contract: exit codes 0/1/2, PASS/FAIL output, no secrets printed, and a
 * WASM gate check that writes a receipt which verifies offline.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { guardSubcommand } from "../subcommands/guard.js";
import {
  createGuard,
  createGuardDecisionLog,
  verifyDecisionLogFile,
  type GuardCall,
} from "../../safety/guard/index.js";
import {
  TrustStore,
  publicKeyRawBytes,
  toPrivateKeyObject,
  toPublicKeyObject,
} from "../../receipts/index.js";

const tempDirs: string[] = [];
function makeTempDir(prefix = "dirgha-guard-cli-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

const KEY_ID = "guard-cli-test-2026";
const seed = Buffer.alloc(32, 0x6b);
const publicKey = toPublicKeyObject(toPrivateKeyObject(seed));

function receiptsTrustStore(dir: string): { path: string } {
  const store = new TrustStore();
  store.addKey(KEY_ID, publicKeyRawBytes(publicKey));
  const path = join(dir, "receipts-trust-store.json");
  writeFileSync(path, JSON.stringify(store.toDict()));
  return { path };
}

function identityDir(withKey: boolean): string {
  const dir = makeTempDir("identity-");
  mkdirSync(dir, { recursive: true });
  if (withKey) {
    writeFileSync(
      join(dir, "private-keys.json"),
      JSON.stringify({
        schema: "dirgha.identity.private-keys/v1",
        keys: {
          [KEY_ID]: {
            private_key: seed.toString("base64"),
            created_at: "2026-12-22T00:00:00.000Z",
          },
        },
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
  const log = createGuardDecisionLog({
    path: logPath,
    receipts: { signer: { keyId: KEY_ID, privateKey: seed } },
  });
  await log.append({ decision: guard.check(ALLOW), call: ALLOW, module: "dirgha-cli" });
  await log.append({ decision: guard.check(DENY), call: DENY, module: "dirgha-cli" });
  return logPath;
}

describe("guard pin-head", () => {
  it("exits 1 and writes nothing when no signing key exists", async () => {
    const dir = makeTempDir();
    const logPath = await makeLog(dir);
    process.env.DIRGHA_IDENTITY_DIR = identityDir(false);
    const outPath = join(dir, "pin.head.json");
    const code = await guardSubcommand.run(
      ["pin-head", logPath, `--out=${outPath}`],
      { cwd: dir },
    );
    expect(code).toBe(1);
    expect(existsSync(outPath)).toBe(false);
    expect(err.join("")).toMatch(/No local Dirgha ID signing key|no local/i);
    expect(err.join("")).not.toContain(seed.toString("base64"));
  });

  it("exits 0 and writes a pin that verifies with a trust store", async () => {
    const dir = makeTempDir();
    const logPath = await makeLog(dir);
    process.env.DIRGHA_IDENTITY_DIR = identityDir(true);
    const outPath = join(dir, "pin.head.json");
    const code = await guardSubcommand.run(
      ["pin-head", logPath, `--out=${outPath}`, "--json"],
      { cwd: dir },
    );
    expect(code).toBe(0);
    expect(existsSync(outPath)).toBe(true);
    const pin = JSON.parse(readFileSync(outPath, "utf8")) as Record<string, unknown>;
    expect(pin.schema).toBe("dirgha.guard.decision-log.head.v1");
    expect(pin.count).toBe(2);
    expect(out.join("")).not.toContain(seed.toString("base64"));
  });

  it("exits 2 for a missing log", async () => {
    const dir = makeTempDir();
    expect(
      await guardSubcommand.run(["pin-head", join(dir, "missing.jsonl")], { cwd: dir }),
    ).toBe(2);
  });
});

describe("guard verify-head", () => {
  it("exits 0 with PASS for a valid pin bound to its log", async () => {
    const dir = makeTempDir();
    const logPath = await makeLog(dir);
    process.env.DIRGHA_IDENTITY_DIR = identityDir(true);
    const pinPath = join(dir, "pin.head.json");
    expect(
      await guardSubcommand.run(["pin-head", logPath, `--out=${pinPath}`], { cwd: dir }),
    ).toBe(0);
    const trust = receiptsTrustStore(dir);
    const code = await guardSubcommand.run(
      ["verify-head", pinPath, `--log=${logPath}`, `--trust-store=${trust.path}`],
      { cwd: dir },
    );
    expect(code).toBe(0);
    expect(out.join("")).toContain("PASS");
    expect(out.join("")).toContain("bound to log");
  });

  it("exits 1 with FAIL for a tampered pin", async () => {
    const dir = makeTempDir();
    const logPath = await makeLog(dir);
    process.env.DIRGHA_IDENTITY_DIR = identityDir(true);
    const pinPath = join(dir, "pin.head.json");
    await guardSubcommand.run(["pin-head", logPath, `--out=${pinPath}`], { cwd: dir });
    const pin = JSON.parse(readFileSync(pinPath, "utf8")) as Record<string, unknown>;
    pin.head = "0".repeat(64);
    writeFileSync(pinPath, JSON.stringify(pin));
    const trust = receiptsTrustStore(dir);
    const code = await guardSubcommand.run(
      ["verify-head", pinPath, `--log=${logPath}`, `--trust-store=${trust.path}`],
      { cwd: dir },
    );
    expect(code).toBe(1);
    expect(out.join("")).toContain("FAIL");
  });

  it("exits 1 without trust material (fail closed)", async () => {
    const dir = makeTempDir();
    const logPath = await makeLog(dir);
    process.env.DIRGHA_IDENTITY_DIR = identityDir(true);
    const pinPath = join(dir, "pin.head.json");
    await guardSubcommand.run(["pin-head", logPath, `--out=${pinPath}`], { cwd: dir });
    process.env.DIRGHA_IDENTITY_DIR = identityDir(false);
    const code = await guardSubcommand.run(["verify-head", pinPath], { cwd: dir });
    expect(code).toBe(1);
  });

  it("exits 2 for an unreadable pin", async () => {
    const dir = makeTempDir();
    expect(
      await guardSubcommand.run(["verify-head", join(dir, "nope.json")], { cwd: dir }),
    ).toBe(2);
  });
});

describe("guard check --wasm-gate", () => {
  it("receipts the real WASM gate verdict and the receipt verifies offline", async () => {
    const dir = makeTempDir();
    const logPath = join(dir, "guard-decisions.jsonl");
    process.env.DIRGHA_IDENTITY_DIR = identityDir(true);
    const code = await guardSubcommand.run(
      ["check", "--tool=fs_read", "--action=read", "--target=read:src/a.ts", `--log=${logPath}`, "--wasm-gate"],
      { cwd: dir },
    );
    expect(code).toBe(0);
    const record = JSON.parse(readFileSync(logPath, "utf8").trim()) as Record<string, unknown>;
    expect(record.effect).toBe("allow");
    expect(record.module).toBe("lokahi-gate-wasm");
    const receipt = record.receipt as Record<string, unknown>;
    expect(receipt.kind).toBe("guard.decision");
    const trust = receiptsTrustStore(dir);
    const store = TrustStore.fromJSON(readFileSync(trust.path, "utf8"));
    expect(
      verifyDecisionLogFile(logPath, { keyResolver: store.resolver() }),
    ).toMatchObject({ valid: true, count: 1 });
  });

  it("denies through the real gate with a receipted deny", async () => {
    const dir = makeTempDir();
    const logPath = join(dir, "guard-decisions.jsonl");
    process.env.DIRGHA_IDENTITY_DIR = identityDir(true);
    const code = await guardSubcommand.run(
      ["check", "--tool=shell", "--action=exec", "--target=rm -rf /", `--log=${logPath}`, "--wasm-gate"],
      { cwd: dir },
    );
    expect(code).toBe(1);
    const record = JSON.parse(readFileSync(logPath, "utf8").trim()) as Record<string, unknown>;
    expect(record.effect).toBe("deny");
    expect(record.ruleIds).toEqual(["lokahi_gate_denied"]);
  });
});

describe("guard check --runtime", () => {
  it("receipts the runtime permission verdict and the receipt verifies offline", async () => {
    const dir = makeTempDir();
    const logPath = join(dir, "guard-decisions.jsonl");
    process.env.DIRGHA_IDENTITY_DIR = identityDir(true);
    const code = await guardSubcommand.run(
      ["check", "--tool=fs_read", "--action=read", "--target=src/a.ts", `--log=${logPath}`, "--runtime"],
      { cwd: dir },
    );
    expect(code).toBe(0);
    const record = JSON.parse(readFileSync(logPath, "utf8").trim()) as Record<string, unknown>;
    expect(record.effect).toBe("allow");
    expect(record.module).toBe("lokahi-runtime");
    const receipt = record.receipt as Record<string, unknown>;
    expect(receipt.kind).toBe("guard.decision");
    const trust = receiptsTrustStore(dir);
    const store = TrustStore.fromJSON(readFileSync(trust.path, "utf8"));
    expect(
      verifyDecisionLogFile(logPath, { keyResolver: store.resolver() }),
    ).toMatchObject({ valid: true, count: 1 });
  });

  it("exits 1 with a receipted ask for an approval-requiring write", async () => {
    const dir = makeTempDir();
    const logPath = join(dir, "guard-decisions.jsonl");
    process.env.DIRGHA_IDENTITY_DIR = identityDir(true);
    const code = await guardSubcommand.run(
      ["check", "--tool=fs_write", "--action=write", "--target=src/a.ts", `--log=${logPath}`, "--runtime"],
      { cwd: dir },
    );
    expect(code).toBe(1);
    const record = JSON.parse(readFileSync(logPath, "utf8").trim()) as Record<string, unknown>;
    expect(record.effect).toBe("ask");
    expect(record.module).toBe("lokahi-runtime");
    expect((record.receipt as Record<string, unknown>).kind).toBe("guard.decision");
  });

  it("refuses to combine --runtime with --wasm-gate", async () => {
    const dir = makeTempDir();
    const code = await guardSubcommand.run(
      ["check", "--tool=fs_read", "--action=read", "--target=src/a.ts", "--runtime", "--wasm-gate"],
      { cwd: dir },
    );
    expect(code).toBe(2);
    expect(err.join("")).toContain("Choose one engine");
  });

  it("refuses an action the runtime permission seam cannot represent", async () => {
    const dir = makeTempDir();
    const code = await guardSubcommand.run(
      ["check", "--tool=pay", "--action=spend", "--target=acme", "--runtime"],
      { cwd: dir },
    );
    expect(code).toBe(2);
    expect(err.join("")).toContain("--runtime supports actions");
  });
});
