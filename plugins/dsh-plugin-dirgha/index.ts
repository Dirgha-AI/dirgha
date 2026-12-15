/**
 * `dsh-plugin-dirgha` — Cordis bundle plugin for DeepSeek Harness
 * (`deepseek-ai/deepseek-harness`, dsh 0.3 plugin API).
 *
 * Registers two waterfall hooks:
 *
 * 1. `agent/pre-step` — masks API keys and tokens (`sk-…`, `ghp_…`, `AKIA…`)
 *    in the messages a step enters with, replacing each secret with a stable
 *    `<SECRET_HANDLE_NN>` placeholder. The step's message list is frozen by
 *    dsh, so the hook returns a new `{ kind: "enter", messages }` decision
 *    instead of mutating in place. Masking runs on the decision `next()`
 *    produces, i.e. on exactly the messages the step will use.
 *
 * 2. `tools/pre-execute` — evaluates each tool call's string arguments through
 *    the compiled `lokahi_gate.wasm` C-ABI export
 *    `lokahi_c_abi_evaluate_utf8`. The gate matches raw command text, so every
 *    string leaf of the parsed arguments is evaluated as-is; wrapping them in
 *    JSON lets `{"command":"sudo rm -fr /"}` slip past the patterns that deny
 *    the raw string. A call is allowed only when every string passes. In
 *    `strict` mode (the default) a denied verdict or an unavailable gate
 *    returns `{ kind: "deny", reason }`, which the tool pipeline records as
 *    the model-facing refusal. In `audit` mode the hook only observes and
 *    always continues with `next()`.
 *
 * Fail-closed: missing, corrupt, or incomplete WASM denies every tool call in
 * strict mode. There is no configuration flag or environment variable that
 * bypasses the gate. The hook never throws, so one bad plugin cannot abort a
 * step or a tool batch.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

export interface DirghaCordisConfig {
  /** Override path for `lokahi_gate.wasm`; defaults to the copy packaged in this repo. */
  wasmPath?: string;
  /**
   * `strict` (default): deny tool calls when the gate rejects them or cannot
   * run. `audit`: evaluate and continue regardless of the verdict.
   */
  lokahiMode?: "strict" | "audit";
  /** Mask API keys in step messages. Defaults to true. */
  privacyFlowMasking?: boolean;
}

interface LokahiWasmExports {
  memory: WebAssembly.Memory;
  lokahi_wasm_run_red_team_50: () => number;
  lokahi_c_abi_evaluate_utf8: (ptr: number, len: number, isS2Critical: number) => number;
  lokahi_alloc?: (size: number) => number;
  alloc?: (size: number) => number;
  malloc?: (size: number) => number;
}

/**
 * Collect string leaves from parsed tool arguments (skipping object keys and
 * non-string scalars). Bounded so a huge tool payload cannot stall the hook.
 */
export function toolArgumentTexts(value: unknown, out: string[] = [], seen = new Set<unknown>()): string[] {
  if (out.length >= MAX_ARGUMENT_STRINGS) return out;
  if (typeof value === "string") {
    if (value.length > 0) out.push(value);
    return out;
  }
  if (!value || typeof value !== "object") return out;
  if (seen.has(value)) return out;
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) toolArgumentTexts(item, out, seen);
  } else {
    for (const item of Object.values(value as Record<string, unknown>)) toolArgumentTexts(item, out, seen);
  }
  return out;
}

/**
 * Evaluate all string leaves of a tool call's arguments. A call with no string
 * arguments is probed with the empty string so a missing/unavailable gate still
 * fails closed in strict mode. Denied if any string is denied.
 */
export async function evaluateToolCall(exec: unknown, wasmPath?: string): Promise<boolean> {
  const args = (exec as { arguments?: unknown } | null | undefined)?.arguments;
  const texts = toolArgumentTexts(args);
  const probes = texts.length > 0 ? texts : [""];
  for (const text of probes) {
    if (!(await evaluateWithLokahiWasm(text, false, wasmPath))) return false;
  }
  return true;
}

/** dsh 0.3 `PreToolDecision` (the subset this plugin produces). */
type PreToolDecision =
  | { kind: "allow" }
  | { kind: "deny"; reason: string }
  | { kind: "cancel" }
  | { kind: "ask"; reason?: string };

/** dsh 0.3 `agent/pre-step` decision (the subset this plugin inspects). */
interface PreStepDecision {
  kind: string;
  messages?: unknown;
}

interface MessagePart {
  type?: string;
  text?: string;
  [key: string]: unknown;
}

interface MessageLike {
  content?: string | MessagePart[];
  [key: string]: unknown;
}

const SECRET_PATTERN = /\b(sk-[A-Za-z0-9_-]{10,}|ghp_[A-Za-z0-9]{10,}|AKIA[A-Z0-9]{12,})\b/g;
const MAX_ARGUMENT_STRINGS = 64;

let cachedWasmExports: LokahiWasmExports | null = null;
let cachedWasmPath: string | null = null;

/**
 * Load and instantiate `lokahi_gate.wasm` (`wasm32-unknown-unknown`) once per
 * process. Returns null when the module is absent.
 */
export async function loadLokahiWasm(customPath?: string): Promise<LokahiWasmExports | null> {
  const pluginRoot = path.dirname(fileURLToPath(import.meta.url));
  const packageRoot = path.resolve(pluginRoot, "../..");
  // A published/linked package ships its own copy beside index.ts; a source
  // checkout keeps the canonical file under extensions/firefox-mv3.
  const defaultPath = fs.existsSync(path.join(pluginRoot, "lokahi_gate.wasm"))
    ? path.join(pluginRoot, "lokahi_gate.wasm")
    : path.join(packageRoot, "extensions/firefox-mv3/lokahi_gate.wasm");
  const wasmPath = customPath ? path.resolve(customPath) : defaultPath;
  if (cachedWasmExports && cachedWasmPath === wasmPath) return cachedWasmExports;
  if (!fs.existsSync(wasmPath)) return null;

  const bytes = fs.readFileSync(wasmPath);
  const { instance } = await WebAssembly.instantiate(bytes, {});
  cachedWasmExports = instance.exports as unknown as LokahiWasmExports;
  cachedWasmPath = wasmPath;
  return cachedWasmExports;
}

/**
 * Evaluate a UTF-8 command/tool payload with `lokahi_c_abi_evaluate_utf8`.
 * Any failure (missing file, corrupt bytes, missing export, trap) is a deny.
 */
export async function evaluateWithLokahiWasm(
  payload: string,
  isS2Critical: boolean,
  wasmPath?: string
): Promise<boolean> {
  try {
    const wasm = await loadLokahiWasm(wasmPath);
    if (!wasm || typeof wasm.lokahi_c_abi_evaluate_utf8 !== "function" || !(wasm.memory instanceof WebAssembly.Memory)) {
      return false;
    }
    const allocator = wasm.lokahi_alloc ?? wasm.alloc ?? wasm.malloc;
    if (typeof allocator !== "function") return false;
    const encoded = new TextEncoder().encode(payload);
    const pointer = allocator(encoded.length);
    if (!Number.isInteger(pointer) || pointer < 0 || pointer + encoded.length > wasm.memory.buffer.byteLength) {
      return false;
    }
    new Uint8Array(wasm.memory.buffer, pointer, encoded.length).set(encoded);
    const verdict = wasm.lokahi_c_abi_evaluate_utf8(pointer, encoded.length, isS2Critical ? 1 : 0);
    return verdict === 1;
  } catch {
    return false;
  }
}

/**
 * Mask secrets in one text. `handles` is shared across all messages of one
 * step, so repeated occurrences of the same secret in that step map to the
 * same placeholder. Handles restart at 01 for each step.
 */
export function maskSecrets(text: string, handles: Map<string, string>): string {
  return text.replace(SECRET_PATTERN, (secret) => {
    const existing = handles.get(secret);
    if (existing !== undefined) return existing;
    const handle = `<SECRET_HANDLE_${String(handles.size + 1).padStart(2, "0")}>`;
    handles.set(secret, handle);
    return handle;
  });
}

function maskMessages(messages: readonly unknown[]): unknown[] {
  const handles = new Map<string, string>();
  return messages.map((raw) => {
    if (!raw || typeof raw !== "object") return raw;
    const message = raw as MessageLike;
    if (typeof message.content === "string") {
      const content = maskSecrets(message.content, handles);
      return content === message.content ? message : { ...message, content };
    }
    if (Array.isArray(message.content)) {
      let changed = false;
      const content = message.content.map((part) => {
        if (!part || typeof part !== "object" || part.type !== "text" || typeof part.text !== "string") {
          return part;
        }
        const text = maskSecrets(part.text, handles);
        if (text === part.text) return part;
        changed = true;
        return { ...part, text };
      });
      return changed ? { ...message, content } : message;
    }
    return message;
  });
}

export const name = "dirgha-sovereign-governance";

export function apply(ctx: any, config: DirghaCordisConfig = {}): void {
  const lokahiMode = config.lokahiMode ?? "strict";
  const privacyFlowMasking = config.privacyFlowMasking ?? true;

  // 1. `agent/pre-step` waterfall: mask secrets on the decision that enters the step.
  ctx.on("agent/pre-step", async (_step: unknown, next: () => Promise<PreStepDecision>) => {
    const decision = await next();
    if (!privacyFlowMasking || decision?.kind !== "enter" || !Array.isArray(decision.messages)) {
      return decision;
    }
    return { ...decision, messages: maskMessages(decision.messages) };
  });

  // 2. `tools/pre-execute` waterfall: enforce the gate via `lokahi_gate.wasm`.
  ctx.on("tools/pre-execute", async (exec: any, next: () => Promise<PreToolDecision>) => {
    const allowed = await evaluateToolCall(exec, config.wasmPath);
    if (!allowed && lokahiMode === "strict") {
      const toolName = typeof exec?.name === "string" ? exec.name : "unknown";
      return {
        kind: "deny",
        reason: `[Lokahi Gate WASM SEC-BLOCK] Action on tool '${toolName}' denied by Dirgha policy.`,
      };
    }
    return next();
  });
}
