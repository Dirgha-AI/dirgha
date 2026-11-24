import { describe, it, expect } from "vitest";
import {
  evaluateLokahiGateSync,
  type LokahiWasmSyncExports,
} from "../policy.js";

interface FakeOptions {
  allocator?: (size: number) => number;
  free?: (ptr: number, size: number) => void;
  bufferSize?: number;
}

function fakeWasm(verdict: number, opts: FakeOptions = {}) {
  const buffer = new ArrayBuffer(opts.bufferSize ?? 65536 + 4096);
  const calls: Array<{ ptr: number; len: number; isS2Critical: number }> = [];
  const wasm: LokahiWasmSyncExports = {
    memory: { buffer, grow: () => 0 },
    lokahi_c_abi_evaluate_utf8: (ptr, len, isS2Critical) => {
      calls.push({ ptr, len, isS2Critical });
      return verdict;
    },
  };
  if (opts.allocator) wasm.lokahi_alloc = opts.allocator;
  if (opts.free) wasm.lokahi_free = opts.free;
  return { wasm, calls, buffer };
}

describe("evaluateLokahiGateSync verdicts", () => {
  it("allows only on verdict 1, with the allow reason", () => {
    expect(evaluateLokahiGateSync("read:src/a.ts", false, fakeWasm(1).wasm)).toEqual({
      allowed: true,
      reason: "lokahi_gate_allow",
    });
  });

  it("denies on verdict 0", () => {
    expect(evaluateLokahiGateSync("rm -rf /", true, fakeWasm(0).wasm)).toEqual({
      allowed: false,
      reason: "lokahi_gate_denied",
    });
  });

  it("fails closed on an unknown verdict", () => {
    for (const verdict of [2, -1, 42]) {
      expect(evaluateLokahiGateSync("x", false, fakeWasm(verdict).wasm)).toEqual({
        allowed: false,
        reason: "lokahi_gate_unavailable",
      });
    }
  });

  it("fails closed when the gate is missing or its loader throws", () => {
    expect(evaluateLokahiGateSync("x", false, null)).toEqual({
      allowed: false,
      reason: "lokahi_gate_unavailable",
    });
    expect(
      evaluateLokahiGateSync("x", false, () => {
        throw new Error("boom");
      })
    ).toEqual({ allowed: false, reason: "lokahi_gate_unavailable" });
  });

  it("fails closed on a malformed gate (no memory or no evaluate export)", () => {
    const broken = {
      memory: undefined,
      lokahi_c_abi_evaluate_utf8: () => 1,
    } as unknown as LokahiWasmSyncExports;
    expect(evaluateLokahiGateSync("x", false, broken).allowed).toBe(false);
  });

  it("fails closed when the allocator returns an invalid pointer", () => {
    for (const bad of [-1, 1.5, 65536 + 4096]) {
      const gate = fakeWasm(1, { allocator: () => bad }).wasm;
      expect(evaluateLokahiGateSync("payload", false, gate)).toEqual({
        allowed: false,
        reason: "lokahi_gate_memory_unavailable",
      });
    }
  });

  it("writes the UTF-8 payload at the allocated pointer and reports S2", () => {
    let seen = "";
    const allocator = (_size: number) => 1024;
    const { wasm, buffer } = fakeWasm(1, { allocator });
    wasm.lokahi_c_abi_evaluate_utf8 = (ptr, len, isS2) => {
      seen = Buffer.from(new Uint8Array(buffer, ptr, len)).toString("utf8");
      return isS2 === 1 ? 1 : 0;
    };
    expect(evaluateLokahiGateSync("héllo", true, wasm).allowed).toBe(true);
    expect(seen).toBe("héllo");
    expect(evaluateLokahiGateSync("héllo", false, wasm).allowed).toBe(false);
  });

  it("still returns the verdict when free throws", () => {
    const gate = fakeWasm(0, {
      allocator: () => 0,
      free: () => {
        throw new Error("free failed");
      },
    }).wasm;
    expect(evaluateLokahiGateSync("x", false, gate)).toEqual({
      allowed: false,
      reason: "lokahi_gate_denied",
    });
  });
});
