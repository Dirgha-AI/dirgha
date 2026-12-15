import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync, spawn } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { once } from "node:events";
import {
  classifyToolCall,
  evaluateInterceptedToolCall,
  getOrCreateAuditKeyPair,
  getOrCreatePolicyEngine,
  logActivity,
  verifyGatewayAuditLedger,
  type S2LedgerEntry,
} from "../interceptor.js";
import {
  restrictDirectoryPermissionsSync,
  restrictFilePermissionsSync,
  restrictPrivatePathsSync,
  windowsPowerShellModulePath,
  writePrivateFileSync,
} from "../../utils/fs.js";
import {
  WINDOWS_DACL_WRITABLE,
  windowsAuditHandleSourceForHost,
  windowsTestRunnerSource,
} from "../../test-support/windows-capabilities.js";

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    openSync: vi.fn(actual.openSync),
    readFileSync: vi.fn(actual.readFileSync),
    unlinkSync: vi.fn(actual.unlinkSync),
    writeFileSync: vi.fn(actual.writeFileSync),
    writeSync: vi.fn(actual.writeSync),
    linkSync: vi.fn(actual.linkSync),
  };
});

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return {
    ...actual,
    execFileSync: vi.fn((...args: Parameters<typeof actual.execFileSync>) => actual.execFileSync(...args)),
  };
});

vi.mock("../../utils/fs.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../utils/fs.js")>();
  return {
    ...actual,
    restrictDirectoryPermissionsSync: vi.fn(actual.restrictDirectoryPermissionsSync),
    restrictFilePermissionsSync: vi.fn(actual.restrictFilePermissionsSync),
    restrictPrivatePathsSync: vi.fn(actual.restrictPrivatePathsSync),
    writePrivateFileSync: vi.fn(actual.writePrivateFileSync),
  };
});

const tempDirs: string[] = [];
let defaultWritePrivateFileSync: typeof writePrivateFileSync;
const originalTrustedKey = process.env.DIRGHA_AUDIT_TRUSTED_PUBLIC_KEY;
vi.setConfig({ testTimeout: 300_000, hookTimeout: 300_000 });

/**
 * The interceptor canonicalizes every audit path with `fs.realpathSync.native`.
 * On Windows that expands 8.3 short temp paths (e.g. `PROGRA~1` -> `Program
 * Files`). Mirror the canonicalization here so fault-injection mocks that
 * compare paths by string equality target the same paths the code uses.
 */
function auditHome(): string {
  return fs.realpathSync.native(os.homedir());
}

function makeWorkspace(): string {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "dirgha-audit-ledger-"));
  const canonical = fs.realpathSync.native(cwd);
  tempDirs.push(canonical);
  return canonical;
}

async function yieldAuditWorker(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve));
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
}

async function append(cwd: string, reason = "test"): Promise<S2LedgerEntry> {
  await yieldAuditWorker();
  const entry = logActivity({ tool: "fs_read", action: "read", target: "README.md", verdict: "ALLOW", reason }, cwd);
  await yieldAuditWorker();
  return entry;
}

function ledgerPath(cwd: string): string {
  return path.join(cwd, "data", "gateway_audit.jsonl");
}

function workspaceId(cwd: string): string {
  const idPath = path.join(cwd, "data", "keys", "audit_workspace_id");
  return fs.existsSync(idPath)
    ? fs.readFileSync(idPath, "utf8")
    : crypto.createHash("sha256").update(fs.realpathSync.native(cwd)).digest("hex");
}

function tipPath(cwd: string): string {
  return path.join(auditHome(), ".dirgha", "audit-trust", `${workspaceId(cwd)}.tip`);
}

function highwaterPath(cwd: string): string {
  return path.join(auditHome(), ".dirgha", "audit-trust", `${workspaceId(cwd)}.highwater`);
}

function intentPath(cwd: string): string {
  return path.join(cwd, "data", "gateway_audit.intent");
}

function currentAuditLock(pid: number, start: string, token = "a".repeat(32)): string {
  return `dirgha-gateway-audit-lock-v1\n${pid}\n${Buffer.from(start).toString("base64")}\n${token}\n`;
}

interface AuditAppendIntent {
  version: 1;
  workspaceId: string;
  workspace: string;
  publicKeyHex: string;
  baseTip: { hashVersion: 2; index: number; hash: string; ed25519_sig_hex: string } | null;
  record: S2LedgerEntry;
  recordTip: { hashVersion: 2; index: number; hash: string; ed25519_sig_hex: string };
  ed25519_sig_hex: string;
}

function signAuditAppendIntent(
  intent: Omit<AuditAppendIntent, "ed25519_sig_hex">,
  privateKey: crypto.KeyObject,
): AuditAppendIntent {
  return {
    ...intent,
    ed25519_sig_hex: crypto.sign(null, Buffer.from(JSON.stringify([
      "dirgha-gateway-audit-append-intent-v1",
      intent.version,
      intent.workspaceId,
      intent.workspace,
      intent.publicKeyHex,
      intent.baseTip,
      intent.record,
      intent.recordTip,
    ])), privateKey).toString("hex"),
  };
}

async function restoreAuditFaultMocks(): Promise<void> {
  const actualFs = await vi.importActual<typeof import("node:fs")>("node:fs");
  vi.mocked(fs.openSync).mockImplementation(actualFs.openSync);
  vi.mocked(fs.readFileSync).mockImplementation(actualFs.readFileSync);
  vi.mocked(fs.unlinkSync).mockImplementation(actualFs.unlinkSync);
  vi.mocked(fs.writeFileSync).mockImplementation(((file: fs.PathOrFileDescriptor, data: unknown, options?: unknown) => {
    const portableData = !WINDOWS_DACL_WRITABLE &&
      typeof file === "string" &&
      path.basename(file).toLowerCase() === "dirghaaudithandle.cs" &&
      typeof data === "string"
      ? windowsAuditHandleSourceForHost(data)
      : data;
    return Reflect.apply(actualFs.writeFileSync, fs, [file, portableData, options]);
  }) as typeof fs.writeFileSync);
  vi.mocked(fs.writeSync).mockImplementation(actualFs.writeSync);
  vi.mocked(fs.linkSync).mockImplementation(actualFs.linkSync);
  const actualUtils = await vi.importActual<typeof import("../../utils/fs.js")>("../../utils/fs.js");
  const noop = (): void => {};
  vi.mocked(restrictDirectoryPermissionsSync).mockImplementation(
    WINDOWS_DACL_WRITABLE ? actualUtils.restrictDirectoryPermissionsSync : noop,
  );
  vi.mocked(restrictFilePermissionsSync).mockImplementation(
    WINDOWS_DACL_WRITABLE ? actualUtils.restrictFilePermissionsSync : noop,
  );
  vi.mocked(restrictPrivatePathsSync).mockImplementation(
    WINDOWS_DACL_WRITABLE ? actualUtils.restrictPrivatePathsSync : noop,
  );
  defaultWritePrivateFileSync = WINDOWS_DACL_WRITABLE
    ? actualUtils.writePrivateFileSync
    : ((file: fs.PathOrFileDescriptor, contents: string) => {
        fs.writeFileSync(file, contents, { mode: 0o600 });
      }) as typeof writePrivateFileSync;
  vi.mocked(writePrivateFileSync).mockImplementation(defaultWritePrivateFileSync);
  const actualChild = await vi.importActual<typeof import("node:child_process")>("node:child_process");
  vi.mocked(execFileSync).mockImplementation(actualChild.execFileSync);
}

function signingKeyPath(cwd: string): string {
  return path.join(auditHome(), ".dirgha", "audit-keys", `${workspaceId(cwd)}.key`);
}

function workspaceBindingPath(cwd: string): string {
  return path.join(auditHome(), ".dirgha", "audit-workspaces", `${workspaceId(cwd)}.path`);
}

beforeEach(async () => {
  await restoreAuditFaultMocks();
  delete process.env.DIRGHA_AUDIT_TRUSTED_PUBLIC_KEY;
});

afterEach(async () => {
  await restoreAuditFaultMocks();
  await yieldAuditWorker();
  for (const dir of tempDirs.splice(0)) {
    if (fs.existsSync(dir)) {
      const id = workspaceId(dir);
      for (const file of [
        path.join(auditHome(), ".dirgha", "audit-keys", `${id}.key`),
        path.join(auditHome(), ".dirgha", "audit-trust", `${id}.pub`),
        path.join(auditHome(), ".dirgha", "audit-trust", `${id}.tip`),
        path.join(auditHome(), ".dirgha", "audit-trust", `${id}.highwater`),
        path.join(auditHome(), ".dirgha", "audit-workspaces", `${id}.path`),
      ]) fs.rmSync(file, { recursive: true, force: true });
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
  if (originalTrustedKey === undefined) delete process.env.DIRGHA_AUDIT_TRUSTED_PUBLIC_KEY;
  else process.env.DIRGHA_AUDIT_TRUSTED_PUBLIC_KEY = originalTrustedKey;
});

describe("gateway audit ledger integrity", () => {
  it("appends a verifiable signed chain and removes its writer lock", async () => {
    const cwd = makeWorkspace();
    const first = await append(cwd);
    const second = await append(cwd, "second");
    const key = getOrCreateAuditKeyPair(cwd);

    expect(second.index).toBe(2);
    expect(second.prevHash).toBe(first.hash);
    expect(verifyGatewayAuditLedger(ledgerPath(cwd), key.pubKeyHex)).toEqual({ valid: true, entriesVerified: 2 });
    expect(fs.existsSync(signingKeyPath(cwd))).toBe(true);
    expect(fs.readFileSync(workspaceBindingPath(cwd), "utf8")).toBe(fs.realpathSync.native(cwd));
    expect(workspaceId(cwd)).toMatch(/^[a-f0-9]{64}$/);
    expect(fs.existsSync(path.join(cwd, "data", "keys", "lokahi_ed25519.key"))).toBe(false);
    expect(fs.existsSync(path.join(cwd, "data", "gateway_audit.lock"))).toBe(false);
    expect(JSON.parse(fs.readFileSync(tipPath(cwd), "utf8"))).toEqual({
      hashVersion: 2,
      index: 2,
      hash: second.hash,
      ed25519_sig_hex: expect.stringMatching(/^[a-f0-9]{128}$/),
    });
  });

  it("verifies the canonical ledger through a relative pathname", async () => {
    const cwd = makeWorkspace();
    const first = await append(cwd);
    const relative = path.relative(process.cwd(), ledgerPath(cwd));

    expect(verifyGatewayAuditLedger(relative, first.ed25519_pubkey_hex)).toEqual({
      valid: true,
      entriesVerified: 1,
    });
  }, 120_000);

  it("replaces the committed tip with exact JSON bytes and no temporary artifacts", async () => {
    const cwd = makeWorkspace();
    const first = await append(cwd, "first");
    const firstBytes = fs.readFileSync(tipPath(cwd));
    const second = await append(cwd, "second");
    const secondBytes = fs.readFileSync(tipPath(cwd));

    expect(secondBytes).not.toEqual(firstBytes);
    for (const [raw, entry] of [[firstBytes, first], [secondBytes, second]] as const) {
      const text = raw.toString("utf8");
      const parsed = JSON.parse(text) as { index: number; hash: string };
      expect(text).toBe(JSON.stringify(parsed));
      expect(text.endsWith("\n")).toBe(false);
      expect(parsed).toMatchObject({ index: entry.index, hash: entry.hash });
    }
    const id = workspaceId(cwd);
    expect(fs.readdirSync(path.dirname(tipPath(cwd))).sort()).toEqual([
      `${id}.pub`, `${id}.tip`, `${id}.highwater`,
    ].sort());
  }, 120_000);

  it("rejects caller keys and malformed configured trust pins", async () => {
    const cwd = makeWorkspace();
    const key = getOrCreateAuditKeyPair(cwd);
    const alternate = crypto.generateKeyPairSync("ed25519").publicKey
      .export({ format: "der", type: "spki" })
      .subarray(-32)
      .toString("hex");
    process.env.DIRGHA_AUDIT_TRUSTED_PUBLIC_KEY = alternate;

    await expect(append(cwd)).rejects.toThrow(/does not match DIRGHA_AUDIT_TRUSTED_PUBLIC_KEY/);
    expect(verifyGatewayAuditLedger(ledgerPath(cwd), key.pubKeyHex)).toMatchObject({
      valid: false,
      entriesVerified: 0,
      error: expect.stringContaining("does not match DIRGHA_AUDIT_TRUSTED_PUBLIC_KEY"),
    });

    process.env.DIRGHA_AUDIT_TRUSTED_PUBLIC_KEY = "invalid";
    await expect(append(cwd)).rejects.toThrow(/not a valid Ed25519 public key/);
    expect(verifyGatewayAuditLedger(ledgerPath(cwd))).toMatchObject({
      valid: false,
      entriesVerified: 0,
      error: expect.stringContaining("Cannot resolve audit trust key"),
    });
  });

  it("shares policy and audit identity across canonical workspace aliases", async () => {
    const cwd = makeWorkspace();
    const alias = `${path.relative(process.cwd(), cwd)}${path.sep}.`;
    const engine = getOrCreatePolicyEngine(cwd);
    expect(getOrCreatePolicyEngine(alias)).toBe(engine);
    expect(engine.evaluate({
      tool: "write_file",
      action: "write",
      target: "data/keys/lokahi_ed25519.key",
    })).toMatchObject({
      allowed: false,
      reason: expect.stringContaining("audit-credential-protected"),
    });

    const intercepted = evaluateInterceptedToolCall("write_file", {
      path: "data/keys/lokahi_ed25519.key",
    }, alias);
    expect(intercepted.allowed).toBe(false);
    const records = fs.readFileSync(ledgerPath(cwd), "utf8").trim().split("\n")
      .map((line) => JSON.parse(line) as S2LedgerEntry);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ tool: "write_file", verdict: "REFUSE" });
    expect(verifyGatewayAuditLedger(ledgerPath(cwd), getOrCreateAuditKeyPair(cwd).pubKeyHex)).toEqual({
      valid: true,
      entriesVerified: 1,
    });
  });

  it("migrates a legacy workspace private key without changing its public key", async () => {
    const cwd = makeWorkspace();
    const keysDir = path.join(cwd, "data", "keys");
    fs.mkdirSync(keysDir, { recursive: true });
    const seed = crypto.randomBytes(32);
    const privateKey = crypto.createPrivateKey({
      key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), seed]),
      format: "der",
      type: "pkcs8",
    });
    const publicDer = crypto.createPublicKey(privateKey).export({ format: "der", type: "spki" });
    const publicHex = publicDer.subarray(publicDer.length - 32).toString("hex");
    fs.writeFileSync(path.join(keysDir, "lokahi_ed25519.key"), seed.toString("hex"));
    fs.writeFileSync(path.join(keysDir, "lokahi_ed25519.pub"), publicHex);

    const entry = await append(cwd);

    expect(entry.ed25519_pubkey_hex).toBe(publicHex);
    expect(fs.readFileSync(signingKeyPath(cwd), "utf8")).toBe(seed.toString("hex"));
    expect(fs.existsSync(path.join(keysDir, "lokahi_ed25519.key"))).toBe(false);
  });

  it.runIf(WINDOWS_DACL_WRITABLE)("restricts a permissive legacy key and reads it only through a verified handle", async () => {
    const cwd = makeWorkspace();
    const keysDir = path.join(cwd, "data", "keys");
    const legacyKeyPath = path.join(keysDir, "lokahi_ed25519.key");
    fs.mkdirSync(keysDir, { recursive: true });
    const seed = crypto.randomBytes(32);
    fs.writeFileSync(legacyKeyPath, seed.toString("hex"));
    if (process.platform === "win32") {
      const icacls = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "icacls.exe");
      execFileSync(icacls, [legacyKeyPath, "/grant:r", "*S-1-5-32-545:(R)"], { stdio: "ignore" });
      expect(execFileSync(icacls, [legacyKeyPath], { encoding: "utf8" })).toContain("BUILTIN\\Users:");
    } else {
      fs.chmodSync(legacyKeyPath, 0o666);
    }

    const actual = await vi.importActual<typeof import("node:fs")>("node:fs");
    const readMock = vi.mocked(fs.readFileSync);
    readMock.mockImplementation(((file: fs.PathOrFileDescriptor, options?: unknown) => {
      if (file === legacyKeyPath) throw new Error("Legacy audit seed was read by path before verification");
      return Reflect.apply(actual.readFileSync, fs, [file, options]);
    }) as typeof fs.readFileSync);
    try {
      const keyPair = getOrCreateAuditKeyPair(cwd);
      const privateKey = crypto.createPrivateKey({
        key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), seed]),
        format: "der",
        type: "pkcs8",
      });
      const expectedPublic = crypto.createPublicKey(privateKey).export({ format: "der", type: "spki" })
        .subarray(-32).toString("hex");
      expect(keyPair.pubKeyHex).toBe(expectedPublic);
      expect(fs.readFileSync(signingKeyPath(cwd), "utf8")).toBe(seed.toString("hex"));
      expect(fs.existsSync(legacyKeyPath)).toBe(false);
    } finally {
      readMock.mockImplementation(actual.readFileSync);
    }
  }, 120_000);

  it("rejects a tip pathname swapped to a reparse point immediately before handle open", async () => {
    const cwd = makeWorkspace();
    const first = await append(cwd, "first");
    const tip = tipPath(cwd);
    const backup = `${tip}.swap-backup`;
    const target = path.join(cwd, "redirected-tip");
    let swapped = false;
    const swap = (): void => {
      if (swapped) return;
      swapped = true;
      fs.renameSync(tip, backup);
      if (process.platform === "win32") {
        fs.mkdirSync(target);
        fs.symlinkSync(target, tip, "junction");
      } else {
        fs.writeFileSync(target, fs.readFileSync(backup));
        fs.symlinkSync(target, tip, "file");
      }
    };
    const actualFs = await vi.importActual<typeof import("node:fs")>("node:fs");
    const actualChild = await vi.importActual<typeof import("node:child_process")>("node:child_process");
    if (process.platform === "win32") {
      const execMock = vi.mocked(execFileSync);
      execMock.mockImplementation(((file: fs.PathOrFileDescriptor, args?: readonly string[], options?: unknown) => {
        if (args?.[0] === "read" && args[1] === tip) swap();
        return Reflect.apply(actualChild.execFileSync, undefined, [file, args, options]);
      }) as typeof execFileSync);
    } else {
      const openMock = vi.mocked(fs.openSync);
      openMock.mockImplementation(((file: fs.PathOrFileDescriptor, flags?: fs.OpenMode, mode?: fs.Mode) => {
        if (String(file) === tip) swap();
        return actualFs.openSync(file, flags, mode);
      }) as typeof fs.openSync);
    }

    try {
      expect(verifyGatewayAuditLedger(ledgerPath(cwd), first.ed25519_pubkey_hex)).toMatchObject({
        valid: false,
        error: expect.stringMatching(/reparse point|non-reparse|symbolic link/i),
      });
      expect(swapped).toBe(true);
      expect(fs.existsSync(backup)).toBe(true);
    } finally {
      if (process.platform === "win32") {
        // Recursive removal is required for the directory junction; Node leaves
        // the junction target untouched when the link itself is removed.
        fs.rmSync(tip, { recursive: true, force: true });
        if (fs.existsSync(backup)) fs.renameSync(backup, tip);
        fs.rmSync(target, { recursive: true, force: true });
      } else {
        fs.unlinkSync(tip);
        if (fs.existsSync(backup)) fs.renameSync(backup, tip);
        fs.rmSync(target, { force: true });
      }
      await restoreAuditFaultMocks();
      vi.mocked(fs.openSync).mockImplementation(actualFs.openSync);
    }
  }, 120_000);

  it.runIf(process.platform === "win32")("rejects a ledger pathname swapped to a reparse point before handle read", async () => {
    const cwd = makeWorkspace();
    const first = await append(cwd, "first");
    const ledger = ledgerPath(cwd);
    const backup = `${ledger}.swap-backup`;
    const target = path.join(cwd, "redirected-ledger");
    let swapped = false;
    const swap = (): void => {
      if (swapped) return;
      swapped = true;
      fs.renameSync(ledger, backup);
      fs.mkdirSync(target);
      fs.symlinkSync(target, ledger, "junction");
    };
    const actualChild = await vi.importActual<typeof import("node:child_process")>("node:child_process");
    vi.mocked(execFileSync).mockImplementation(((file: fs.PathOrFileDescriptor, args?: readonly string[], options?: unknown) => {
      if (args?.[0] === "read" && args[1] === ledger) swap();
      return Reflect.apply(actualChild.execFileSync, undefined, [file, args, options]);
    }) as typeof execFileSync);

    try {
      expect(verifyGatewayAuditLedger(ledger, first.ed25519_pubkey_hex)).toMatchObject({
        valid: false,
        error: expect.stringMatching(/reparse point|non-reparse|symbolic link/i),
      });
      expect(swapped).toBe(true);
      expect(fs.existsSync(backup)).toBe(true);
    } finally {
      fs.rmSync(ledger, { recursive: true, force: true });
      if (fs.existsSync(backup)) fs.renameSync(backup, ledger);
      fs.rmSync(target, { recursive: true, force: true });
      await restoreAuditFaultMocks();
    }
  }, 180_000);

  it.runIf(process.platform === "win32")("rejects a ledger replaced after its verified handle read", async () => {
    const cwd = makeWorkspace();
    const first = await append(cwd, "first");
    const ledger = ledgerPath(cwd);
    const backup = `${ledger}.post-read-backup`;
    const original = fs.readFileSync(ledger);
    let replaced = false;
    const actualChild = await vi.importActual<typeof import("node:child_process")>("node:child_process");
    vi.mocked(execFileSync).mockImplementation(((file: fs.PathOrFileDescriptor, args?: readonly string[], options?: unknown) => {
      const output = Reflect.apply(actualChild.execFileSync, undefined, [file, args, options]);
      if (!replaced && args?.[0] === "read" && args[1] === ledger) {
        replaced = true;
        fs.renameSync(ledger, backup);
        fs.writeFileSync(ledger, Buffer.from(`${JSON.stringify({ ...first, reason: "replacement" })}\n`));
      }
      return output;
    }) as typeof execFileSync);

    try {
      expect(verifyGatewayAuditLedger(ledger, first.ed25519_pubkey_hex)).toMatchObject({
        valid: false,
        error: expect.stringMatching(/changed/i),
      });
      expect(replaced).toBe(true);
      expect(fs.readFileSync(backup)).toEqual(original);
    } finally {
      fs.rmSync(ledger, { recursive: true, force: true });
      if (fs.existsSync(backup)) fs.renameSync(backup, ledger);
      await restoreAuditFaultMocks();
    }
  }, 180_000);

  it.runIf(process.platform === "win32")("rejects a ledger pathname swapped to a reparse point before append", async () => {
    const cwd = makeWorkspace();
    const first = await append(cwd, "first");
    const ledger = ledgerPath(cwd);
    const backup = `${ledger}.swap-backup`;
    const target = path.join(cwd, "redirected-ledger");
    const tip = fs.readFileSync(tipPath(cwd));
    let swapped = false;
    const swap = (): void => {
      if (swapped) return;
      swapped = true;
      fs.renameSync(ledger, backup);
      fs.mkdirSync(target);
      fs.symlinkSync(target, ledger, "junction");
    };
    const actualChild = await vi.importActual<typeof import("node:child_process")>("node:child_process");
    vi.mocked(execFileSync).mockImplementation(((file: fs.PathOrFileDescriptor, args?: readonly string[], options?: unknown) => {
      if (args?.[0] === "append" && args[1] === ledger) swap();
      return Reflect.apply(actualChild.execFileSync, undefined, [file, args, options]);
    }) as typeof execFileSync);

    try {
      await expect(append(cwd, "must reject reparse append")).rejects.toThrow(/reparse point|non-reparse|symbolic link/i);
      expect(swapped).toBe(true);
      expect(fs.existsSync(backup)).toBe(true);
      expect(fs.existsSync(intentPath(cwd))).toBe(true);
      expect(fs.readFileSync(tipPath(cwd))).toEqual(tip);
    } finally {
      fs.rmSync(ledger, { recursive: true, force: true });
      if (fs.existsSync(backup)) fs.renameSync(backup, ledger);
      fs.rmSync(target, { recursive: true, force: true });
      await restoreAuditFaultMocks();
    }

    const third = await append(cwd, "retry after reparse append");
    expect(third.index).toBe(3);
    expect(fs.existsSync(intentPath(cwd))).toBe(false);
    expect(verifyGatewayAuditLedger(ledger, first.ed25519_pubkey_hex)).toEqual({
      valid: true,
      entriesVerified: 3,
    });
  }, 180_000);

  it("rejects a substituted workspace identity before creating external trust state", async () => {
    const cwd = makeWorkspace();
    const substitutedId = "a".repeat(64);
    const keysDir = path.join(cwd, "data", "keys");
    fs.mkdirSync(keysDir, { recursive: true });
    fs.writeFileSync(path.join(keysDir, "audit_workspace_id"), substitutedId);

    await expect(append(cwd)).rejects.toThrow(/binding/);
    expect(fs.existsSync(path.join(auditHome(), ".dirgha", "audit-keys", `${substitutedId}.key`))).toBe(false);
    expect(fs.existsSync(path.join(auditHome(), ".dirgha", "audit-trust", `${substitutedId}.pub`))).toBe(false);
  });

  it("keeps audit key and trust identities when a workspace moves", async () => {
    const cwd = makeWorkspace();
    const first = await append(cwd);
    const id = workspaceId(cwd);
    const moved = `${cwd}-moved`;
    tempDirs.push(moved);
    fs.renameSync(cwd, moved);

    const second = await append(moved, "after move");

    expect(workspaceId(moved)).toBe(id);
    expect(fs.readFileSync(workspaceBindingPath(moved), "utf8")).toBe(fs.realpathSync.native(moved));
    expect(second.prevHash).toBe(first.hash);
    expect(fs.existsSync(signingKeyPath(moved))).toBe(true);
    expect(verifyGatewayAuditLedger(ledgerPath(moved), getOrCreateAuditKeyPair(moved).pubKeyHex)).toEqual({
      valid: true,
      entriesVerified: 2,
    });
  });

  it("rejects relocation when the workspace public key is missing", async () => {
    const cwd = makeWorkspace();
    await append(cwd);
    const originalPath = fs.realpathSync.native(cwd);
    const moved = `${cwd}-moved`;
    tempDirs.push(moved);
    fs.renameSync(cwd, moved);
    fs.unlinkSync(path.join(moved, "data", "keys", "lokahi_ed25519.pub"));

    await expect(append(moved, "after move without public key")).rejects.toThrow(/public key is missing/);
    expect(fs.existsSync(path.join(moved, "data", "keys", "lokahi_ed25519.pub"))).toBe(false);
    expect(fs.readFileSync(workspaceBindingPath(moved), "utf8")).toBe(originalPath);
  });

  it("rejects a missing or stale committed tip", async () => {
    const cwd = makeWorkspace();
    await append(cwd, "first");
    const firstTip = fs.readFileSync(tipPath(cwd));
    await append(cwd, "second");
    const secondTip = fs.readFileSync(tipPath(cwd));
    const key = getOrCreateAuditKeyPair(cwd).pubKeyHex;

    fs.unlinkSync(tipPath(cwd));
    expect(verifyGatewayAuditLedger(ledgerPath(cwd), key)).toMatchObject({
      valid: false,
      error: expect.stringContaining("missing its committed signed tip"),
    });
    await expect(append(cwd, "after missing tip")).rejects.toThrow(/missing its committed signed tip/);

    fs.writeFileSync(tipPath(cwd), secondTip);
    fs.writeFileSync(tipPath(cwd), firstTip);
    expect(verifyGatewayAuditLedger(ledgerPath(cwd), key)).toMatchObject({
      valid: false,
      error: expect.stringContaining("advanced without a committed tip"),
    });
    await expect(append(cwd, "after stale tip")).rejects.toThrow(/advanced without a committed tip/);
  });

  it("rejects rollback to an otherwise valid signed prefix", async () => {
    const cwd = makeWorkspace();
    const first = await append(cwd);
    await append(cwd, "second");
    fs.writeFileSync(ledgerPath(cwd), `${JSON.stringify(first)}\n`);
    const key = getOrCreateAuditKeyPair(cwd);

    expect(verifyGatewayAuditLedger(ledgerPath(cwd), key.pubKeyHex)).toMatchObject({
      valid: false,
      entriesVerified: 1,
      error: expect.stringContaining("rolled back"),
    });
    await expect(append(cwd, "after rollback")).rejects.toThrow(/rolled back/);
  });

  it("rejects a copied noncanonical ledger instead of verifying only its raw chain", async () => {
    const cwd = makeWorkspace();
    await append(cwd, "first");
    await append(cwd, "second");
    const key = getOrCreateAuditKeyPair(cwd).pubKeyHex;
    const copied = path.join(cwd, "copied-gateway_audit.jsonl");
    fs.copyFileSync(ledgerPath(cwd), copied);

    expect(verifyGatewayAuditLedger(copied, key)).toMatchObject({
      valid: false,
      entriesVerified: 0,
      error: expect.stringContaining("canonical workspace ledger"),
    });
  });

  it("rejects ledger deletion after a tip has been committed", async () => {
    const cwd = makeWorkspace();
    await append(cwd);
    const key = getOrCreateAuditKeyPair(cwd);
    fs.unlinkSync(ledgerPath(cwd));

    expect(verifyGatewayAuditLedger(ledgerPath(cwd))).toMatchObject({
      valid: false,
      entriesVerified: 0,
      error: expect.stringContaining("trusted Ed25519 public key is required"),
    });
    expect(verifyGatewayAuditLedger(ledgerPath(cwd), key.pubKeyHex)).toMatchObject({
      valid: false,
      entriesVerified: 0,
      error: expect.stringContaining("deleted, rolled back"),
    });
    await expect(append(cwd, "after deletion")).rejects.toThrow(/deleted, rolled back/);
  });

  it("rejects a ledger created after a missing-file inspection", async () => {
    const cwd = makeWorkspace();
    await append(cwd);
    const key = getOrCreateAuditKeyPair(cwd).pubKeyHex;
    const ledger = ledgerPath(cwd);
    fs.unlinkSync(ledger);
    fs.unlinkSync(tipPath(cwd));
    fs.unlinkSync(highwaterPath(cwd));
    const actual = await vi.importActual<typeof import("node:fs")>("node:fs");
    const openMock = vi.mocked(fs.openSync);
    const execMock = vi.mocked(execFileSync);
    const actualChild = await vi.importActual<typeof import("node:child_process")>("node:child_process");
    let created = false;
    openMock.mockImplementation((file, flags, mode) => {
      try {
        return actual.openSync(file, flags, mode);
      } catch (error) {
        if (!created && String(file) === ledger && (error as NodeJS.ErrnoException).code === "ENOENT") {
          actual.writeFileSync(ledger, "");
          created = true;
        }
        throw error;
      }
    });
    if (process.platform === "win32") {
      // Windows reads the ledger through the native handle helper, so inject
      // the same "file appeared after the missing-file inspection" condition
      // there: create the ledger, then report the original ENOENT read.
      execMock.mockImplementation(((file, args, options) => {
        if (!created && Array.isArray(args) && args[0] === "read" && args[1] === ledger) {
          created = true;
          actual.writeFileSync(ledger, "");
          const error = new Error("CreateFileW failed: 2") as NodeJS.ErrnoException;
          error.code = "ENOENT";
          throw error;
        }
        return Reflect.apply(actualChild.execFileSync, undefined, [file, args, options]);
      }) as typeof execFileSync);
    }
    try {
      expect(verifyGatewayAuditLedger(ledger, key)).toMatchObject({
        valid: false,
        entriesVerified: 0,
        error: expect.stringContaining("changed while verifying its committed tip"),
      });
      expect(created).toBe(true);
    } finally {
      openMock.mockImplementation(actual.openSync);
      execMock.mockImplementation(actualChild.execFileSync);
    }
  });

  it("rejects post-initialization tampering without trusting cached state", async () => {
    const cwd = makeWorkspace();
    await append(cwd);
    const second = await append(cwd, "second");
    fs.appendFileSync(ledgerPath(cwd), `${JSON.stringify({ ...second, reason: "tampered" })}\n`);

    await expect(append(cwd, "after tampering")).rejects.toThrow(/Cannot resume gateway audit ledger/);
  });

  it("rejects blank lines and unsigned extra fields", async () => {
    const cwd = makeWorkspace();
    const entry = await append(cwd);
    const key = getOrCreateAuditKeyPair(cwd).pubKeyHex;
    fs.appendFileSync(ledgerPath(cwd), "\n");
    expect(verifyGatewayAuditLedger(ledgerPath(cwd), key).valid).toBe(false);

    fs.writeFileSync(ledgerPath(cwd), `${JSON.stringify({ ...entry, extra: "unsigned" })}\n`);
    expect(verifyGatewayAuditLedger(ledgerPath(cwd), key).valid).toBe(false);
    await expect(append(cwd, "after extra field")).rejects.toThrow(/Cannot resume gateway audit ledger/);
  });

  it("rejects reordered record properties", async () => {
    const cwd = makeWorkspace();
    const entry = await append(cwd);
    const key = getOrCreateAuditKeyPair(cwd);
    const reordered = Object.fromEntries(Object.entries(entry).reverse()) as S2LedgerEntry;
    fs.writeFileSync(ledgerPath(cwd), `${JSON.stringify(reordered)}\n`);

    expect(verifyGatewayAuditLedger(ledgerPath(cwd), key.pubKeyHex)).toMatchObject({
      valid: false,
      entriesVerified: 0,
      error: expect.stringContaining("invalid record"),
    });
    await expect(append(cwd, "after reordering")).rejects.toThrow(/Cannot resume gateway audit ledger/);
  });

  it("rejects invalid UTF-8 instead of decoding it lossily", async () => {
    const cwd = makeWorkspace();
    const entry = await append(cwd);
    const key = getOrCreateAuditKeyPair(cwd);
    const raw = Buffer.from(`${JSON.stringify(entry)}\n`, "utf8");
    raw[raw.indexOf(Buffer.from("test"))] = 0xff;
    fs.writeFileSync(ledgerPath(cwd), raw);

    expect(verifyGatewayAuditLedger(ledgerPath(cwd), key.pubKeyHex)).toMatchObject({
      valid: false,
      entriesVerified: 0,
      error: expect.stringContaining("Cannot read audit ledger"),
    });
    await expect(append(cwd, "after invalid UTF-8")).rejects.toThrow(/Cannot resume gateway audit ledger/);
  });

  it.runIf(WINDOWS_DACL_WRITABLE)("restricts audit data and ledger permissions", async () => {
    const cwd = makeWorkspace();
    await append(cwd);
    const dataDir = path.join(cwd, "data");
    const auditFile = ledgerPath(cwd);

    if (process.platform === "win32") {
      const whoami = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "whoami.exe");
      const sid = /S-1-[0-9-]+/.exec(execFileSync(whoami, ["/user", "/fo", "csv", "/nh"], {
        encoding: "utf8",
        windowsHide: true,
      }))?.[0];
      expect(sid).toBeDefined();
      const powershell = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
      const script = `
$ErrorActionPreference = 'Stop'
$paths = @($env:DIRGHA_ACL_TEST_PATHS | ConvertFrom-Json | ForEach-Object { $_ })
$identities = @()
$owners = @()
foreach ($path in $paths) {
  if (!(Test-Path -LiteralPath $path)) { throw "Missing ACL test path: $path" }
  $sections = [System.Security.AccessControl.AccessControlSections]::Owner -bor [System.Security.AccessControl.AccessControlSections]::Access
  if ([System.IO.Directory]::Exists($path)) {
    $acl = [System.IO.Directory]::GetAccessControl($path, $sections)
  } else {
    $acl = [System.IO.File]::GetAccessControl($path, $sections)
  }
  $owners += $acl.GetOwner([System.Security.Principal.SecurityIdentifier]).Value
  foreach ($rule in @($acl.Access)) {
    $identities += $rule.IdentityReference.Translate([System.Security.Principal.SecurityIdentifier]).Value
  }
}
$identities | Sort-Object -Unique
$owners | Sort-Object -Unique | ForEach-Object { "OWNER=$_" }
`;
      const output = execFileSync(
        powershell,
        ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script],
        {
          encoding: "utf8",
          windowsHide: true,
          env: {
            ...process.env,
            DIRGHA_ACL_TEST_PATHS: JSON.stringify([dataDir, auditFile]),
            // Pin the 5.1 module path; see utils/fs.ts windowsPowerShellModulePath.
            PSModulePath: windowsPowerShellModulePath(),
          },
        },
      );
      const lines = output.trim().split(/\r?\n/).filter(Boolean);
      expect(lines.filter((line) => !line.startsWith("OWNER=")).sort()).toEqual([sid, "S-1-5-18"].sort());
      expect(lines.filter((line) => line.startsWith("OWNER="))).toEqual([`OWNER=${sid}`]);
    } else {
      expect(fs.statSync(dataDir).mode & 0o077).toBe(0);
      expect(fs.statSync(auditFile).mode & 0o077).toBe(0);
    }
  }, 120_000);

  it.runIf(WINDOWS_DACL_WRITABLE)("rehardens audit paths after in-place permission weakening", async () => {
    const cwd = makeWorkspace();
    await append(cwd);
    const dataDir = path.join(cwd, "data");
    const auditFile = ledgerPath(cwd);

    if (process.platform === "win32") {
      const icacls = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "icacls.exe");
      execFileSync(icacls, [auditFile, "/grant:r", "*S-1-5-32-545:(R)"], { stdio: "ignore" });
      execFileSync(icacls, [dataDir, "/grant:r", "*S-1-5-32-545:(RX)"], { stdio: "ignore" });
      const weakened = [auditFile, dataDir].map((target) => execFileSync(icacls, [target], { encoding: "utf8" })).join("\n");
      expect(weakened).toContain("BUILTIN\\Users:");
    } else {
      fs.chmodSync(auditFile, 0o666);
      fs.chmodSync(dataDir, 0o777);
    }

    await append(cwd, "after permission weakening");

    if (process.platform === "win32") {
      const icacls = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "icacls.exe");
      const restored = [auditFile, dataDir].map((target) => execFileSync(icacls, [target], { encoding: "utf8" })).join("\n");
      expect(restored).not.toContain("BUILTIN\\Users:");
    } else {
      expect(fs.statSync(auditFile).mode & 0o077).toBe(0);
      expect(fs.statSync(dataDir).mode & 0o077).toBe(0);
    }
  }, 120_000);

  it("rejects incomplete and legacy-format ledgers", async () => {
    const cwd = makeWorkspace();
    const entry = await append(cwd);
    const key = getOrCreateAuditKeyPair(cwd).pubKeyHex;

    fs.writeFileSync(ledgerPath(cwd), JSON.stringify(entry));
    expect(verifyGatewayAuditLedger(ledgerPath(cwd), key).valid).toBe(false);
    await expect(append(cwd, "after missing newline")).rejects.toThrow(/must end with a newline/);

    fs.writeFileSync(ledgerPath(cwd), `${JSON.stringify({ ...entry, hashVersion: 1 })}\n`);
    expect(verifyGatewayAuditLedger(ledgerPath(cwd), key).valid).toBe(false);
    await expect(append(cwd, "after legacy record")).rejects.toThrow(/Cannot resume gateway audit ledger/);
  });

  it("recovers a dead writer lock without stealing a live writer's lock", async () => {
    const cwd = makeWorkspace();
    const lock = path.join(cwd, "data", "gateway_audit.lock");
    fs.mkdirSync(path.dirname(lock), { recursive: true });
    fs.writeFileSync(lock, `${process.pid}\n`);

    await expect(append(cwd, "while lock is active")).rejects.toThrow(/locked by another process/);
    expect(fs.readFileSync(lock, "utf8")).toBe(`${process.pid}\n`);
    expect(fs.existsSync(ledgerPath(cwd))).toBe(false);

    fs.writeFileSync(lock, "999999\n");
    const entry = await append(cwd, "after stale lock recovery");
    expect(entry.index).toBe(1);
    expect(fs.existsSync(lock)).toBe(false);
    expect(verifyGatewayAuditLedger(ledgerPath(cwd), entry.ed25519_pubkey_hex)).toEqual({
      valid: true,
      entriesVerified: 1,
    });
  }, 180_000);

  it("publishes a complete lock atomically and removes its temporary file on failure", async () => {
    const cwd = makeWorkspace();
    const lock = path.join(cwd, "data", "gateway_audit.lock");
    const actualFs = await vi.importActual<typeof import("node:fs")>("node:fs");
    let publishedSource = "";
    let destinationExisted = true;
    let failPublication = false;
    vi.mocked(fs.linkSync).mockImplementation(((existingPath: fs.PathLike, newPath: fs.PathLike) => {
      if (String(newPath) === lock) {
        destinationExisted = fs.existsSync(lock);
        publishedSource = actualFs.readFileSync(existingPath, "utf8");
        if (failPublication) throw new Error("injected lock publication failure");
      }
      return actualFs.linkSync(existingPath, newPath);
    }) as typeof fs.linkSync);

    const first = await append(cwd, "first");
    expect(first.index).toBe(1);
    expect(destinationExisted).toBe(false);
    expect(publishedSource).toMatch(/^dirgha-gateway-audit-lock-v1\n[1-9][0-9]*\n[A-Za-z0-9+/]+={0,2}\n[a-f0-9]{32}\n$/);
    expect(fs.readdirSync(path.dirname(lock)).filter((file) => file.includes(".tmp."))).toEqual([]);

    failPublication = true;
    await expect(append(cwd, "failed lock publication")).rejects.toThrow(/injected lock publication failure/);
    expect(fs.existsSync(lock)).toBe(false);
    expect(fs.readdirSync(path.dirname(lock)).filter((file) => file.includes(".tmp."))).toEqual([]);
    expect(fs.readFileSync(ledgerPath(cwd), "utf8").trim().split("\n")).toHaveLength(1);

    failPublication = false;
    const second = await append(cwd, "after lock publication failure");
    expect(second.index).toBe(2);
  }, 180_000);

  it("recovers a current-format stale lock and a live PID with a different start identity", async () => {
    const cwd = makeWorkspace();
    const lock = path.join(cwd, "data", "gateway_audit.lock");
    fs.mkdirSync(path.dirname(lock), { recursive: true });
    fs.writeFileSync(lock, currentAuditLock(999999, "dead-process-start"));

    const first = await append(cwd, "after current stale lock");
    expect(first.index).toBe(1);
    expect(fs.existsSync(lock)).toBe(false);

    fs.writeFileSync(lock, currentAuditLock(process.pid, "different-process-start"));
    const second = await append(cwd, "after PID reuse");
    expect(second.index).toBe(2);
    expect(fs.existsSync(lock)).toBe(false);
    expect(verifyGatewayAuditLedger(ledgerPath(cwd), first.ed25519_pubkey_hex)).toEqual({
      valid: true,
      entriesVerified: 2,
    });
  }, 180_000);

  it.runIf(process.platform === "win32")("re-queries an external PID instead of trusting a cached start identity", async () => {
    const cwd = makeWorkspace();
    const lock = path.join(cwd, "data", "gateway_audit.lock");
    const externalPid = 999998;
    let observedStart = "first-process-start";
    fs.mkdirSync(path.dirname(lock), { recursive: true });
    fs.writeFileSync(lock, currentAuditLock(externalPid, observedStart));
    const actualKill = process.kill.bind(process);
    const killMock = vi.spyOn(process, "kill").mockImplementation(((pid: number, signal?: NodeJS.Signals | number) => {
      if (pid === externalPid) return true;
      return Reflect.apply(actualKill, process, [pid, signal]);
    }) as typeof process.kill);
    const actualChild = await vi.importActual<typeof import("node:child_process")>("node:child_process");
    vi.mocked(execFileSync).mockImplementation(((file: fs.PathOrFileDescriptor, args?: readonly string[], options?: unknown) => {
      if (args?.[0] === "process-start" && args[1] === String(externalPid)) {
        return JSON.stringify({ start: observedStart });
      }
      return Reflect.apply(actualChild.execFileSync, undefined, [file, args, options]);
    }) as typeof execFileSync);

    try {
      await expect(append(cwd, "while external writer is active")).rejects.toThrow(/locked by another process/);
      expect(fs.readFileSync(lock, "utf8")).toBe(currentAuditLock(externalPid, observedStart));

      observedStart = "reused-process-start";
      fs.writeFileSync(lock, currentAuditLock(externalPid, observedStart));
      await expect(append(cwd, "after external PID reuse")).rejects.toThrow(/locked by another process/);
      expect(fs.readFileSync(lock, "utf8")).toBe(currentAuditLock(externalPid, observedStart));
      expect(fs.existsSync(ledgerPath(cwd))).toBe(false);
    } finally {
      killMock.mockRestore();
      await restoreAuditFaultMocks();
    }
  }, 180_000);

  it("rejects a malformed lock without changing it", async () => {
    const cwd = makeWorkspace();
    const lock = path.join(cwd, "data", "gateway_audit.lock");
    fs.mkdirSync(path.dirname(lock), { recursive: true });
    const malformed = Buffer.from("not-an-audit-lock\n");
    fs.writeFileSync(lock, malformed);

    await expect(append(cwd, "while lock is malformed")).rejects.toThrow(/lock is malformed/);
    expect(fs.readFileSync(lock)).toEqual(malformed);
    expect(fs.existsSync(ledgerPath(cwd))).toBe(false);
  }, 120_000);

  it("restores the original lock when stale-lock deletion fails", async () => {
    const cwd = makeWorkspace();
    const lock = path.join(cwd, "data", "gateway_audit.lock");
    fs.mkdirSync(path.dirname(lock), { recursive: true });
    const original = currentAuditLock(999999, "dead-process-start");
    fs.writeFileSync(lock, original);
    const actualFs = await vi.importActual<typeof import("node:fs")>("node:fs");
    vi.mocked(fs.unlinkSync).mockImplementation(((file: fs.PathLike) => {
      if (String(file).startsWith(`${lock}.stale.`)) throw new Error("injected stale lock deletion failure");
      return actualFs.unlinkSync(file);
    }) as typeof fs.unlinkSync);

    await expect(append(cwd, "while stale deletion fails")).rejects.toThrow(/injected stale lock deletion failure/);
    expect(fs.readFileSync(lock, "utf8")).toBe(original);
    expect(fs.readdirSync(path.dirname(lock)).filter((file) => file.includes(".stale."))).toEqual([]);
    expect(fs.existsSync(ledgerPath(cwd))).toBe(false);

    await restoreAuditFaultMocks();
    const entry = await append(cwd, "after stale deletion recovery");
    expect(entry.index).toBe(1);
    expect(fs.existsSync(lock)).toBe(false);
  }, 180_000);

  it("rejects an altered external checkpoint signature", async () => {
    const cwd = makeWorkspace();
    const first = await append(cwd);
    await append(cwd, "second");
    const tip = JSON.parse(fs.readFileSync(tipPath(cwd), "utf8"));
    tip.hash = first.hash;
    tip.index = first.index;
    fs.writeFileSync(tipPath(cwd), JSON.stringify(tip));

    await expect(append(cwd, "after checkpoint tampering")).rejects.toThrow(/tip signature is invalid/);
  });

  it("recovers only an exact signed prefix of a torn journaled append", async () => {
    const cwd = makeWorkspace();
    const first = await append(cwd, "first");
    vi.mocked(writePrivateFileSync).mockImplementation(((file: fs.PathOrFileDescriptor, contents: string) => {
      if (file === tipPath(cwd)) {
        vi.mocked(writePrivateFileSync).mockImplementation(defaultWritePrivateFileSync);
        throw new Error("injected tip publication failure");
      }
      return defaultWritePrivateFileSync(file, contents);
    }) as typeof writePrivateFileSync);
    await expect(append(cwd, "torn journaled append")).rejects.toThrow(/injected tip publication failure/);

    const intent = JSON.parse(fs.readFileSync(intentPath(cwd), "utf8")) as AuditAppendIntent;
    const base = Buffer.from(`${JSON.stringify(first)}\n`);
    const record = Buffer.from(`${JSON.stringify(intent.record)}\n`);
    const partial = record.subarray(0, Math.floor(record.length / 2));
    fs.writeFileSync(ledgerPath(cwd), Buffer.concat([base, partial]));
    const torn = fs.readFileSync(ledgerPath(cwd));
    const baseTip = fs.readFileSync(tipPath(cwd));
    const journal = fs.readFileSync(intentPath(cwd));

    const third = await append(cwd, "retry after torn append");
    const records = fs.readFileSync(ledgerPath(cwd), "utf8").trim().split("\n")
      .map((line) => JSON.parse(line) as S2LedgerEntry);
    expect(records).toHaveLength(3);
    expect(records[1]).toEqual(intent.record);
    expect(third).toMatchObject({ index: 3, prevHash: intent.record.hash });
    expect(fs.existsSync(intentPath(cwd))).toBe(false);
    const recovered = fs.readFileSync(ledgerPath(cwd));
    expect(recovered.length).toBeGreaterThan(torn.length);
    expect(recovered.subarray(0, torn.length)).toEqual(torn);
    expect(JSON.parse(fs.readFileSync(tipPath(cwd), "utf8"))).toMatchObject({ index: 3, hash: third.hash });
    expect(JSON.parse(fs.readFileSync(highwaterPath(cwd), "utf8"))).toMatchObject({ index: 3, hash: third.hash });
    expect(JSON.parse(baseTip.toString("utf8"))).toMatchObject({ index: first.index, hash: first.hash });
    expect(journal.length).toBeGreaterThan(0);
    expect(verifyGatewayAuditLedger(ledgerPath(cwd), first.ed25519_pubkey_hex)).toEqual({
      valid: true,
      entriesVerified: 3,
    });
  }, 180_000);

  it("rejects a tampered partial suffix instead of repairing it", async () => {
    const cwd = makeWorkspace();
    const first = await append(cwd, "first");
    vi.mocked(writePrivateFileSync).mockImplementation(((file: fs.PathOrFileDescriptor, contents: string) => {
      if (file === tipPath(cwd)) {
        vi.mocked(writePrivateFileSync).mockImplementation(defaultWritePrivateFileSync);
        throw new Error("injected tip publication failure");
      }
      return defaultWritePrivateFileSync(file, contents);
    }) as typeof writePrivateFileSync);
    await expect(append(cwd, "tampered journaled append")).rejects.toThrow(/injected tip publication failure/);

    const intent = JSON.parse(fs.readFileSync(intentPath(cwd), "utf8")) as AuditAppendIntent;
    const base = Buffer.from(`${JSON.stringify(first)}\n`);
    const record = Buffer.from(`${JSON.stringify(intent.record)}\n`);
    const partial = Buffer.from(record.subarray(0, Math.floor(record.length / 2)));
    partial[partial.length - 1] ^= 0x01;
    fs.writeFileSync(ledgerPath(cwd), Buffer.concat([base, partial]));
    const tampered = fs.readFileSync(ledgerPath(cwd));
    const tip = fs.readFileSync(tipPath(cwd));
    const journal = fs.readFileSync(intentPath(cwd));

    await expect(append(cwd, "must reject tampered suffix")).rejects.toThrow(/Cannot resume gateway audit ledger/);
    expect(fs.readFileSync(ledgerPath(cwd))).toEqual(tampered);
    expect(fs.readFileSync(tipPath(cwd))).toEqual(tip);
    expect(fs.readFileSync(intentPath(cwd))).toEqual(journal);
  }, 180_000);

  it("rejects a genuine stale intent after the signed high-water tip advances", async () => {
    const cwd = makeWorkspace();
    const first = await append(cwd, "first");
    const firstTip = fs.readFileSync(tipPath(cwd));
    vi.mocked(writePrivateFileSync).mockImplementation(((file: fs.PathOrFileDescriptor, contents: string) => {
      if (file === tipPath(cwd)) {
        vi.mocked(writePrivateFileSync).mockImplementation(defaultWritePrivateFileSync);
        throw new Error("injected tip publication failure");
      }
      return defaultWritePrivateFileSync(file, contents);
    }) as typeof writePrivateFileSync);
    await expect(append(cwd, "old journaled append")).rejects.toThrow(/injected tip publication failure/);
    const staleIntent = fs.readFileSync(intentPath(cwd));

    const third = await append(cwd, "advance high-water tip");
    expect(third.index).toBe(3);
    expect(JSON.parse(fs.readFileSync(highwaterPath(cwd), "utf8"))).toMatchObject({ index: 3, hash: third.hash });

    fs.writeFileSync(ledgerPath(cwd), `${JSON.stringify(first)}\n`);
    fs.writeFileSync(tipPath(cwd), firstTip);
    fs.writeFileSync(intentPath(cwd), staleIntent);
    const ledger = fs.readFileSync(ledgerPath(cwd));
    const tip = fs.readFileSync(tipPath(cwd));
    const journal = fs.readFileSync(intentPath(cwd));

    await expect(append(cwd, "must reject stale intent")).rejects.toThrow(/stale behind the signed high-water tip/);
    expect(fs.readFileSync(ledgerPath(cwd))).toEqual(ledger);
    expect(fs.readFileSync(tipPath(cwd))).toEqual(tip);
    expect(fs.readFileSync(intentPath(cwd))).toEqual(journal);
  }, 180_000);

  it("republishes a missing high-water tip before clearing a committed intent", async () => {
    const cwd = makeWorkspace();
    const first = await append(cwd, "first");
    vi.mocked(writePrivateFileSync).mockImplementation(((file: fs.PathOrFileDescriptor, contents: string) => {
      if (file === highwaterPath(cwd)) {
        vi.mocked(writePrivateFileSync).mockImplementation(defaultWritePrivateFileSync);
        throw new Error("injected high-water publication failure");
      }
      return defaultWritePrivateFileSync(file, contents);
    }) as typeof writePrivateFileSync);

    await expect(append(cwd, "committed tip without high-water")).rejects.toThrow(/injected high-water publication failure/);
    expect(JSON.parse(fs.readFileSync(tipPath(cwd), "utf8"))).toMatchObject({ index: 2 });
    expect(JSON.parse(fs.readFileSync(highwaterPath(cwd), "utf8"))).toMatchObject({ index: first.index });

    const third = await append(cwd, "retry after high-water failure");
    expect(third.index).toBe(3);
    expect(fs.existsSync(intentPath(cwd))).toBe(false);
    expect(JSON.parse(fs.readFileSync(highwaterPath(cwd), "utf8"))).toMatchObject({ index: 3, hash: third.hash });
  }, 180_000);

  it("recovers the exact journaled append when the ledger is ahead of the tip", async () => {
    const cwd = makeWorkspace();
    const first = await append(cwd, "first");
    const writeMock = vi.mocked(writePrivateFileSync);
    writeMock.mockImplementation(((file: fs.PathOrFileDescriptor, contents: string) => {
      if (file === tipPath(cwd)) {
        writeMock.mockImplementation(defaultWritePrivateFileSync);
        throw new Error("injected tip publication failure");
      }
      return defaultWritePrivateFileSync(file, contents);
    }) as typeof writePrivateFileSync);

    await expect(append(cwd, "journaled extension")).rejects.toThrow(/injected tip publication failure/);
    const journal = JSON.parse(fs.readFileSync(intentPath(cwd), "utf8")) as {
      record: S2LedgerEntry;
      recordTip: { index: number; hash: string };
    };
    expect(fs.readFileSync(ledgerPath(cwd), "utf8").trim().split("\n")).toHaveLength(2);
    expect(JSON.parse(fs.readFileSync(tipPath(cwd), "utf8"))).toMatchObject({ index: first.index, hash: first.hash });

    const third = await append(cwd, "writer recovery");
    const records = fs.readFileSync(ledgerPath(cwd), "utf8").trim().split("\n")
      .map((line) => JSON.parse(line) as S2LedgerEntry);
    expect(records).toHaveLength(3);
    expect(records[1]).toEqual(journal.record);
    expect(third).toMatchObject({ index: 3, prevHash: journal.record.hash });
    expect(fs.existsSync(intentPath(cwd))).toBe(false);
    expect(JSON.parse(fs.readFileSync(tipPath(cwd), "utf8"))).toMatchObject({ index: 3, hash: third.hash });
    expect(verifyGatewayAuditLedger(ledgerPath(cwd), first.ed25519_pubkey_hex)).toEqual({
      valid: true,
      entriesVerified: 3,
    });
  }, 120_000);

  it("recovers an intent published before a crash at the ledger append", async () => {
    const cwd = makeWorkspace();
    const first = await append(cwd, "first");
    const writeMock = vi.mocked(writePrivateFileSync);
    let journal = "";
    writeMock.mockImplementation(((file: fs.PathOrFileDescriptor, contents: string) => {
      if (file === intentPath(cwd)) {
        journal = contents;
        defaultWritePrivateFileSync(file, contents);
        writeMock.mockImplementation(defaultWritePrivateFileSync);
        throw new Error("injected crash after intent publication");
      }
      return defaultWritePrivateFileSync(file, contents);
    }) as typeof writePrivateFileSync);

    await expect(append(cwd, "journaled before ledger")).rejects.toThrow(/injected crash after intent publication/);
    const expected = (JSON.parse(journal) as { record: S2LedgerEntry }).record;
    expect(fs.readFileSync(ledgerPath(cwd), "utf8").trim().split("\n")).toHaveLength(1);
    expect(JSON.parse(fs.readFileSync(tipPath(cwd), "utf8"))).toMatchObject({ index: first.index, hash: first.hash });

    const third = await append(cwd, "retry after intent crash");
    const records = fs.readFileSync(ledgerPath(cwd), "utf8").trim().split("\n")
      .map((line) => JSON.parse(line) as S2LedgerEntry);
    expect(records[1]).toEqual(expected);
    expect(third).toMatchObject({ index: 3, prevHash: expected.hash });
    expect(fs.existsSync(intentPath(cwd))).toBe(false);
  }, 120_000);

  it("cleans a durable intent left after the tip was already committed", async () => {
    const cwd = makeWorkspace();
    const first = await append(cwd, "first");
    const actualFs = await vi.importActual<typeof import("node:fs")>("node:fs");
    const actualChild = await vi.importActual<typeof import("node:child_process")>("node:child_process");
    if (process.platform === "win32") {
      const execMock = vi.mocked(execFileSync);
      execMock.mockImplementation(((file: fs.PathOrFileDescriptor, args?: readonly string[], options?: unknown) => {
        if (args?.[0] === "delete" && args[1] === intentPath(cwd)) {
          execMock.mockImplementation(actualChild.execFileSync);
          throw new Error("injected intent cleanup failure");
        }
        return Reflect.apply(actualChild.execFileSync, undefined, [file, args, options]);
      }) as typeof execFileSync);
    } else {
      const unlinkMock = vi.mocked(fs.unlinkSync);
      unlinkMock.mockImplementation(((file: fs.PathOrFileDescriptor) => {
        if (file === intentPath(cwd)) {
          unlinkMock.mockImplementation(actualFs.unlinkSync);
          throw new Error("injected intent cleanup failure");
        }
        return actualFs.unlinkSync(file);
      }) as typeof fs.unlinkSync);
    }

    await expect(append(cwd, "committed before cleanup crash")).rejects.toThrow(/injected intent cleanup failure/);
    const ledger = fs.readFileSync(ledgerPath(cwd));
    const tip = fs.readFileSync(tipPath(cwd));
    const journal = JSON.parse(fs.readFileSync(intentPath(cwd), "utf8")) as { recordTip: { index: number; hash: string } };
    expect(JSON.parse(tip.toString("utf8"))).toEqual(journal.recordTip);

    const third = await append(cwd, "retry after committed tip");
    expect(third.index).toBe(3);
    expect(fs.existsSync(intentPath(cwd))).toBe(false);
    expect(fs.readFileSync(ledgerPath(cwd)).subarray(0, ledger.length)).toEqual(ledger);
    expect(JSON.parse(fs.readFileSync(tipPath(cwd), "utf8"))).toMatchObject({ index: 3, hash: third.hash });
    expect(verifyGatewayAuditLedger(ledgerPath(cwd), first.ed25519_pubkey_hex)).toEqual({
      valid: true,
      entriesVerified: 3,
    });
  }, 120_000);

  it("fails closed on malformed, forged, and state-mismatched append intents", async () => {
    const cwd = makeWorkspace();
    const first = await append(cwd, "first");
    const writeMock = vi.mocked(writePrivateFileSync);
    writeMock.mockImplementation(((file: fs.PathOrFileDescriptor, contents: string) => {
      if (file === tipPath(cwd)) {
        writeMock.mockImplementation(defaultWritePrivateFileSync);
        throw new Error("injected tip publication failure");
      }
      return defaultWritePrivateFileSync(file, contents);
    }) as typeof writePrivateFileSync);
    await expect(append(cwd, "journaled extension")).rejects.toThrow(/injected tip publication failure/);

    const validRaw = fs.readFileSync(intentPath(cwd));
    const ledger = fs.readFileSync(ledgerPath(cwd));
    const tip = fs.readFileSync(tipPath(cwd));
    const keyPair = getOrCreateAuditKeyPair(cwd);
    const forged = JSON.parse(validRaw.toString("utf8")) as AuditAppendIntent;
    forged.workspace = path.join(cwd, "different-workspace");
    const { ed25519_sig_hex: _signature, ...unsigned } = forged;
    forged.ed25519_sig_hex = signAuditAppendIntent(unsigned, keyPair.privateKey).ed25519_sig_hex;
    for (const raw of [Buffer.from("{"), Buffer.from(JSON.stringify(forged))]) {
      fs.writeFileSync(intentPath(cwd), raw);
      await expect(append(cwd, "must reject bad intent")).rejects.toThrow(/intent/);
      expect(fs.readFileSync(ledgerPath(cwd))).toEqual(ledger);
      expect(fs.readFileSync(tipPath(cwd))).toEqual(tip);
      expect(fs.readFileSync(intentPath(cwd))).toEqual(raw);
    }

    fs.writeFileSync(intentPath(cwd), validRaw);
    const journaled = (JSON.parse(validRaw.toString("utf8")) as { record: S2LedgerEntry }).record;
    const reason = "valid but unjournaled later record";
    const hash = crypto.createHash("sha256").update(JSON.stringify([
      "dirgha-gateway-audit-v2", 2, journaled.index + 1, new Date().toISOString(),
      "fs_read", "read", "README.md", "ALLOW", reason, journaled.hash,
    ])).digest("hex");
    const later: S2LedgerEntry = {
      hashVersion: 2,
      index: journaled.index + 1,
      timestamp: new Date().toISOString(),
      tool: "fs_read",
      action: "read",
      target: "README.md",
      verdict: "ALLOW",
      reason,
      prevHash: journaled.hash,
      hash,
      ed25519_pubkey_hex: keyPair.pubKeyHex,
      ed25519_sig_hex: crypto.sign(null, Buffer.from(hash), keyPair.privateKey).toString("hex"),
    };
    // Keep timestamp and hash material identical.
    const material = JSON.stringify([
      "dirgha-gateway-audit-v2", 2, later.index, later.timestamp,
      later.tool, later.action, later.target, later.verdict, later.reason, later.prevHash,
    ]);
    later.hash = crypto.createHash("sha256").update(material).digest("hex");
    later.ed25519_sig_hex = crypto.sign(null, Buffer.from(later.hash), keyPair.privateKey).toString("hex");
    fs.appendFileSync(ledgerPath(cwd), `${JSON.stringify(later)}\n`);
    const mismatchedLedger = fs.readFileSync(ledgerPath(cwd));

    await expect(append(cwd, "must reject state mismatch")).rejects.toThrow(/does not match the current ledger state/);
    expect(fs.readFileSync(ledgerPath(cwd))).toEqual(mismatchedLedger);
    expect(fs.readFileSync(tipPath(cwd))).toEqual(tip);
    expect(fs.readFileSync(intentPath(cwd))).toEqual(validRaw);
    expect(first.index).toBe(1);
  }, 120_000);

  it("rejects an unjournaled signed extension ahead of the committed tip", async () => {
    const cwd = makeWorkspace();
    const first = await append(cwd);
    await append(cwd, "second");
    const keyPair = getOrCreateAuditKeyPair(cwd);
    const ledger = fs.readFileSync(ledgerPath(cwd));
    const tip = { hashVersion: 2 as const, index: first.index, hash: first.hash };
    const signature = crypto.sign(null, Buffer.from(JSON.stringify([
      "dirgha-gateway-audit-tip-v2", tip.hashVersion, tip.index, tip.hash,
    ])), keyPair.privateKey).toString("hex");
    const committedTip = JSON.stringify({ ...tip, ed25519_sig_hex: signature });
    fs.writeFileSync(tipPath(cwd), committedTip);

    expect(verifyGatewayAuditLedger(ledgerPath(cwd), keyPair.pubKeyHex).valid).toBe(false);
    await expect(append(cwd, "after uncommitted extension")).rejects.toThrow(/advanced without a committed tip/);
    expect(fs.readFileSync(ledgerPath(cwd))).toEqual(ledger);
    expect(fs.readFileSync(tipPath(cwd), "utf8")).toBe(committedTip);
  }, 120_000);

  it("detects signing-key replacement instead of reusing a cached keypair", async () => {
    const cwd = makeWorkspace();
    await append(cwd);
    fs.writeFileSync(signingKeyPath(cwd), crypto.randomBytes(32).toString("hex"));

    await expect(append(cwd, "after key replacement")).rejects.toThrow(/Cannot resume gateway audit ledger/);
  });

  it("serializes independent appenders into one valid chain", async () => {
    const cwd = makeWorkspace();
    const runner = path.join(cwd, "audit-append-runner.mjs");
    fs.writeFileSync(runner, windowsTestRunnerSource("/src/gateway/__tests__/fixtures/audit-append.ts"));
    const env = { ...process.env };
    if (WINDOWS_DACL_WRITABLE) delete env.DIRGHA_TEST_WINDOWS_DACL_WRITABLE;
    else env.DIRGHA_TEST_WINDOWS_DACL_WRITABLE = "0";
    const nodeArgs = [runner, cwd, "1"];
    const children = Array.from({ length: 3 }, () => spawn(process.execPath, nodeArgs, {
      cwd: process.cwd(),
      env,
      stdio: ["ignore", "ignore", "pipe"],
    }));
    const results = await Promise.all(children.map(async (child) => {
      let stderr = "";
      child.stderr.on("data", (chunk) => { stderr += chunk.toString(); });
      const [code] = await once(child, "close");
      if (code !== 0) throw new Error(`Audit appender failed (${code}): ${stderr}`);
    }));
    expect(results).toHaveLength(3);
    const key = getOrCreateAuditKeyPair(cwd).pubKeyHex;
    // Three independent processes, one append each: the chain must still be
    // complete and valid, proving the cross-process lock serialized them.
    expect(verifyGatewayAuditLedger(ledgerPath(cwd), key)).toEqual({ valid: true, entriesVerified: 3 });
  }, 180_000);
});

describe("search tool path classification", () => {
  it("accepts a search path together with its pattern", () => {
    expect(classifyToolCall("grep", { path: "src", pattern: "TODO" })).toEqual({ action: "read", target: "src" });
  });

  it("still rejects conflicting path aliases", () => {
    expect(() => classifyToolCall("grep", { path: "src", file: "other", pattern: "TODO" })).toThrow(/Conflicting path\/file/);
  });
});
