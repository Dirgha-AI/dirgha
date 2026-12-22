/**
 * Runtime permission engine decision receipts: a `PermissionDecision` from
 * `createRuntimePermissionEngine` or `createHeadlessPermissionEngine` becomes
 * a canonical Guard decision, is appended through the shared decision log, and
 * its `guard.decision` receipt verifies offline. A receipt/log write failure
 * fails closed with `guard.audit_unavailable`.
 *
 * Ownership: `check` / `checkCall` never append; only `enforce*` does, exactly
 * once per evaluation. The Guard adapter's `enforce` owns receipts for
 * GuardEngine decisions and never calls these engines, so no decision is
 * receipted twice.
 */

import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildGuardDecisionReceiptPayload,
  buildRuntimeGuardDecision,
  createGuard,
  createGuardAdapter,
  createGuardDecisionLog,
  GUARD_DECISION_RECEIPT_KIND,
  HEADLESS_POLICY_MODULE,
  RUNTIME_PERMISSION_MODULE,
  RUNTIME_PERMISSION_RULE_ALLOW,
  RUNTIME_PERMISSION_RULE_ASK,
  RUNTIME_PERMISSION_RULE_DENY,
  runtimePermissionPolicyVersion,
  verifyDecisionLogFile,
  verifyGuardDecisionReceipt,
  type GuardCall,
  type GuardDecisionLog,
} from "../index.js";
import { createRuntimePermissionEngine } from "../../lokahi-runtime.js";
import { createHeadlessPermissionEngine } from "../../headless-policy.js";
import { PROFILE_PRESETS } from "../../modules-config.js";
import type { ToolCall } from "../../../kernel/types.js";
import {
  TrustStore,
  publicKeyRawBytes,
  toPrivateKeyObject,
  toPublicKeyObject,
} from "../../../receipts/index.js";

const tempDirs: string[] = [];

function makeTempDir(prefix = "dirgha-runtime-receipts-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

const KEY_ID = "runtime-receipts-test-2026";
const seed = Buffer.alloc(32, 0x3d);
const privateKey = toPrivateKeyObject(seed);
const publicKey = toPublicKeyObject(privateKey);
const signer = { keyId: KEY_ID, privateKey: seed };

function trust(): TrustStore {
  const store = new TrustStore();
  store.addKey(KEY_ID, publicKeyRawBytes(publicKey));
  return store;
}

/** In-memory log that counts every appended line. */
function countingLog(): { log: GuardDecisionLog; lines: string[] } {
  const lines: string[] = [];
  const log = createGuardDecisionLog({
    writer: async (line) => {
      lines.push(line);
    },
    receipts: { signer },
  });
  return { log, lines };
}

const call = (name: string, input: unknown): ToolCall => ({
  id: `call-${name}`,
  name,
  input,
});

describe("runtime permission decisions", () => {
  it("maps allow, ask and deny onto the canonical Guard vocabulary", () => {
    const allow = buildRuntimeGuardDecision({
      decision: { allowed: true, reason: "read inside cwd", requiresApproval: false },
      call: { tool: "fs_read", action: "read", target: "src/a.ts" },
      module: RUNTIME_PERMISSION_MODULE,
    });
    // No engine rule ids -> frozen fallback id for the effect.
    expect(allow.effect).toBe("allow");
    expect(allow.ruleIds).toEqual([RUNTIME_PERMISSION_RULE_ALLOW]);

    const ask = buildRuntimeGuardDecision({
      decision: {
        allowed: true,
        reason: "write inside cwd",
        requiresApproval: true,
        ruleIds: ["write-inside-cwd"],
      },
      call: { tool: "fs_write", action: "write", target: "src/a.ts" },
      module: RUNTIME_PERMISSION_MODULE,
    });
    expect(ask.effect).toBe("ask");
    expect(ask.allowed).toBe(true);
    expect(ask.requiresApproval).toBe(true);
    // Existing engine rule ids are preserved, not replaced by the fallback.
    expect(ask.ruleIds).toEqual(["write-inside-cwd"]);
    expect(ask.trace.decisiveRuleId).toBe("write-inside-cwd");

    // An approval-gated decision with no engine rule ids uses the frozen ask rule.
    const askFallback = buildRuntimeGuardDecision({
      decision: { allowed: true, reason: "write inside cwd", requiresApproval: true },
      call: { tool: "fs_write", action: "write", target: "src/a.ts" },
      module: RUNTIME_PERMISSION_MODULE,
    });
    expect(askFallback.effect).toBe("ask");
    expect(askFallback.ruleIds).toEqual([RUNTIME_PERMISSION_RULE_ASK]);

    const deny = buildRuntimeGuardDecision({
      decision: { allowed: false, reason: "blocked", requiresApproval: false },
      call: { tool: "shell", action: "exec", target: "rm -rf /" },
      module: RUNTIME_PERMISSION_MODULE,
    });
    expect(deny.effect).toBe("deny");
    expect(deny.allowed).toBe(false);
    expect(deny.ruleIds).toEqual([RUNTIME_PERMISSION_RULE_DENY]);
  });

  it("produces a deterministic policy token and receipt payload", () => {
    const input = {
      decision: { allowed: true, reason: "read", requiresApproval: false },
      call: { tool: "fs_read", action: "read", target: "src/a.ts" },
      module: RUNTIME_PERMISSION_MODULE,
    } as const;
    const first = buildRuntimeGuardDecision(input);
    const second = buildRuntimeGuardDecision(input);
    expect(first.policyVersion).toBe(second.policyVersion);
    expect(first.policyVersion).toMatch(/^runtime-permission\.v1\+[0-9a-f]{16}$/);
    expect(first.trace.traceId).toBe(second.trace.traceId);
    expect(
      buildGuardDecisionReceiptPayload(first, RUNTIME_PERMISSION_MODULE),
    ).toEqual(buildGuardDecisionReceiptPayload(second, RUNTIME_PERMISSION_MODULE));
    expect(
      runtimePermissionPolicyVersion({
        module: RUNTIME_PERMISSION_MODULE,
        ruleIds: first.ruleIds,
        effect: "allow",
        requiresApproval: false,
      }),
    ).toBe(first.policyVersion);
  });
});

describe("runtime engine receipts", () => {
  it("receipts allow, ask and deny from createRuntimePermissionEngine and verifies offline", async () => {
    const dir = makeTempDir();
    const logPath = join(dir, "guard-decisions.jsonl");
    const log = createGuardDecisionLog({ path: logPath, receipts: { signer } });
    const engine = createRuntimePermissionEngine({
      cwd: dir,
      modules: PROFILE_PRESETS.developer,
      wasmLoader: null,
      guardLog: log,
    });

    const allow = await engine.enforceCall(call("fs_read", { path: "src/a.ts" }));
    expect(allow.logged).toBe(true);
    expect(allow.guardDecision.effect).toBe("allow");

    const ask = await engine.enforceCall(call("fs_write", { path: "src/a.ts" }));
    expect(ask.logged).toBe(true);
    expect(ask.guardDecision.effect).toBe("ask");
    expect(ask.decision.allowed).toBe(true);
    expect(ask.decision.requiresApproval).toBe(true);

    const planEngine = createRuntimePermissionEngine({
      cwd: dir,
      modules: PROFILE_PRESETS.developer,
      wasmLoader: null,
      executionMode: "plan",
      guardLog: log,
    });
    const deny = await planEngine.enforceCall(call("fs_write", { path: "src/a.ts" }));
    expect(deny.logged).toBe(true);
    expect(deny.guardDecision.effect).toBe("deny");
    // The engine's own rule id survives the bridge.
    expect(deny.guardDecision.ruleIds).toContain("mode-plan");

    for (const outcome of [allow, ask, deny]) {
      expect(outcome.logRecord?.receipt?.kind).toBe(GUARD_DECISION_RECEIPT_KIND);
      const verified = verifyGuardDecisionReceipt(outcome.logRecord?.receipt, {
        keyResolver: trust().resolver(),
        decision: outcome.guardDecision,
        module: RUNTIME_PERMISSION_MODULE,
      });
      expect(verified).toMatchObject({ ok: true, reason: "ok", trust: "ed25519-verified" });
    }
    // Whole-log verification: chain + embedded receipts + payload binding.
    expect(
      verifyDecisionLogFile(logPath, { keyResolver: trust().resolver() }),
    ).toMatchObject({ valid: true, count: 3 });
  });

  it("receipts allow and deny from createHeadlessPermissionEngine and verifies offline", async () => {
    const dir = makeTempDir();
    const logPath = join(dir, "guard-decisions.jsonl");
    const log = createGuardDecisionLog({ path: logPath, receipts: { signer } });
    const engine = createHeadlessPermissionEngine(dir, {
      wasmLoader: null,
      guardLog: log,
    });

    const allow = await engine.enforceCall(call("fs_read", { path: "math.mjs" }));
    expect(allow.logged).toBe(true);
    expect(allow.guardDecision.effect).toBe("allow");

    const deny = await engine.enforceCall(call("fs_read", { path: ".env" }));
    expect(deny.logged).toBe(true);
    expect(deny.guardDecision.effect).toBe("deny");
    expect(deny.decision.allowed).toBe(false);

    // The headless policy has no approval bus: it only produces allow/deny.
    expect(["allow", "deny"]).toContain(allow.guardDecision.effect);
    expect(["allow", "deny"]).toContain(deny.guardDecision.effect);

    for (const outcome of [allow, deny]) {
      expect(
        verifyGuardDecisionReceipt(outcome.logRecord?.receipt, {
          keyResolver: trust().resolver(),
          decision: outcome.guardDecision,
          module: HEADLESS_POLICY_MODULE,
        }).ok,
      ).toBe(true);
      expect(outcome.logRecord?.module).toBe(HEADLESS_POLICY_MODULE);
    }
    expect(
      verifyDecisionLogFile(logPath, { keyResolver: trust().resolver() }),
    ).toMatchObject({ valid: true, count: 2 });
  });

  it("fails closed to guard.audit_unavailable when the log sink throws", async () => {
    const log = createGuardDecisionLog({
      writer: async () => {
        throw new Error("disk full");
      },
      receipts: { signer },
    });
    const engine = createRuntimePermissionEngine({
      cwd: makeTempDir(),
      modules: PROFILE_PRESETS.developer,
      wasmLoader: null,
      guardLog: log,
    });
    const allow = await engine.enforceCall(call("fs_read", { path: "src/a.ts" }));
    expect(allow.logged).toBe(false);
    expect(allow.auditError).toContain("disk full");
    expect(allow.decision.allowed).toBe(false);
    expect(allow.decision.ruleIds).toEqual(["guard.audit_unavailable"]);
    expect(allow.guardDecision.effect).toBe("deny");
    expect(allow.guardDecision.ruleIds).toEqual(["guard.audit_unavailable"]);

    // ask downgrades too: no approval can be requested for an unrecorded call.
    const ask = await engine.enforceCall(call("fs_write", { path: "src/a.ts" }));
    expect(ask.logged).toBe(false);
    expect(ask.decision.allowed).toBe(false);
    expect(ask.decision.requiresApproval).toBe(false);
    expect(ask.guardDecision.effect).toBe("deny");
  });

  it("keeps an existing deny when the log sink throws", async () => {
    const log = createGuardDecisionLog({
      writer: async () => {
        throw new Error("disk full");
      },
      receipts: { signer },
    });
    const engine = createRuntimePermissionEngine({
      cwd: makeTempDir(),
      modules: PROFILE_PRESETS.developer,
      wasmLoader: null,
      executionMode: "plan",
      guardLog: log,
    });
    const deny = await engine.enforceCall(call("fs_write", { path: "src/a.ts" }));
    expect(deny.logged).toBe(false);
    expect(deny.auditError).toContain("disk full");
    expect(deny.decision.allowed).toBe(false);
    expect(deny.guardDecision.effect).toBe("deny");
    expect(deny.guardDecision.ruleIds).toContain("mode-plan");
  });

  it("fails closed when receipt signing itself fails", async () => {
    const log = createGuardDecisionLog({
      writer: async () => {
        /* unreachable: signing rejects first */
      },
      receipts: { signer: { keyId: "broken", privateKey: Buffer.alloc(4) } },
    });
    const engine = createHeadlessPermissionEngine(makeTempDir(), {
      wasmLoader: null,
      guardLog: log,
    });
    const outcome = await engine.enforceCall(call("fs_read", { path: "math.mjs" }));
    expect(outcome.logged).toBe(false);
    expect(outcome.auditError).toBeDefined();
    expect(outcome.decision.allowed).toBe(false);
    expect(outcome.guardDecision.effect).toBe("deny");
    expect(outcome.guardDecision.ruleIds).toEqual(["guard.audit_unavailable"]);
  });

  it("returns the decision unlogged when no guard log is wired", async () => {
    const dir = makeTempDir();
    const engine = createRuntimePermissionEngine({
      cwd: dir,
      modules: PROFILE_PRESETS.developer,
      wasmLoader: null,
    });
    const outcome = await engine.enforceCall(call("fs_read", { path: "src/a.ts" }));
    expect(outcome.logged).toBe(false);
    expect(outcome.logRecord).toBeUndefined();
    expect(outcome.auditError).toBeUndefined();
    // Nothing was downgraded: the plain decision is returned unchanged.
    expect(outcome.decision.allowed).toBe(true);
    expect(outcome.guardDecision.effect).toBe("allow");
  });

  it("never receipts from the synchronous check paths", async () => {
    const { log, lines } = countingLog();
    const engine = createRuntimePermissionEngine({
      cwd: makeTempDir(),
      modules: PROFILE_PRESETS.developer,
      wasmLoader: null,
      guardLog: log,
    });
    engine.check({ tool: "fs_read", action: "read", target: "src/a.ts" });
    engine.checkCall(call("fs_read", { path: "src/a.ts" }));
    engine.checkCall(call("fs_write", { path: "src/a.ts" }));
    expect(lines).toEqual([]);
    expect(log.records()).toEqual([]);

    // The enforce path owns exactly one append.
    await engine.enforceCall(call("fs_read", { path: "src/a.ts" }));
    expect(lines).toHaveLength(1);
    expect(log.records()).toHaveLength(1);
  });

  it("does not double-receipt when a Guard adapter already owns the decision", async () => {
    const dir = makeTempDir();
    const { log, lines } = countingLog();
    const guard = createGuard({ cwd: dir, homeDir: makeTempDir("home-") });
    const adapter = createGuardAdapter<GuardCall>({
      module: "adapter-test",
      guard,
      log,
      translate: (c) => c,
    });
    const engine = createRuntimePermissionEngine({
      cwd: dir,
      modules: PROFILE_PRESETS.developer,
      wasmLoader: null,
      guardLog: log,
    });

    const guardCall: GuardCall = {
      tool: "fs_read",
      action: "read",
      target: "src/a.ts",
    };
    const adapterOutcome = await adapter.enforce(guardCall);
    expect(adapterOutcome.logged).toBe(true);
    expect(lines).toHaveLength(1);
    expect(log.records()[0]?.module).toBe("adapter-test");

    // The runtime engine was not invoked by the adapter, so it appended nothing.
    expect(log.records()).toHaveLength(1);

    const runtimeOutcome = await engine.enforceCall(call("fs_read", { path: "src/a.ts" }));
    expect(runtimeOutcome.logged).toBe(true);
    expect(lines).toHaveLength(2);
    const records = log.records();
    expect(records[1]?.module).toBe(RUNTIME_PERMISSION_MODULE);
    // Two decisions, two receipts: distinct trace ids, never the same decision
    // receipted twice.
    expect(records[0]?.traceId).not.toBe(records[1]?.traceId);
    expect(new Set(records.map((r) => r.hash)).size).toBe(2);
  });

  it("writes masked-only call material into the log", async () => {
    const dir = makeTempDir();
    const logPath = join(dir, "guard-decisions.jsonl");
    const log = createGuardDecisionLog({ path: logPath, receipts: { signer } });
    const engine = createRuntimePermissionEngine({
      cwd: dir,
      modules: PROFILE_PRESETS.developer,
      wasmLoader: null,
      guardLog: log,
    });
    await engine.enforceCall({
      id: "mask-call",
      name: "fs_read",
      input: { path: "src/a.ts", token: "sk-live-abcdef123456" },
    });
    const text = readFileSync(logPath, "utf8");
    expect(text).not.toContain("sk-live-abcdef123456");
    expect(text).toContain("[MASKED]");
  });
});
