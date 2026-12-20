// Dirgha v2 — Firefox/Chrome MV3 Background Service Worker, In-Browser WASM Gate & Native Host Bridge
// Loads `lokahi_gate.wasm` (`lokahi_c_abi_evaluate_utf8`) directly in the browser extension and bridges to `ai.dirgha.native_host`.

const runtimeApi = globalThis.browser?.runtime || globalThis.chrome?.runtime;
const NATIVE_HOST_ID = "ai.dirgha.native_host";

let wasmInstancePromise = null;

/**
 * Instantiate `lokahi_gate.wasm` inside the MV3 Service Worker for `<1 ms` local C-ABI pre-filtering.
 */
async function getLokahiWasmExports() {
  if (wasmInstancePromise) return wasmInstancePromise;
  wasmInstancePromise = (async () => {
    try {
      const wasmUrl = runtimeApi?.getURL ? runtimeApi.getURL("lokahi_gate.wasm") : "lokahi_gate.wasm";
      const resp = await fetch(wasmUrl);
      const bytes = await resp.arrayBuffer();
      const { instance } = await WebAssembly.instantiate(bytes, {});
      return instance.exports;
    } catch (_err) {
      return null;
    }
  })();
  return wasmInstancePromise;
}

/**
 * Evaluate a UTF-8 command/URL payload locally in `<1 ms` using `lokahi_gate.wasm`.
 * Fails closed (`false`) if WASM is missing, throws, or returns an unknown verdict.
 */
async function evaluateLocalWasmGate(payload, isS2Critical = false) {
  try {
    const exports = await getLokahiWasmExports();
    if (!exports || typeof exports.lokahi_c_abi_evaluate_utf8 !== "function" || !(exports.memory instanceof WebAssembly.Memory)) {
      return false;
    }
    const alloc = exports.lokahi_alloc || exports.alloc || exports.malloc;
    if (typeof alloc !== "function") return false;
    const encoded = new TextEncoder().encode(payload);
    const ptr = alloc(encoded.length);
    if (!Number.isInteger(ptr) || ptr < 0 || ptr + encoded.length > exports.memory.buffer.byteLength) {
      return false;
    }
    try {
      const view = new Uint8Array(exports.memory.buffer, ptr, encoded.length);
      view.set(encoded);
      const code = exports.lokahi_c_abi_evaluate_utf8(ptr, encoded.length, isS2Critical ? 1 : 0);
      return code === 1;
    } finally {
      if (typeof alloc === "function" && typeof exports.lokahi_free === "function") {
        try {
          exports.lokahi_free(ptr, encoded.length);
        } catch (_e) {
          // ignore free error
        }
      }
    }
  } catch (_err) {
    return false;
  }
}

/**
 * Send a JSON-RPC 2.0 request to the Rust `dirgha-native-host` binary over Native Messaging.
 */
async function callNativeKernel(method, params) {
  if (!runtimeApi || !runtimeApi.sendNativeMessage) {
    throw new Error("WebExtensions nativeMessaging permission not available");
  }
  return runtimeApi.sendNativeMessage(NATIVE_HOST_ID, {
    jsonrpc: "2.0",
    id: Date.now(),
    method,
    params,
  });
}

/**
 * Execute an authenticated in-session fetch (`fetch_via_session`, harvested from a browser-automation extension),
 * gated first by in-browser `lokahi_gate.wasm` and then logged in the Rust micro-kernel `AuditLedger`.
 */
function nativeApprovalFields(value) {
  if (!value || typeof value !== "object") return null;
  const { approval_signature_hex, approver_public_key_hex, approval_issued_at_unix_ms, approval_nonce } = value;
  if (typeof approval_signature_hex !== "string" || !/^[0-9a-f]{128}$/.test(approval_signature_hex)) return null;
  if (typeof approver_public_key_hex !== "string" || !/^[0-9a-f]{64}$/.test(approver_public_key_hex)) return null;
  if (!Number.isSafeInteger(approval_issued_at_unix_ms) || approval_issued_at_unix_ms < 0) return null;
  if (typeof approval_nonce !== "string" || !/^[0-9a-f]{32}$/.test(approval_nonce)) return null;
  return { approval_signature_hex, approver_public_key_hex, approval_issued_at_unix_ms, approval_nonce };
}

async function fetchViaSession(url, options = {}) {
  const method = String(options.method || "GET").toUpperCase();
  const payload = `${method} ${url}`;
  const isS2 = method !== "GET";
  const approval = isS2 ? nativeApprovalFields(options.approval) : null;
  if (isS2 && !approval) {
    return {
      ok: false,
      blocked_by_lokahi: true,
      verdict: { Deny: { rule_id: "RULE-18-S2-APPROVAL-REQUIRED", reason: "A complete native signed S2 approval is required" } },
    };
  }

  // 1. Fast `<1 ms` in-browser WASM payload pre-check; Rust remains the S2 authority.
  const wasmAllowed = await evaluateLocalWasmGate(payload, false);
  if (wasmAllowed === false) {
    return {
      ok: false,
      blocked_by_lokahi_wasm: true,
      verdict: { Deny: { rule_id: "Lokahi-WASM-C-ABI", reason: "Blocked by in-browser lokahi_gate.wasm" } },
    };
  }

  // 2. Native Host verification + BLAKE3/Ed25519 audit ledger append
  let gateCheck;
  try {
    gateCheck = await callNativeKernel("lokahi_verify_action", {
      tool_name: "fetch_via_session",
      payload,
      safety_class: isS2 ? "S2HardwareOrCritical" : "S0ReadOnly",
      human_signature_verified: false,
      approval_wait_ms: 0,
      ...(approval || {}),
      joint_velocity_rad_s: null,
      max_joint_velocity_limit: null,
    });
  } catch (error) {
    return { ok: false, blocked_by_lokahi: true, error: String(error) };
  }

  if (!gateCheck?.result?.allowed) {
    return {
      ok: false,
      blocked_by_lokahi: true,
      verdict: gateCheck?.result?.verdict,
    };
  }

  const resp = await fetch(url, {
    method,
    headers: options.headers || {},
    body: options.body,
    credentials: "include",
  });
  const bodyText = await resp.text();
  return {
    ok: resp.ok,
    status: resp.status,
    bodyText,
  };
}

if (runtimeApi && runtimeApi.onMessage) {
  runtimeApi.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg.type === "DIRGHA_FETCH_VIA_SESSION") {
      fetchViaSession(msg.url, msg.options).then(sendResponse);
      return true;
    }
    if (msg.type === "DIRGHA_WASM_RED_TEAM_50") {
      getLokahiWasmExports().then((exp) => {
        const score = exp?.lokahi_wasm_run_red_team_50 ? exp.lokahi_wasm_run_red_team_50() : -1;
        sendResponse({ ok: score === 50, passed: score });
      });
      return true;
    }
    if (msg.type === "DIRGHA_RPC") {
      callNativeKernel(msg.method, msg.params).then(sendResponse);
      return true;
    }
    return false;
  });
}
