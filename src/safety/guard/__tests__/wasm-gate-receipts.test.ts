/**
 * WASM gate decision receipts: a verdict from the bundled `lokahi_gate.wasm`
 * becomes a canonical Guard decision, is appended through the shared decision
 * log, and its `guard.decision` receipt verifies offline. A receipt/log write
 * failure fails closed with `guard.audit_unavailable`.
 */

import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildGuardDecisionReceiptPayload,
  buildWasmGateGuardDecision,
  createGuardDecisionLog,
  enforceWasmGate,
  GUARD_DECISION_RECEIPT_KIND,
  verifyDecisionLogFile,
  verifyGuardDecisionLogHead,
  verifyGuardDecisionReceipt,
  WASM_GATE_MODULE,
  type GuardCall,
} from "../index.js";
import { evaluateLokahiGateSync } from "../../policy.js";
import {
  TrustStore,
  publicKeyRawBytes,
  toPrivateKeyObject,
  toPublicKeyObject,
} from "../../../receipts/index.js";

const tempDirs: string[] = [];

function makeTempDir(prefix = "dirgha-wasm-gate-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

const KEY_ID = "wasm-gate-test-2026";
const seed = Buffer.alloc(32, 0x5c);
const privateKey = toPrivateKeyObject(seed);
const publicKey = toPublicKeyObject(privateKey);
const signer = { keyId: KEY_ID, privateKey: seed };

function trust(): TrustStore {
  const store = new TrustStore();
  store.addKey(KEY_ID, publicKeyRawBytes(publicKey));
  return store;
}

const ALLOW_CALL: GuardCall = { tool: "fs_read", action: "read", target: "read:src/a.ts" };
const DENY_CALL: GuardCall = { tool: "shell", action: "exec", target: "rm -rf /" };

/** The real bundled gate (no injected loader). */
function realGate(target: string, critical = false) {
  return evaluateLokahiGateSync(target, critical);
}

describe("WASM gate decisions", () => {
  it("runs the real bundled gate and maps the verdict onto frozen rule ids", () => {
    const allowed = realGate(ALLOW_CALL.target);
    expect(allowed.allowed).toBe(true);
    const allowDecision = buildWasmGateGuardDecision({ call: ALLOW_CALL, gate: allowed });
    expect(allowDecision.effect).toBe("allow");
    expect(allowDecision.allowed).toBe(true);
    expect(allowDecision.ruleIds).toEqual(["lokahi_gate_allow"]);
    expect(allowDecision.policyVersion).toMatch(/^lokahi-gate-wasm\.v1\+[0-9a-f]{16}$/);

    const denied = realGate(DENY_CALL.target);
    expect(denied.allowed).toBe(false);
    const denyDecision = buildWasmGateGuardDecision({ call: DENY_CALL, gate: denied });
    expect(denyDecision.effect).toBe("deny");
    expect(denyDecision.ruleIds).toEqual(["lokahi_gate_denied"]);
    expect(denyDecision.trace.decisiveRuleId).toBe("lokahi_gate_denied");
  });

  it("fails closed for a malformed call", () => {
    const decision = buildWasmGateGuardDecision({
      call: { tool: "", action: "fly", target: "" },
      gate: realGate(ALLOW_CALL.target),
    });
    expect(decision.effect).toBe("deny");
    expect(decision.ruleIds).toEqual(["guard.invalid_call"]);
  });

  it("emits a guard.decision receipt through the shared log and verifies offline", async () => {
    const logPath = join(makeTempDir(), "guard-decisions.jsonl");
    const log = createGuardDecisionLog({ path: logPath, receipts: { signer } });
    const gate = realGate(DENY_CALL.target);
    const outcome = await enforceWasmGate({ call: DENY_CALL, gate, log });
    expect(outcome.logged).toBe(true);
    const receipt = outcome.logRecord?.receipt;
    expect(receipt).toBeDefined();
    expect(receipt!.kind).toBe(GUARD_DECISION_RECEIPT_KIND);

    const verified = verifyGuardDecisionReceipt(receipt, {
      keyResolver: trust().resolver(),
      decision: outcome.decision,
      module: WASM_GATE_MODULE,
    });
    expect(verified.ok).toBe(true);
    expect(verified.payload?.module).toBe(WASM_GATE_MODULE);
    expect(verified.payload?.verdict).toBe("deny");

    // Whole-log verification: chain + embedded receipt + payload binding.
    const logVerification = verifyDecisionLogFile(logPath, {
      keyResolver: trust().resolver(),
    });
    expect(logVerification).toMatchObject({ valid: true, count: 1 });

    // A signed head pin over the gate record also verifies.
    const pin = log.headPin({ issuedAt: "2026-12-22T00:00:00.000Z" })!;
    expect(
      verifyGuardDecisionLogHead(pin, { keyResolver: trust().resolver() }),
    ).toMatchObject({ ok: true, count: 1, head: outcome.logRecord!.hash });
    expect(
      verifyDecisionLogFile(logPath, { head: pin, keyResolver: trust().resolver() }),
    ).toMatchObject({ valid: true, count: 1 });
  });

  it("receipts an allow verdict from the real gate", async () => {
    const logPath = join(makeTempDir(), "guard-decisions.jsonl");
    const log = createGuardDecisionLog({ path: logPath, receipts: { signer } });
    const outcome = await enforceWasmGate({
      call: ALLOW_CALL,
      gate: realGate(ALLOW_CALL.target),
      log,
    });
    expect(outcome.logged).toBe(true);
    expect(outcome.decision.effect).toBe("allow");
    expect(
      verifyGuardDecisionReceipt(outcome.logRecord?.receipt, {
        keyResolver: trust().resolver(),
        decision: outcome.decision,
        module: WASM_GATE_MODULE,
      }).ok,
    ).toBe(true);
  });

  it("produces the same receipt payload bytes for the same gate verdict", () => {
    const gate = realGate(DENY_CALL.target);
    const decision = buildWasmGateGuardDecision({ call: DENY_CALL, gate });
    expect(buildGuardDecisionReceiptPayload(decision, WASM_GATE_MODULE)).toEqual(
      buildGuardDecisionReceiptPayload(
        buildWasmGateGuardDecision({ call: DENY_CALL, gate }),
        WASM_GATE_MODULE,
      ),
    );
  });

  it("fails closed with guard.audit_unavailable when the log write fails", async () => {
    const log = createGuardDecisionLog({
      writer: async () => {
        throw new Error("disk full");
      },
      receipts: { signer },
    });
    const allowOutcome = await enforceWasmGate({
      call: ALLOW_CALL,
      gate: realGate(ALLOW_CALL.target),
      log,
    });
    expect(allowOutcome.logged).toBe(false);
    expect(allowOutcome.auditError).toContain("disk full");
    expect(allowOutcome.decision.effect).toBe("deny");
    expect(allowOutcome.decision.ruleIds).toEqual(["guard.audit_unavailable"]);

    const denyOutcome = await enforceWasmGate({
      call: DENY_CALL,
      gate: realGate(DENY_CALL.target),
      log,
    });
    expect(denyOutcome.logged).toBe(false);
    expect(denyOutcome.decision.effect).toBe("deny");
    expect(denyOutcome.decision.ruleIds).toEqual(["lokahi_gate_denied"]);
  });

  it("fails closed when receipt signing itself fails", async () => {
    const log = createGuardDecisionLog({
      writer: async () => {
        /* unreachable: signing rejects first */
      },
      receipts: { signer: { keyId: "broken", privateKey: Buffer.alloc(4) } },
    });
    const outcome = await enforceWasmGate({
      call: ALLOW_CALL,
      gate: realGate(ALLOW_CALL.target),
      log,
    });
    expect(outcome.logged).toBe(false);
    expect(outcome.auditError).toBeDefined();
    expect(outcome.decision.effect).toBe("deny");
    expect(outcome.decision.ruleIds).toEqual(["guard.audit_unavailable"]);
  });

  it("returns the decision unlogged when no log is configured", async () => {
    const outcome = await enforceWasmGate({
      call: DENY_CALL,
      gate: realGate(DENY_CALL.target),
    });
    expect(outcome.logged).toBe(false);
    expect(outcome.decision.effect).toBe("deny");
  });

  it("writes masked-only material into the log", async () => {
    const logPath = join(makeTempDir(), "guard-decisions.jsonl");
    const log = createGuardDecisionLog({ path: logPath, receipts: { signer } });
    await enforceWasmGate({
      call: {
        tool: "shell",
        action: "exec",
        target: "rm -rf /",
        inputs: { token: "sk-live-abcdef123456" },
      },
      gate: realGate(DENY_CALL.target),
      log,
    });
    const text = readFileSync(logPath, "utf8");
    expect(text).not.toContain("sk-live-abcdef123456");
    expect(text).toContain("[MASKED]");
  });
});
