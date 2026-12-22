/**
 * Default Guard decision log used by product entry points: signs records with
 * the local Dirgha ID key when one exists, appends unsigned records when none
 * exists, and fails closed on malformed identity state or an invalid log.
 */

import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createGuard,
  createDefaultGuardDecisionLog,
  GUARD_DECISION_RECEIPT_KIND,
  loadGuardSigner,
  verifyDecisionLogText,
  type GuardCall,
} from "../index.js";
import {
  TrustStore,
  publicKeyRawBytes,
  toPrivateKeyObject,
  toPublicKeyObject,
} from "../../../receipts/index.js";

const tempDirs: string[] = [];

function makeTempDir(prefix = "dirgha-guard-default-log-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

const KEY_ID = "default-log-test-2026";
const seed = Buffer.alloc(32, 0x4e);
const privateKey = toPrivateKeyObject(seed);
const publicKey = toPublicKeyObject(privateKey);

function trust(): TrustStore {
  const store = new TrustStore();
  store.addKey(KEY_ID, publicKeyRawBytes(publicKey));
  return store;
}

function writeIdentity(
  dir: string,
  opts: {
    keyId?: string;
    keySeed?: Buffer;
    createdAt?: string;
    trustStore?: boolean;
  } = {},
): void {
  const keyId = opts.keyId ?? KEY_ID;
  const keySeed = opts.keySeed ?? seed;
  writeFileSync(
    join(dir, "private-keys.json"),
    JSON.stringify({
      schema: "dirgha.identity.private-keys/v1",
      keys: {
        [keyId]: {
          private_key: keySeed.toString("base64"),
          created_at: opts.createdAt ?? "2026-12-19T00:00:00Z",
        },
      },
    }),
    "utf8",
  );
  if (opts.trustStore !== false) {
    const derived = toPublicKeyObject(toPrivateKeyObject(keySeed));
    writeFileSync(
      join(dir, "trust-store.json"),
      JSON.stringify({
        schema: "dirgha.trust-store/v1",
        keys: [
          {
            key_id: keyId,
            algorithm: "Ed25519",
            public_key: publicKeyRawBytes(derived).toString("base64"),
            status: "active",
          },
        ],
      }),
      "utf8",
    );
  }
}

const CALL: GuardCall = { tool: "fs_read", action: "read", target: "src/index.ts" };

describe("createDefaultGuardDecisionLog", () => {
  it("signs records with the local identity key and verifies offline", async () => {
    const identityDir = makeTempDir();
    const logPath = makeTempDir();
    const path = join(logPath, "guard-decisions.jsonl");
    writeIdentity(identityDir);

    const previous = process.env.DIRGHA_GUARD_LOG;
    process.env.DIRGHA_GUARD_LOG = path;
    try {
      const guard = createGuard({ cwd: makeTempDir(), homeDir: makeTempDir() });
      const log = createDefaultGuardDecisionLog({
        identityDir,
        auditWriter: async () => {},
      });
      expect(log.path).toBe(path);

      const decision = guard.check(CALL);
      const record = await log.append({
        decision,
        call: CALL,
        module: "test-module",
      });
      expect(record.receipt?.kind).toBe(GUARD_DECISION_RECEIPT_KIND);
      expect(record.receipt?.key_id).toBe(KEY_ID);

      const text = (await import("node:fs")).readFileSync(path, "utf8");
      expect(
        verifyDecisionLogText(text, { keyResolver: trust().resolver() }),
      ).toMatchObject({ valid: true, count: 1 });
    } finally {
      if (previous === undefined) delete process.env.DIRGHA_GUARD_LOG;
      else process.env.DIRGHA_GUARD_LOG = previous;
    }
  });

  it("prefers the trust store's current key over a newer stored key", () => {
    const identityDir = makeTempDir();
    const oldSeed = Buffer.alloc(32, 0x11);
    const newSeed = Buffer.alloc(32, 0x22);
    const oldPublic = toPublicKeyObject(toPrivateKeyObject(oldSeed));
    const newPublic = toPublicKeyObject(toPrivateKeyObject(newSeed));
    writeFileSync(
      join(identityDir, "private-keys.json"),
      JSON.stringify({
        schema: "dirgha.identity.private-keys/v1",
        keys: {
          "older-current": {
            private_key: oldSeed.toString("base64"),
            created_at: "2026-01-01T00:00:00Z",
          },
          "newer-retired": {
            private_key: newSeed.toString("base64"),
            created_at: "2026-12-01T00:00:00Z",
          },
        },
      }),
      "utf8",
    );
    writeFileSync(
      join(identityDir, "trust-store.json"),
      JSON.stringify({
        schema: "dirgha.trust-store/v1",
        keys: [
          {
            key_id: "older-current",
            algorithm: "Ed25519",
            public_key: publicKeyRawBytes(oldPublic).toString("base64"),
            status: "active",
          },
          {
            key_id: "newer-retired",
            algorithm: "Ed25519",
            public_key: publicKeyRawBytes(newPublic).toString("base64"),
            status: "retired",
          },
        ],
      }),
      "utf8",
    );

    const signer = loadGuardSigner(identityDir);
    expect(signer?.keyId).toBe("older-current");
    expect(Buffer.from(signer!.privateKey)).toEqual(oldSeed);
  });

  it("appends unsigned records when no signing key is configured", async () => {
    const identityDir = makeTempDir();
    const path = join(makeTempDir(), "guard-decisions.jsonl");
    const guard = createGuard({ cwd: makeTempDir(), homeDir: makeTempDir() });
    const log = createDefaultGuardDecisionLog({
      identityDir,
      path,
      auditWriter: async () => {},
    });

    expect(loadGuardSigner(identityDir)).toBeUndefined();
    const record = await log.append({
      decision: guard.check(CALL),
      call: CALL,
      module: "test-module",
    });
    expect(record.receipt).toBeUndefined();
    expect(log.records()).toHaveLength(1);
  });

  it("opts out of signing with noReceipts", async () => {
    const identityDir = makeTempDir();
    const path = join(makeTempDir(), "guard-decisions.jsonl");
    writeIdentity(identityDir);
    const guard = createGuard({ cwd: makeTempDir(), homeDir: makeTempDir() });
    const log = createDefaultGuardDecisionLog({
      identityDir,
      path,
      noReceipts: true,
      auditWriter: async () => {},
    });

    const record = await log.append({
      decision: guard.check(CALL),
      call: CALL,
      module: "test-module",
    });
    expect(record.receipt).toBeUndefined();
  });

  it("fails closed on malformed private-keys.json", () => {
    const identityDir = makeTempDir();
    writeFileSync(
      join(identityDir, "private-keys.json"),
      JSON.stringify({ schema: "wrong", keys: {} }),
      "utf8",
    );
    expect(() => loadGuardSigner(identityDir)).toThrow(
      /invalid private-keys\.json schema/,
    );
    expect(() =>
      createDefaultGuardDecisionLog({ identityDir, path: join(makeTempDir(), "log.jsonl") }),
    ).toThrow(/invalid private-keys\.json schema/);
  });

  it("fails closed when the existing decision log is invalid", () => {
    const identityDir = makeTempDir();
    const path = join(makeTempDir(), "guard-decisions.jsonl");
    writeIdentity(identityDir);
    writeFileSync(path, "{not-json}\n", "utf8");

    expect(() =>
      createDefaultGuardDecisionLog({
        identityDir,
        path,
        auditWriter: async () => {},
      }),
    ).toThrow(/guard_decision_log_invalid/);
  });
});
