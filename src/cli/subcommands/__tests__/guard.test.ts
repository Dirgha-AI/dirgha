/**
 * `dirgha guard` CLI tests: check/explain JSON + honest exit codes,
 * decision-log append with audit handoff, and verify-log tamper rejection.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { guardSubcommand } from "../guard.js";
import {
  createGuardDecisionLogHead,
  GUARD_DECISION_LOG_SCHEMA,
  verifyDecisionLogFile,
  verifyGuardDecisionReceipt,
  verifyGuardTrace,
} from "../../../safety/guard/index.js";
import {
  TrustStore,
  publicKeyRawBytes,
  toPrivateKeyObject,
  toPublicKeyObject,
} from "../../../receipts/index.js";

const tempDirs: string[] = [];

function makeTempDir(prefix = "dirgha-guard-cli-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function capture() {
  const out: string[] = [];
  const err: string[] = [];
  const so = vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
    out.push(String(chunk));
    return true;
  });
  const se = vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
    err.push(String(chunk));
    return true;
  });
  return {
    text: () => out.join(""),
    errText: () => err.join(""),
    restore() {
      so.mockRestore();
      se.mockRestore();
    },
  };
}

const originalAuditDir = process.env.DIRGHA_AUDIT_DIR;
const originalGuardLog = process.env.DIRGHA_GUARD_LOG;

beforeEach(() => {
  delete process.env.DIRGHA_AUDIT_DIR;
  delete process.env.DIRGHA_GUARD_LOG;
});

afterEach(() => {
  vi.restoreAllMocks();
  if (originalAuditDir === undefined) delete process.env.DIRGHA_AUDIT_DIR;
  else process.env.DIRGHA_AUDIT_DIR = originalAuditDir;
  if (originalGuardLog === undefined) delete process.env.DIRGHA_GUARD_LOG;
  else process.env.DIRGHA_GUARD_LOG = originalGuardLog;
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("dirgha guard CLI", () => {
  it("prints help and exits 0", async () => {
    const cap = capture();
    let code: number;
    try {
      code = await guardSubcommand.run(["--help"], { cwd: "." });
    } finally {
      cap.restore();
    }
    expect(code).toBe(0);
    expect(cap.text()).toContain("Usage: dirgha guard <command>");
    expect(cap.text()).toContain("verify-log");
  });

  it("check returns deterministic JSON with honest exit codes", async () => {
    const cwd = makeTempDir();
    const run = async (args: string[]) => {
      const cap = capture();
      try {
        const code = await guardSubcommand.run(args, { cwd });
        return { code, out: cap.text(), err: cap.errText() };
      } finally {
        cap.restore();
      }
    };

    const allow1 = await run([
      "check",
      "--tool=fs_read",
      "--action=read",
      "--target=src/index.ts",
      "--json",
    ]);
    const allow2 = await run([
      "check",
      "--tool=fs_read",
      "--action=read",
      "--target=src/index.ts",
      "--json",
    ]);
    expect(allow1.code).toBe(0);
    expect(allow1.out).toBe(allow2.out);
    const allowJson = JSON.parse(allow1.out);
    expect(allowJson.effect).toBe("allow");
    expect(allowJson.allowed).toBe(true);
    expect(verifyGuardTrace(allowJson.trace)).toEqual({ valid: true });

    const ask = await run([
      "check",
      "--tool=shell",
      "--action=exec",
      "--target=echo hi",
      "--json",
    ]);
    expect(ask.code).toBe(1);
    const askJson = JSON.parse(ask.out);
    expect(askJson.effect).toBe("ask");
    expect(askJson.requiresApproval).toBe(true);
    expect(askJson.ruleIds).toEqual(["exec-default"]);

    const deny = await run([
      "check",
      "--tool=fs_read",
      "--action=read",
      "--target=data/keys/lokahi_ed25519.key",
      "--json",
    ]);
    expect(deny.code).toBe(1);
    const denyJson = JSON.parse(deny.out);
    expect(denyJson.effect).toBe("deny");
    expect(denyJson.ruleIds).toEqual(["audit-credential-protected"]);

    const invalidAction = await run([
      "check",
      "--tool=fs_read",
      "--action=bogus",
      "--target=src/index.ts",
      "--json",
    ]);
    expect(invalidAction.code).toBe(1);
    expect(JSON.parse(invalidAction.out).ruleIds).toEqual(["guard.invalid_call"]);

    const missing = await run(["check", "--tool=fs_read"]);
    expect(missing.code).toBe(2);
    expect(missing.err).toContain("Usage: dirgha guard check");

    const badExplain = await run([
      "check",
      "--tool=fs_read",
      "--action=read",
      "--target=src/index.ts",
      "--explain=bogus",
    ]);
    expect(badExplain.code).toBe(2);

    const badInput = await run([
      "check",
      "--tool=fs_read",
      "--action=read",
      "--target=src/index.ts",
      "--input={not-json",
    ]);
    expect(badInput.code).toBe(2);
    expect(badInput.err).toContain("Invalid JSON");
  });

  it("explain emits full deterministic trace JSON and human output", async () => {
    const cwd = makeTempDir();
    const args = [
      "explain",
      "--tool=shell",
      "--action=exec",
      "--target=rm -rf build",
      "--input={\"command\":\"rm -rf build\",\"token\":\"ghp_abcdefghijklmnop\"}",
      "--explain=full",
      "--json",
    ];
    const cap1 = capture();
    let code1: number;
    try {
      code1 = await guardSubcommand.run(args, { cwd });
    } finally {
      cap1.restore();
    }
    const cap2 = capture();
    let code2: number;
    try {
      code2 = await guardSubcommand.run(args, { cwd });
    } finally {
      cap2.restore();
    }
    expect(code1).toBe(1);
    expect(code2).toBe(1);
    expect(cap1.text()).toBe(cap2.text());
    const decision = JSON.parse(cap1.text());
    expect(decision.effect).toBe("ask");
    expect(decision.trace.level).toBe("full");
    expect(decision.trace.steps.length).toBeGreaterThan(2);
    expect(decision.trace.inputs.input.token).toBe("[MASKED]");
    expect(cap1.text()).not.toContain("ghp_abcdefghijklmnop");
    expect(verifyGuardTrace(decision.trace)).toEqual({ valid: true });

    const cap3 = capture();
    let code3: number;
    try {
      code3 = await guardSubcommand.run(
        [
          "explain",
          "--tool=fs_read",
          "--action=read",
          "--target=src/index.ts",
          "--explain=notes",
        ],
        { cwd },
      );
    } finally {
      cap3.restore();
    }
    expect(code3).toBe(0);
    expect(cap3.text()).toContain("Guard decision: ALLOW");
    expect(cap3.text()).toContain('"schemaVersion": "dirgha.guard.explain.v1"');
  });

  it("check --log appends a verifiable chained record and audit entry", async () => {
    const cwd = makeTempDir();
    const auditDir = makeTempDir("dirgha-guard-audit-");
    process.env.DIRGHA_AUDIT_DIR = auditDir;
    const logPath = join(cwd, "guard-decisions.jsonl");
    const cap = capture();
    let code: number;
    try {
      code = await guardSubcommand.run(
        [
          "check",
          "--tool=fs_read",
          "--action=read",
          "--target=src/index.ts",
          "--input={\"path\":\"src/index.ts\",\"api_key\":\"sk-canary-1234567890\"}",
          "--log=guard-decisions.jsonl",
          "--json",
        ],
        { cwd },
      );
    } finally {
      cap.restore();
    }
    expect(code).toBe(0);
    const decision = JSON.parse(cap.text());
    expect(decision.effect).toBe("allow");
    expect(existsSync(logPath)).toBe(true);
    const raw = readFileSync(logPath, "utf8");
    expect(raw).not.toContain("sk-canary-1234567890");
    expect(verifyDecisionLogFile(logPath)).toMatchObject({ valid: true, count: 1 });
    const record = JSON.parse(raw.trim());
    expect(record.schema).toBe(GUARD_DECISION_LOG_SCHEMA);
    expect(record.masking.applied).toBe(true);

    const auditFile = join(auditDir, "events.jsonl");
    expect(existsSync(auditFile)).toBe(true);
    const auditEntries = readFileSync(auditFile, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(auditEntries).toHaveLength(1);
    expect(auditEntries[0]).toMatchObject({
      kind: "permission_decision",
      tool: "fs_read",
      action: "read",
      decision: "allow",
      ruleIds: ["read-inside-cwd"],
      guard: {
        schema: GUARD_DECISION_LOG_SCHEMA,
        seq: 0,
        hash: record.hash,
      },
    });
    expect(JSON.stringify(auditEntries)).not.toContain("sk-canary-1234567890");

    // Appending a second record extends the chain.
    const cap2 = capture();
    let code2: number;
    try {
      code2 = await guardSubcommand.run(
        [
          "check",
          "--tool=shell",
          "--action=exec",
          "--target=echo hi",
          "--log=guard-decisions.jsonl",
          "--json",
        ],
        { cwd },
      );
    } finally {
      cap2.restore();
    }
    expect(code2).toBe(1);
    expect(verifyDecisionLogFile(logPath)).toMatchObject({ valid: true, count: 2 });
  });

  it("check --log fails closed when the log cannot be written", async () => {
    const cwd = makeTempDir();
    const auditDir = makeTempDir("dirgha-guard-audit-");
    process.env.DIRGHA_AUDIT_DIR = auditDir;
    const logPath = join(cwd, "not-a-file");
    mkdirSync(logPath, { recursive: true });
    const cap = capture();
    let code: number;
    try {
      code = await guardSubcommand.run(
        [
          "check",
          "--tool=fs_read",
          "--action=read",
          "--target=src/index.ts",
          "--log=not-a-file",
          "--json",
        ],
        { cwd },
      );
    } finally {
      cap.restore();
    }
    expect(code).toBe(1);
    const decision = JSON.parse(cap.text());
    expect(decision.effect).toBe("deny");
    expect(decision.ruleIds).toEqual(["guard.audit_unavailable"]);
    expect(cap.errText()).toContain("Guard decision-log write failed");
  });

  it("verify-log accepts valid chains and rejects tampered or missing logs", async () => {
    const cwd = makeTempDir();
    const auditDir = makeTempDir("dirgha-guard-audit-");
    process.env.DIRGHA_AUDIT_DIR = auditDir;
    const logPath = join(cwd, "log.jsonl");
    const run = async (args: string[]) => {
      const cap = capture();
      try {
        const code = await guardSubcommand.run(args, { cwd });
        return { code, out: cap.text(), err: cap.errText() };
      } finally {
        cap.restore();
      }
    };

    await run([
      "check",
      "--tool=fs_read",
      "--action=read",
      "--target=src/index.ts",
      "--log=log.jsonl",
    ]);
    const valid = await run(["verify-log", "log.jsonl", "--json"]);
    expect(valid.code).toBe(3);
    const validJson = JSON.parse(valid.out);
    expect(validJson).toMatchObject({ valid: true, count: 1, truncation_unchecked: true });
    const head = validJson.head;

    const pinned = await run(["verify-log", "log.jsonl", `--expected-head=${head}`, "--json"]);
    expect(pinned.code).toBe(0);
    expect(JSON.parse(pinned.out)).toMatchObject({
      valid: true,
      count: 1,
      truncation_unchecked: false,
    });

    const human = await run(["verify-log", "log.jsonl"]);
    expect(human.code).toBe(3);
    expect(human.out).toContain("Guard decision log: VALID");
    expect(human.out).toContain("truncation_unchecked");

    const headMismatch = await run([
      "verify-log",
      "log.jsonl",
      "--expected-head=deadbeef",
      "--json",
    ]);
    expect(headMismatch.code).toBe(1);
    expect(JSON.parse(headMismatch.out).reason).toBe("head_mismatch");

    const tamperedPath = join(cwd, "tampered.jsonl");
    writeFileSync(
      tamperedPath,
      readFileSync(logPath, "utf8").replace("src/index.ts", "src/evil.ts"),
      "utf8",
    );
    const tampered = await run(["verify-log", "tampered.jsonl", "--json"]);
    expect(tampered.code).toBe(1);
    expect(JSON.parse(tampered.out)).toMatchObject({
      valid: false,
      reason: "hash_mismatch_at_seq_0",
    });

    const missing = await run(["verify-log", "missing.jsonl"]);
    expect(missing.code).toBe(2);
    expect(missing.err).toContain("not found");

    const noArg = await run(["verify-log"]);
    expect(noArg.code).toBe(2);

    const badCount = await run(["verify-log", "log.jsonl", "--expected-count=abc"]);
    expect(badCount.code).toBe(2);

    // Sanity: the valid head is the stored record hash.
    expect(head).toMatch(/^[0-9a-f]{64}$/);
  });

  it("check --log emits a verifiable receipt when an identity key exists", async () => {
    const cwd = makeTempDir();
    const auditDir = makeTempDir("dirgha-guard-audit-");
    process.env.DIRGHA_AUDIT_DIR = auditDir;
    const identityDir = makeTempDir("dirgha-guard-identity-");
    const originalIdentityDir = process.env.DIRGHA_IDENTITY_DIR;
    process.env.DIRGHA_IDENTITY_DIR = identityDir;
    const seed = Buffer.alloc(32, 0x33);
    const privateKey = toPrivateKeyObject(seed);
    const publicKey = toPublicKeyObject(privateKey);
    writeFileSync(
      join(identityDir, "private-keys.json"),
      JSON.stringify({
        schema: "dirgha.identity.private-keys/v1",
        keys: {
          "guard-test": {
            private_key: seed.toString("base64"),
            created_at: "2026-12-19T00:00:00Z",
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
            key_id: "guard-test",
            algorithm: "Ed25519",
            public_key: publicKeyRawBytes(publicKey).toString("base64"),
            status: "active",
          },
        ],
      }),
      "utf8",
    );
    try {
      const cap = capture();
      let code: number;
      try {
        code = await guardSubcommand.run(
          [
            "check",
            "--tool=fs_read",
            "--action=read",
            "--target=src/index.ts",
            "--log=guard-decisions.jsonl",
            "--json",
          ],
          { cwd },
        );
      } finally {
        cap.restore();
      }
      expect(code).toBe(0);
      const record = JSON.parse(
        readFileSync(join(cwd, "guard-decisions.jsonl"), "utf8").trim(),
      );
      expect(record.receipt).toBeDefined();
      expect(record.receipt.kind).toBe("guard.decision");
      const store = new TrustStore();
      store.addKey("guard-test", publicKeyRawBytes(publicKey));
      expect(
        verifyGuardDecisionReceipt(record.receipt, {
          keyResolver: store.resolver(),
          module: "dirgha-cli",
        }),
      ).toMatchObject({ ok: true, trust: "ed25519-verified", key_id: "guard-test" });
    } finally {
      if (originalIdentityDir === undefined) delete process.env.DIRGHA_IDENTITY_DIR;
      else process.env.DIRGHA_IDENTITY_DIR = originalIdentityDir;
    }
  });

  it("verify-log --head detects a truncated decision log", async () => {
    const cwd = makeTempDir();
    const auditDir = makeTempDir("dirgha-guard-audit-");
    process.env.DIRGHA_AUDIT_DIR = auditDir;
    const run = async (args: string[]) => {
      const cap = capture();
      try {
        const code = await guardSubcommand.run(args, { cwd });
        return { code, out: cap.text(), err: cap.errText() };
      } finally {
        cap.restore();
      }
    };
    for (const target of ["src/a.ts", "src/b.ts"]) {
      const result = await run([
        "check",
        "--tool=fs_read",
        "--action=read",
        `--target=${target}`,
        "--log=log.jsonl",
      ]);
      expect(result.code).toBe(0);
    }
    const logPath = join(cwd, "log.jsonl");
    const records = readFileSync(logPath, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    const seed = Buffer.alloc(32, 0x44);
    const pinKey = toPrivateKeyObject(seed);
    const pinPublic = toPublicKeyObject(pinKey);
    const pin = createGuardDecisionLogHead(records, pinKey, {
      keyId: "pin-key",
      issuedAt: "2026-12-19T00:00:00Z",
    });
    writeFileSync(join(cwd, "head.json"), JSON.stringify(pin), "utf8");
    writeFileSync(
      join(cwd, "trust-store.json"),
      JSON.stringify({
        schema: "dirgha.trust-store/v1",
        keys: [
          {
            key_id: "pin-key",
            algorithm: "Ed25519",
            public_key: publicKeyRawBytes(pinPublic).toString("base64"),
            status: "active",
          },
        ],
      }),
      "utf8",
    );

    const pinned = await run([
      "verify-log",
      "log.jsonl",
      "--head=head.json",
      "--trust-store=trust-store.json",
      "--json",
    ]);
    expect(pinned.code).toBe(0);
    expect(JSON.parse(pinned.out)).toMatchObject({ valid: true, count: 2 });

    writeFileSync(logPath, readFileSync(logPath, "utf8").trim().split("\n")[0] + "\n", "utf8");
    const truncated = await run([
      "verify-log",
      "log.jsonl",
      "--head=head.json",
      "--trust-store=trust-store.json",
      "--json",
    ]);
    expect(truncated.code).toBe(1);
    expect(JSON.parse(truncated.out)).toMatchObject({
      valid: false,
      reason: "head_mismatch",
      count: 1,
    });
  });

  it("rejects unknown guard subcommands with exit 2", async () => {
    const cap = capture();
    let code: number;
    try {
      code = await guardSubcommand.run(["nope"], { cwd: "." });
    } finally {
      cap.restore();
    }
    expect(code).toBe(2);
    expect(cap.errText()).toContain('Unknown guard subcommand: "nope"');
  });
});
