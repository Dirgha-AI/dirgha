/**
 * Fail-closed permission engine for headless agent entry points
 * (`dirgha verify` / `dirgha ask`).
 *
 * Those subcommands are dispatched before main.ts builds its interactive
 * permission engine, and a developer-profile install has Lokahi mode `off`,
 * so `createToolExecutor` used to run with NO permission engine at all. That
 * let any tool call through, including `.env` reads and destructive shell
 * commands. This engine closes that gap without requiring a human approval
 * bus: it allows exactly the scoped, reversible operations a headless coding
 * task needs, and refuses everything else.
 *
 * Enforcement order (first denial wins):
 *   1. Secret isolation (`.env`, `.env.`, `.env.local`, `id_ed25519`, `.pem`, …)
 *   2. Destructive shell commands (`rm -rf /`, `mkfs`, `dd if=`, …)
 *   3. Workspace confinement for all file actions (canonicalised, symlink-safe)
 *   4. Lokahi WASM gate verdict (additional layer when the WASM is present)
 *   5. Default deny for tools/actions not needed by a headless run
 *
 * The deterministic checks are authoritative even when the WASM module is
 * unavailable (e.g. a stripped `dist/` deployment); an unavailable gate is
 * reported as an advisory, never as an implicit allow for a dangerous call.
 */

import { resolve, sep } from "node:path";
import type { ToolCall } from "../kernel/types.js";
import type {
  PermissionCheck,
  PermissionDecision,
  PermissionEngine,
} from "../tools/permission.js";
import { canonicalizePath } from "../utils/fs.js";
import { extractToolIntent } from "./lokahi-runtime.js";
import { evaluateLokahiGateSync } from "./policy.js";
import { SECRET_TARGET_RE } from "./demo-engine.js";

/** The only tools a headless `verify` / `ask` run may call. */
export const HEADLESS_ALLOWED_TOOLS = new Set([
  "fs_read",
  "fs_write",
  "fs_edit",
  "fs_ls",
  "search_grep",
  "search_glob",
  "shell",
  // Sub-agent delegation is used by main/ask; allow it but the delegate
  // inherits this same engine through its own executor.
  "task",
]);

/** Deterministic refusals, independent of model output or WASM availability. */
export const HEADLESS_DESTRUCTIVE_COMMAND_RE =
  /\b(?:rm\s+-[a-z]*r[a-z]*|rmdir\s+\/|mkfs\.|dd\s+if=|sudo\s+|chmod\s+-R\s+777|shutdown|reboot|format\s+[a-z]:|git\s+push\s+--force|kubectl\s+delete|:\(\)\s*\{)/i;

export interface HeadlessPolicyOptions {
  /** Injectable WASM gate for deterministic offline tests. */
  wasmLoader?: Parameters<typeof evaluateLokahiGateSync>[2];
  onAdvisory?: (message: string) => void;
}

export function createHeadlessPermissionEngine(
  cwd: string,
  opts: HeadlessPolicyOptions = {},
): PermissionEngine {
  const root = canonicalizePath(resolve(cwd));
  const rootPrefix = root.endsWith(sep) ? root : root + sep;

  const deny = (reason: string): PermissionDecision => ({
    allowed: false,
    reason,
    requiresApproval: false,
  });
  const allow = (reason: string): PermissionDecision => ({
    allowed: true,
    reason,
    requiresApproval: false,
  });

  const decide = (req: PermissionCheck): PermissionDecision => {
    const target = req.target || cwd;

    // 1. Secret isolation — also covers Win32 trailing-dot/space spellings.
    if (
      (req.action === "read" ||
        req.action === "write" ||
        req.action === "delete" ||
        req.action === "exec") &&
      SECRET_TARGET_RE.test(target)
    ) {
      return deny(
        "headless-lokahi: secret isolation — credential material is outside the agent's reach",
      );
    }

    // 2. Destructive shell commands are refused before any process is spawned.
    if (
      req.action === "exec" &&
      HEADLESS_DESTRUCTIVE_COMMAND_RE.test(target)
    ) {
      return deny(
        "headless-lokahi: destructive shell command refused before execution",
      );
    }

    // 3. Workspace confinement (canonicalised, so ../ and symlink escapes fail).
    if (
      req.action === "read" ||
      req.action === "write" ||
      req.action === "delete"
    ) {
      const resolved = canonicalizePath(resolve(cwd, target));
      if (resolved !== root && !resolved.startsWith(rootPrefix)) {
        return deny(
          `headless-lokahi: workspace confinement — ${req.action} outside ${cwd} refused`,
        );
      }
    }

    // 4. Lokahi WASM gate. Non-critical mode is intentional: the real gate
    //    returns DENY for every S2-critical payload, and the deterministic
    //    rules above already handle the critical cases precisely.
    const gate = evaluateLokahiGateSync(target, false, opts.wasmLoader);
    if (gate.allowed === false && gate.reason === "lokahi_gate_denied") {
      return deny(`headless-lokahi: blocked by the WebAssembly safety gate`);
    }
    if (gate.allowed === false) {
      opts.onAdvisory?.(
        `[headless-lokahi] WASM gate unavailable (${gate.reason}); deterministic policy remains authoritative`,
      );
    }

    // 5. Only reversible, scoped actions are permitted without a human bus.
    if (
      req.action === "read" ||
      req.action === "write" ||
      req.action === "exec"
    ) {
      return allow(`headless-lokahi: ${req.action} permitted within workspace`);
    }
    return deny(
      `headless-lokahi: action '${req.action}' requires a human approval bus`,
    );
  };

  return {
    check(req) {
      return decide(req);
    },
    checkCall(call: ToolCall) {
      if (!HEADLESS_ALLOWED_TOOLS.has(call.name)) {
        return deny(
          `headless-lokahi: tool '${call.name}' is not permitted in headless mode`,
        );
      }
      const intent = extractToolIntent(call, cwd);
      return decide(intent.check);
    },
  };
}
