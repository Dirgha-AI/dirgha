import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { describe, expect, it } from "vitest";

type ExtensionMessage = { type: string; url?: string; options?: Record<string, unknown> };
type ExtensionResponse = Record<string, unknown>;
type MessageListener = (message: ExtensionMessage, sender: unknown, respond: (response: ExtensionResponse) => void) => boolean;

const source = readFileSync(fileURLToPath(new URL("../../../extensions/firefox-mv3/background.js", import.meta.url)), "utf8");
const approval = {
  approval_signature_hex: "a".repeat(128),
  approver_public_key_hex: "b".repeat(64),
  approval_issued_at_unix_ms: 1_700_000_000_000,
  approval_nonce: "c".repeat(32),
};

function loadWorker(nativeResult: Record<string, unknown> = { result: { allowed: true, verdict: { Allow: { rule_checked: "TEST" } } } }) {
  let listener: MessageListener | undefined;
  const nativeCalls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const actionFetches: Array<{ url: string; options: Record<string, unknown> }> = [];
  const memory = new WebAssembly.Memory({ initial: 1 });
  const runtime = {
    getURL: (name: string) => `moz-extension://test/${name}`,
    sendNativeMessage: async (_host: string, request: { method: string; params: Record<string, unknown> }) => {
      nativeCalls.push({ method: request.method, params: request.params });
      if (nativeResult instanceof Error) throw nativeResult;
      return nativeResult;
    },
    onMessage: { addListener: (value: MessageListener) => { listener = value; } },
  };
  vm.runInNewContext(source, {
    browser: { runtime },
    TextEncoder,
    WebAssembly: {
      Memory: WebAssembly.Memory,
      instantiate: async () => ({
        instance: {
          exports: {
            memory,
            lokahi_alloc: () => 1024,
            lokahi_free: () => {},
            lokahi_c_abi_evaluate_utf8: () => 1,
          },
        },
      }),
    },
    fetch: async (url: string, options: Record<string, unknown> = {}) => {
      if (url.endsWith("lokahi_gate.wasm")) return new Response(new Uint8Array([0]));
      actionFetches.push({ url, options });
      return new Response("ok", { status: 200 });
    },
  });

  return {
    nativeCalls,
    actionFetches,
    send: (message: ExtensionMessage) => new Promise<ExtensionResponse>((resolve, reject) => {
      if (!listener?.(message, {}, resolve)) reject(new Error("Extension did not handle message"));
    }),
  };
}

describe("Firefox native approval boundary", () => {
  it("denies ribbon-only and partial approvals without native dispatch or fetch", async () => {
    for (const options of [
      { method: "POST", humanApproved: true },
      { method: "POST", humanApproved: true, approval: { approval_nonce: approval.approval_nonce } },
    ]) {
      const worker = loadWorker();
      const response = await worker.send({ type: "DIRGHA_FETCH_VIA_SESSION", url: "https://example.com", options });
      expect(response.ok).toBe(false);
      expect(response.blocked_by_lokahi).toBe(true);
      expect(worker.nativeCalls).toHaveLength(0);
      expect(worker.actionFetches).toHaveLength(0);
    }
  });

  it("forwards complete native approval fields unchanged and keeps Rust authoritative", async () => {
    const worker = loadWorker();
    const response = await worker.send({
      type: "DIRGHA_FETCH_VIA_SESSION",
      url: "https://example.com",
      options: { method: "post", approval, humanApproved: false },
    });
    expect(response.ok).toBe(true);
    expect(worker.nativeCalls).toHaveLength(1);
    expect(worker.nativeCalls[0].params).toMatchObject({
      tool_name: "fetch_via_session",
      payload: "POST https://example.com",
      safety_class: "S2HardwareOrCritical",
      human_signature_verified: false,
      ...approval,
    });
    expect(worker.actionFetches).toHaveLength(1);
    expect(worker.actionFetches[0].options.method).toBe("POST");
  });

  it("never fetches after native denial or transport failure", async () => {
    const denied = loadWorker({ result: { allowed: false, verdict: { Deny: { rule_id: "RULE-18", reason: "denied" } } } });
    const denial = await denied.send({
      type: "DIRGHA_FETCH_VIA_SESSION",
      url: "https://example.com",
      options: { method: "POST", approval },
    });
    expect(denial.ok).toBe(false);
    expect(denied.actionFetches).toHaveLength(0);

    const failed = loadWorker(new Error("native host unavailable"));
    const failure = await failed.send({
      type: "DIRGHA_FETCH_VIA_SESSION",
      url: "https://example.com",
      options: { method: "POST", approval },
    });
    expect(failure.ok).toBe(false);
    expect(failed.actionFetches).toHaveLength(0);
  });

  it("preserves GET behavior without an approval object", async () => {
    const worker = loadWorker();
    const response = await worker.send({ type: "DIRGHA_FETCH_VIA_SESSION", url: "https://example.com" });
    expect(response.ok).toBe(true);
    expect(worker.nativeCalls[0].params.safety_class).toBe("S0ReadOnly");
    expect(worker.actionFetches).toHaveLength(1);
  });
});
