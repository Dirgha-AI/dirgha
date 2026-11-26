import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPolicyEngine, evaluateLokahiGateSync, type LokahiWasmSyncExports } from "../policy.js";

const originalOptOut = process.env.DIRGHA_ALLOW_UNGATED;

afterEach(() => {
  if (originalOptOut === undefined) delete process.env.DIRGHA_ALLOW_UNGATED;
  else process.env.DIRGHA_ALLOW_UNGATED = originalOptOut;
  vi.restoreAllMocks();
});

function fakeWasm(verdict: number): LokahiWasmSyncExports {
  return {
    memory: new WebAssembly.Memory({ initial: 2 }),
    lokahi_alloc: (size) => 1024 + size,
    lokahi_free: () => {},
    lokahi_c_abi_evaluate_utf8: () => verdict,
  };
}

describe("Lokahi WASM gate fail-closed behavior", () => {
  it("denies when wasm is missing", () => {
    expect(evaluateLokahiGateSync("safe", false, null)).toEqual({
      allowed: false,
      reason: "lokahi_gate_unavailable",
    });
  });

  it("denies when loading or evaluation throws", () => {
    expect(evaluateLokahiGateSync("safe", false, () => { throw new Error("load failed"); })).toEqual({
      allowed: false,
      reason: "lokahi_gate_unavailable",
    });
  });

  it("denies a module without an allocator before evaluation", () => {
    const evaluate = vi.fn(() => 1);
    const wasm: LokahiWasmSyncExports = {
      memory: new WebAssembly.Memory({ initial: 2 }),
      lokahi_c_abi_evaluate_utf8: evaluate,
    };
    expect(evaluateLokahiGateSync("safe", false, wasm)).toEqual({
      allowed: false,
      reason: "lokahi_gate_allocator_unavailable",
    });
    expect(evaluate).not.toHaveBeenCalled();
  });

  it("denies an unknown -1 verdict", () => {
    expect(evaluateLokahiGateSync("safe", false, fakeWasm(-1))).toEqual({
      allowed: false,
      reason: "lokahi_gate_unavailable",
    });
  });

  it("strictly fails closed and denies even if DIRGHA_ALLOW_UNGATED is set (no bypass permitted)", () => {
    process.env.DIRGHA_ALLOW_UNGATED = "1";
    expect(evaluateLokahiGateSync("safe", false, null)).toEqual({
      allowed: false,
      reason: "lokahi_gate_unavailable",
    });
  });
});

describe("Declarative policy engine fail-closed defaults", () => {
  it("protects Gateway signing keys even from custom read-allow rules", () => {
    const cwd = mkdtempSync(join(tmpdir(), "dirgha-policy-keys-"));
    try {
      const engine = createPolicyEngine({
        cwd,
        rules: [
          { id: "custom-read", applies: { actions: ["read"] }, effect: "allow", reason: "custom" },
          { id: "custom-exec", applies: { actions: ["exec"] }, effect: "allow", reason: "custom" },
        ],
      });
      const expected = {
        allowed: false,
        requiresApproval: false,
        reason: "audit-credential-protected: Gateway signing keys are inaccessible to tool calls",
      };
      for (const target of [
        "data/keys/lokahi_ed25519.key",
        "./data/keys/../keys/lokahi_ed25519.key",
        "data/keys",
      ]) {
        expect(engine.evaluate({ tool: "read_file", action: "read", target })).toEqual(expected);
      }
      for (const target of [
        "cat ./data/keys/lokahi_ed25519.key",
        "type data\\keys\\lokahi_ed25519.key",
        "python -c \"open('data/keys/lokahi_ed25519.key')\"",
      ]) {
        expect(engine.evaluate({ tool: "shell", action: "exec", target })).toEqual(expected);
      }
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("denies unknown tools/actions with default-deny catch-all", () => {
    const engine = createPolicyEngine({ cwd: process.cwd(), rules: [] });
    // An unrecognized action and tool
    const decision = engine.evaluate({
      tool: "rogue_tool",
      action: "unknown" as any,
      target: "some_target",
    });
    expect(decision).toEqual({
      allowed: false,
      requiresApproval: false,
      reason: "default-deny: unrecognized tool or action without explicit policy permit",
    });
  });
});
