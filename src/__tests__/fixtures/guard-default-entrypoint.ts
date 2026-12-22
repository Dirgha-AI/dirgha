/**
 * Deterministic fixtures for proving product entry points write through the
 * default Guard decision log (`createDefaultGuardDecisionLog`).
 *
 * Every fixture gets its own temp HOME, workspace, identity directory and
 * guard log path; environment variables are restored by `restore()`. Keys are
 * synthetic Ed25519 seeds — no credentials or network access are involved.
 */

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  GUARD_DECISION_RECEIPT_KIND,
  verifyDecisionLogText,
  type GuardDecisionLogRecord,
} from "../../safety/guard/index.js";
import {
  TrustStore,
  publicKeyRawBytes,
  toPrivateKeyObject,
  toPublicKeyObject,
} from "../../receipts/index.js";

export const GUARD_TEST_KEY_ID = "entrypoint-guard-test-key";
export const GUARD_TEST_SEED = Buffer.alloc(32, 0x6b);
export const GUARD_TEST_MODEL_PREFIX = "guardentry";
export const GUARD_TEST_MODEL = `${GUARD_TEST_MODEL_PREFIX}/mock`;

export interface DefaultGuardFixture {
  readonly cwd: string;
  readonly home: string;
  readonly identityDir: string;
  readonly guardLogPath: string;
  readonly keyId: string;
  records(): GuardDecisionLogRecord[];
  text(): string;
  verify(): { valid: boolean; count: number };
  restore(): void;
}

export function writeGuardIdentity(
  dir: string,
  keyId: string = GUARD_TEST_KEY_ID,
  seed: Buffer = GUARD_TEST_SEED,
): void {
  const publicKey = toPublicKeyObject(toPrivateKeyObject(seed));
  writeFileSync(
    join(dir, "private-keys.json"),
    JSON.stringify({
      schema: "dirgha.identity.private-keys/v1",
      keys: {
        [keyId]: {
          private_key: seed.toString("base64"),
          created_at: "2026-12-19T00:00:00Z",
        },
      },
    }),
    "utf8",
  );
  writeFileSync(
    join(dir, "trust-store.json"),
    JSON.stringify({
      schema: "dirgha.trust-store/v1",
      keys: [
        {
          key_id: keyId,
          algorithm: "Ed25519",
          public_key: publicKeyRawBytes(publicKey).toString("base64"),
          status: "active",
        },
      ],
    }),
    "utf8",
  );
}

export function createDefaultGuardFixture(opts: {
  signed?: boolean;
  keyId?: string;
  seed?: Buffer;
} = {}): DefaultGuardFixture {
  const root = mkdtempSync(join(tmpdir(), "dirgha-guard-entrypoint-"));
  const cwd = join(root, "workspace");
  const home = join(root, "home");
  const identityDir = join(root, "identity");
  const guardLogPath = join(root, "audit", "guard-decisions.jsonl");
  const keyId = opts.keyId ?? GUARD_TEST_KEY_ID;
  const seed = opts.seed ?? GUARD_TEST_SEED;

  mkdirSync(cwd, { recursive: true });
  mkdirSync(home, { recursive: true });
  mkdirSync(identityDir, { recursive: true });
  writeFileSync(join(cwd, "notes.txt"), "hello from notes\n", "utf8");

  if (opts.signed !== false) {
    writeGuardIdentity(identityDir, keyId, seed);
  }

  const envNames = [
    "HOME",
    "USERPROFILE",
    "DIRGHA_GUARD_LOG",
    "DIRGHA_IDENTITY_DIR",
    "DIRGHA_MODE",
  ] as const;
  const saved = new Map<string, string | undefined>();
  for (const name of envNames) saved.set(name, process.env[name]);

  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.DIRGHA_GUARD_LOG = guardLogPath;
  process.env.DIRGHA_IDENTITY_DIR = identityDir;
  process.env.DIRGHA_MODE = "act";

  let restored = false;
  const text = (): string => {
    try {
      return readFileSync(guardLogPath, "utf8");
    } catch {
      return "";
    }
  };

  return {
    cwd,
    home,
    identityDir,
    guardLogPath,
    keyId,
    text,
    records(): GuardDecisionLogRecord[] {
      return text()
        .split("\n")
        .filter((line) => line.trim().length > 0)
        .map((line) => JSON.parse(line) as GuardDecisionLogRecord);
    },
    verify() {
      const store = new TrustStore();
      store.addKey(
        keyId,
        publicKeyRawBytes(toPublicKeyObject(toPrivateKeyObject(seed))),
      );
      const result = verifyDecisionLogText(text(), {
        keyResolver: store.resolver(),
      });
      return { valid: result.valid, count: result.count };
    },
    restore(): void {
      if (restored) return;
      restored = true;
      for (const [name, value] of saved) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
      rmSync(root, { recursive: true, force: true });
    },
  };
}

export function expectSignedGuardRecord(
  fixture: DefaultGuardFixture,
  expected: {
    tool: string;
    action: string;
    effect: string;
    ruleId?: string;
    reasonIncludes?: string;
  },
): GuardDecisionLogRecord {
  const records = fixture.records();
  if (records.length !== 1) {
    throw new Error(
      `expected exactly 1 Guard record, got ${records.length}: ${fixture.text()}`,
    );
  }
  const record = records[0]!;
  if (record.tool !== expected.tool) {
    throw new Error(`expected tool ${expected.tool}, got ${record.tool}`);
  }
  if (record.action !== expected.action) {
    throw new Error(`expected action ${expected.action}, got ${record.action}`);
  }
  if (record.effect !== expected.effect) {
    throw new Error(`expected effect ${expected.effect}, got ${record.effect}`);
  }
  if (expected.ruleId !== undefined && !record.ruleIds.includes(expected.ruleId)) {
    throw new Error(
      `expected rule ${expected.ruleId}, got ${record.ruleIds.join(",")}`,
    );
  }
  if (
    expected.reasonIncludes !== undefined &&
    !record.reason.includes(expected.reasonIncludes)
  ) {
    throw new Error(
      `expected reason containing ${expected.reasonIncludes}, got ${record.reason}`,
    );
  }
  if (record.receipt?.kind !== GUARD_DECISION_RECEIPT_KIND) {
    throw new Error(`expected signed guard.decision receipt: ${fixture.text()}`);
  }
  if (record.receipt?.key_id !== fixture.keyId) {
    throw new Error(
      `expected key_id ${fixture.keyId}, got ${record.receipt?.key_id}`,
    );
  }
  const verification = fixture.verify();
  if (!verification.valid || verification.count !== 1) {
    throw new Error(
      `decision log did not verify: ${JSON.stringify(verification)}`,
    );
  }
  return record;
}

export function expectUnsignedGuardRecord(
  fixture: DefaultGuardFixture,
  expected: { tool: string; action: string; effect: string },
): GuardDecisionLogRecord {
  const records = fixture.records();
  if (records.length !== 1) {
    throw new Error(
      `expected exactly 1 Guard record, got ${records.length}: ${fixture.text()}`,
    );
  }
  const record = records[0]!;
  if (record.tool !== expected.tool) {
    throw new Error(`expected tool ${expected.tool}, got ${record.tool}`);
  }
  if (record.action !== expected.action) {
    throw new Error(`expected action ${expected.action}, got ${record.action}`);
  }
  if (record.effect !== expected.effect) {
    throw new Error(`expected effect ${expected.effect}, got ${record.effect}`);
  }
  if (record.receipt !== undefined) {
    throw new Error(`expected unsigned record, got ${fixture.text()}`);
  }
  const verification = fixture.verify();
  if (!verification.valid || verification.count !== 1) {
    throw new Error(
      `unsigned log did not verify: ${JSON.stringify(verification)}`,
    );
  }
  return record;
}
