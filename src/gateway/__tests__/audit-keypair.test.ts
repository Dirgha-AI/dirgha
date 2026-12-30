import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import {
  decodeAuditSeed,
  getOrCreateAuditKeyPair,
  readAuditSeed,
} from "../audit/audit-keypair.js";
import { auditWorkspaceId } from "../audit/audit-storage.js";

import { assertHermeticHome } from "./hermetic-home.js";

assertHermeticHome();

const dirs: string[] = [];

async function tempWorkspace(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "dirgha-audit-keypair-"));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (dirs.length > 0) await rm(dirs.pop()!, { recursive: true, force: true });
});

describe("audit keypair", () => {
  it("creates a persisted Ed25519 keypair and reuses it on the next call", async () => {
    const cwd = await tempWorkspace();
    const first = getOrCreateAuditKeyPair(cwd);
    expect(first.pubKeyHex).toMatch(/^[a-f0-9]{64}$/);
    expect(first.privateKey.asymmetricKeyType).toBe("ed25519");

    const workspaceId = auditWorkspaceId(cwd);
    const keyPath = path.join(homedir(), ".dirgha", "audit-keys", `${workspaceId}.key`);
    const pubPath = path.join(cwd, "data", "keys", "lokahi_ed25519.pub");
    expect(fs.readFileSync(keyPath, "utf8").trim()).toMatch(/^[a-f0-9]{64}$/);
    expect(fs.readFileSync(pubPath, "utf8").trim()).toBe(first.pubKeyHex);

    const second = getOrCreateAuditKeyPair(cwd);
    expect(second.pubKeyHex).toBe(first.pubKeyHex);
  });

  it("derives an independent keypair per workspace", async () => {
    const a = await tempWorkspace();
    const b = await tempWorkspace();
    const first = getOrCreateAuditKeyPair(a);
    const second = getOrCreateAuditKeyPair(b);
    expect(first.pubKeyHex).not.toBe(second.pubKeyHex);
  });

  it("decodes a 64-hex seed and rejects malformed seeds", () => {
    const seedHex = "a".repeat(64);
    const decoded = decodeAuditSeed(Buffer.from(seedHex, "utf8"), "seed", "/tmp/seed");
    expect(decoded.length).toBe(32);
    expect(decoded.toString("hex")).toBe(seedHex);

    expect(() => decodeAuditSeed(Buffer.from("short", "utf8"), "seed", "/tmp/seed")).toThrow(
      /Invalid seed at \/tmp\/seed/,
    );
    expect(() =>
      decodeAuditSeed(Buffer.from("z".repeat(64), "utf8"), "seed", "/tmp/seed"),
    ).toThrow(/Invalid seed/);
  });

  it("reads the persisted seed back to the same 32 bytes", async () => {
    const cwd = await tempWorkspace();
    getOrCreateAuditKeyPair(cwd);
    const workspaceId = auditWorkspaceId(cwd);
    const keyPath = path.join(homedir(), ".dirgha", "audit-keys", `${workspaceId}.key`);
    const seed = readAuditSeed(keyPath, "audit signing key");
    expect(seed.length).toBe(32);
  });
});
