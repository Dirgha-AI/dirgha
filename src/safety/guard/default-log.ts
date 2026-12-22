/**
 * Default Guard decision log for product entry points.
 *
 * Every default product entry point (the interactive/one-shot CLI, the Ink
 * TUI, `run`, `verify`, `ask`, ACP and the daemon) constructs its decision log
 * through `createDefaultGuardDecisionLog` so canonical Guard decisions are
 * recorded without the caller supplying a log, and signed `guard.decision`
 * receipts are emitted whenever a local Dirgha ID signing key is available.
 *
 * Path: `DIRGHA_GUARD_LOG` or `~/.dirgha/audit/guard-decisions.jsonl`.
 * Signer: `DIRGHA_IDENTITY_DIR` or `~/.dirgha/identity` (`private-keys.json`,
 * preferring the trust store's current key and otherwise the newest key).
 *
 * Absent signing key: records are still appended to the hash-chained log
 * unsigned (no `guard.decision` receipt), matching `dirgha guard check
 * --log`. Malformed identity state, an invalid/tampered existing log, or a
 * signing/log write failure is never silently downgraded: construction throws
 * or the decision fails closed with `guard.audit_unavailable`.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { TrustStore as IdentityTrustStore } from "../../identity/trust-store.js";
import {
  createGuardDecisionLog,
  defaultGuardLogPath,
  type GuardDecisionLog,
  type GuardDecisionLogOptions,
} from "./decision-log.js";
import type { GuardReceiptSigner } from "./decision-receipt.js";

/**
 * Local Dirgha ID signing key for Guard receipts, if one exists. Prefers the
 * trust store's current active key, else the newest stored private key.
 * Malformed identity state throws: the caller's fail-closed path then
 * downgrades allow/ask instead of silently writing unsigned records.
 */
export function loadGuardSigner(identityDir?: string): GuardReceiptSigner | undefined {
  const dir =
    identityDir ??
    process.env.DIRGHA_IDENTITY_DIR ??
    join(homedir(), ".dirgha", "identity");
  const keysPath = join(dir, "private-keys.json");
  if (!existsSync(keysPath)) return undefined;
  const raw = JSON.parse(readFileSync(keysPath, "utf8")) as {
    schema?: string;
    keys?: Record<string, { private_key?: string; created_at?: string }>;
  };
  if (raw.schema !== "dirgha.identity.private-keys/v1" || !raw.keys) {
    throw new Error("invalid private-keys.json schema");
  }
  let keyId: string | undefined;
  const storePath = join(dir, "trust-store.json");
  if (existsSync(storePath)) {
    const store = IdentityTrustStore.fromDict(
      JSON.parse(readFileSync(storePath, "utf8")),
    );
    keyId = store.currentKey()?.keyId;
  }
  if (keyId === undefined || raw.keys[keyId] === undefined) {
    keyId = Object.entries(raw.keys)
      .filter(([, entry]) => typeof entry.private_key === "string")
      .sort(
        ([a, av], [b, bv]) =>
          (av.created_at ?? "").localeCompare(bv.created_at ?? "") ||
          a.localeCompare(b),
      )
      .at(-1)?.[0];
  }
  const entry = keyId !== undefined ? raw.keys[keyId] : undefined;
  if (keyId === undefined || entry?.private_key === undefined) return undefined;
  return { keyId, privateKey: Buffer.from(entry.private_key, "base64") };
}

export interface DefaultGuardDecisionLogOptions
  extends Omit<GuardDecisionLogOptions, "path" | "receipts"> {
  /** Identity directory override (defaults to `DIRGHA_IDENTITY_DIR` / `~/.dirgha/identity`). */
  identityDir?: string;
  /** Decision-log path override (defaults to `defaultGuardLogPath()`). */
  path?: string;
  /** Append unsigned records even when a signing key is available. */
  noReceipts?: boolean;
}

/**
 * Create the default decision log used by product entry points. Signs every
 * record with the local Dirgha ID key when one exists and appends unsigned
 * records when none exists; see the module docblock for the failure contract.
 */
export function createDefaultGuardDecisionLog(
  opts: DefaultGuardDecisionLogOptions = {},
): GuardDecisionLog {
  const { identityDir, path, noReceipts, ...rest } = opts;
  const signer = noReceipts === true ? undefined : loadGuardSigner(identityDir);
  return createGuardDecisionLog({
    ...rest,
    path: path ?? defaultGuardLogPath(),
    ...(signer !== undefined ? { receipts: { signer } } : {}),
  });
}
