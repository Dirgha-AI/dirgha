/**
 * `dirgha guard` — canonical Dirgha Guard policy surface.
 *
 * Subcommands:
 *   check --tool=<name> --action=<action> --target=<value> [--input='<json>']
 *         [--explain=notes|fails|full] [--log=<file>] [--json]
 *   explain <same flags>   Print decision + deterministic explain trace
 *   verify-log <file> [--expected-head=<hash>] [--expected-count=<n>]
 *         [--head=<pin.json>] [--trust-store=<store.json>] [--json]
 *
 * Exit codes: 0 allow / valid log; 1 ask or deny / invalid log; 2 usage or
 * unreadable input. `check` and `explain` evaluate the canonical permission
 * rule engine; WASM/manifest gates remain in the runtime permission engine
 * when a profile enables them.
 *
 * `check --log` emits a canonical receipt per record when a local Dirgha ID
 * key is available (`DIRGHA_IDENTITY_DIR` or `~/.dirgha/identity`), and fails
 * closed if receipt signing fails. `--no-receipts` opts out.
 */

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { stdout, stderr } from "node:process";
import type { Subcommand, SubcommandCtx } from "./index.js";
import { parseFlags } from "../flags.js";
import { TrustStore as IdentityTrustStore } from "../../identity/trust-store.js";
import {
  TrustStore as ReceiptTrustStore,
  type ReceiptKeyResolver,
} from "../../receipts/index.js";
import {
  createGuard,
  createGuardDecisionLog,
  enforceWasmGate,
  EXPLAIN_LEVELS,
  appendGuardHeadAnchor,
  defaultGuardHeadAnchorPath,
  verifyDecisionLogFile,
  verifyGuardDecisionLogHeadPin,
  verifyGuardHeadAnchor,
  writeGuardDecisionLogHeadPin,
  type ExplainLevel,
  type GuardCall,
  type GuardDecision,
  type GuardReceiptSigner,
} from "../../safety/guard/index.js";
import { evaluateLokahiGateSync } from "../../safety/policy.js";
import { createRuntimePermissionEngine } from "../../safety/lokahi-runtime.js";
import type { PermissionCheck } from "../../tools/permission.js";

function printGuardHelp(): void {
  stdout.write(`Usage: dirgha guard <command> [options]

Dirgha Guard — one deny-wins policy engine with deterministic explain traces
and a versioned, hash-chained decision log.

Commands:
  check --tool=<name> --action=<read|write|edit|delete|exec|network|spend>
        --target=<value> [--input='<json>'] [--explain=notes|fails|full]
        [--log=<file>] [--json] [--wasm-gate | --runtime]
        Evaluate one call. Exit 0 allow, 1 ask/deny, 2 usage/input error.
        With --log=<file>, append a chained decision-log record and a
        permission_decision audit entry (fails closed if the write fails).
        --wasm-gate evaluates the bundled lokahi_gate.wasm; --runtime
        evaluates through the runtime permission engine (Lokahi WASM +
        manifest + policy rules). Both receipt their verdict through --log.
  explain <same flags>
        Evaluate and print the decision plus its deterministic explain trace.
  verify-log <file> [--expected-head=<hash>] [--expected-count=<n>]
        [--head=<pin.json>] [--trust-store=<store.json>] [--json]
        Verify a decision-log hash chain. --head pins a signed head (count +
        head hash, so a truncated prefix fails) and --trust-store resolves
        its Ed25519 key. Exit 0 valid, 1 tamper/invalid, 2 missing/unreadable
        input.
  pin-head <log> [--out=<pin.json>] [--identity-dir=<dir>] [--json]
        Verify the chain, sign a dirgha.guard.decision-log.head.v1 pin and
        write it atomically (0600). Exit 0 written, 1 no key/signing or log
        invalid, 2 missing log. Writes nothing on failure.
  verify-head <pin.json> [--log=<file>] [--trust-store=<file>] [--json]
        Verify a pin offline (PASS/FAIL) and, with --log, bind it to the
        log's count + head so truncation fails. Exit 0 PASS, 1 FAIL,
        2 unreadable input.
  pin-head <log> --anchor [--anchor-path=<registry.jsonl>]
        Also append the pin to the local anchor registry (default
        ~/.dirgha/guard/head-anchors.jsonl or DIRGHA_GUARD_ANCHOR). An equal
        count + head is an idempotent no-op; an older count or a different
        head at the same count fails closed (exit 1, nothing written).
  anchor-head <log> [--out=<pin.json>] [--anchor-path=<registry.jsonl>]
        Sign a fresh head pin and append it to the anchor registry.
  verify-anchor <log> <pin.json> [--anchor-path=<registry.jsonl>]
        [--trust-store=<file>] [--json]
        Verify the pin, the anchor chain and that the log is at or beyond
        the latest anchor. A log and pin rolled back together still fails
        when a newer anchor exists. Exit 0 PASS, 1 FAIL, 2 unreadable input.

Anchor scope: the registry is local. It detects rollback of the log and pin
while the registry survives; an attacker who also deletes or tail-truncates
the registry is not detectable without an external timestamp.

Explain levels:
  notes   every evaluated rule, compact fields
  fails   failing/synthetic steps only (default)
  full    every evaluated rule with masked inputs and observed values

Notes:
  check/explain evaluate the canonical permission-rule engine (built-ins +
  ~/.dirgha/permissions.json + .dirgha/permissions.json) unless --wasm-gate or
  --runtime selects another engine: --wasm-gate evaluates the bundled
  lokahi_gate.wasm, --runtime the runtime permission engine (Lokahi WASM +
  manifest + policy rules). Both receipt their verdict through --log.
`);
}

function stringFlag(
  flags: Record<string, string | boolean>,
  name: string,
): string | undefined {
  const v = flags[name];
  return typeof v === "string" ? v : undefined;
}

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

function renderDecision(decision: GuardDecision, asJson: boolean, includeTrace: boolean): void {
  if (asJson) {
    stdout.write(JSON.stringify(decision, null, 2) + "\n");
    return;
  }
  stdout.write(`Guard decision: ${decision.effect.toUpperCase()}\n`);
  stdout.write(`  effect:           ${decision.effect}\n`);
  stdout.write(`  allowed:          ${decision.allowed}\n`);
  stdout.write(`  requiresApproval: ${decision.requiresApproval}\n`);
  stdout.write(`  ruleIds:          ${decision.ruleIds.join(", ") || "(none)"}\n`);
  stdout.write(`  reason:           ${decision.reason}\n`);
  stdout.write(`  policyVersion:    ${decision.policyVersion}\n`);
  stdout.write(`  traceId:          ${decision.trace.traceId}\n`);
  if (includeTrace) {
    stdout.write(`${JSON.stringify(decision.trace, null, 2)}\n`);
  }
}

export const guardSubcommand: Subcommand = {
  name: "guard",
  description: "Dirgha Guard policy check, explain trace and decision-log verify",
  async run(argv: string[], ctx: SubcommandCtx): Promise<number> {
    const { flags, positionals } = parseFlags(argv);
    const sub = positionals[0];
    const asJson = flags.json === true;

    if (!sub || sub === "help" || flags.help || flags.h) {
      printGuardHelp();
      return 0;
    }

    // `pin-head` / `anchor-head` — verify the chain, sign a head pin, write
    // it atomically and, when asked, append it to the local anchor registry.
    if (sub === "pin-head" || sub === "pin" || sub === "anchor-head") {
      const anchorRequested = sub === "anchor-head" || flags.anchor === true;
      const target =
        positionals[1] ??
        (typeof flags.log === "string" ? flags.log : undefined);
      if (!target) {
        stderr.write(
          `Usage: dirgha guard ${sub === "anchor-head" ? "anchor-head" : "pin-head"} <log> [--out=<pin.json>] [--identity-dir=<dir>]${sub === "anchor-head" ? " [--anchor-path=<registry.jsonl>]" : " [--anchor] [--anchor-path=<registry.jsonl>]"} [--json]\n`,
        );
        return 2;
      }
      const logPath = resolve(ctx.cwd, target);
      if (!existsSync(logPath)) {
        stderr.write(`Guard decision log not found: ${logPath}\n`);
        return 2;
      }
      const outFlag = stringFlag(flags, "out");
      const outPath = outFlag !== undefined ? resolve(ctx.cwd, outFlag) : undefined;
      try {
        const signer = loadGuardSigner(stringFlag(flags, "identity-dir"));
        if (signer === undefined) {
          stderr.write(
            "Cannot pin the head: no local Dirgha ID signing key (create one with `dirgha identity`). Nothing was written.\n",
          );
          return 1;
        }
        const result = writeGuardDecisionLogHeadPin({
          logPath,
          ...(outPath !== undefined ? { outPath } : {}),
          signer,
        });
        let anchor:
          | { anchorPath: string; appended: boolean; entries: number; digest: string }
          | undefined;
        if (anchorRequested) {
          const anchorFlag = stringFlag(flags, "anchor-path");
          const anchored = appendGuardHeadAnchor({
            logPath,
            pin: result.pin,
            ...(anchorFlag !== undefined
              ? { anchorPath: resolve(ctx.cwd, anchorFlag) }
              : {}),
            signer,
          });
          anchor = {
            anchorPath: anchored.anchorPath,
            appended: anchored.appended,
            entries: anchored.entries,
            digest: anchored.entry.digest,
          };
        }
        if (asJson) {
          stdout.write(
            JSON.stringify(
              {
                ...result.pin,
                path: result.outPath,
                ...(anchor !== undefined ? { anchor } : {}),
              },
              null,
              2,
            ) + "\n",
          );
        } else {
          stdout.write(
            `Guard decision log head pin: WRITTEN ${result.outPath}\n  count: ${result.pin.count}\n  head:  ${result.pin.head}\n  key:   ${result.pin.key_id}\n`,
          );
          if (anchor !== undefined) {
            stdout.write(
              `Guard decision-log anchor: ${anchor.appended ? "APPENDED" : "UNCHANGED"} ${anchor.anchorPath}\n  entries: ${anchor.entries}\n  digest:  ${anchor.digest}\n`,
            );
          }
        }
        return 0;
      } catch (err) {
        stderr.write(
          `Cannot pin guard decision log head: ${err instanceof Error ? err.message : String(err)}\n`,
        );
        return 1;
      }
    }

    // `verify-head` — verify a pin offline and bind it to a log when given.
    if (sub === "verify-head" || sub === "verify-pin") {
      const pinPath =
        positionals[1] ??
        (typeof flags.pin === "string" ? flags.pin : undefined);
      if (!pinPath) {
        stderr.write(
          "Usage: dirgha guard verify-head <pin.json> [--log=<file>] [--trust-store=<file>] [--json]\n",
        );
        return 2;
      }
      const logFlag = stringFlag(flags, "log");
      try {
        let keyResolver: ReceiptKeyResolver | undefined;
        const trustStorePath = stringFlag(flags, "trust-store");
        if (trustStorePath !== undefined) {
          keyResolver = ReceiptTrustStore.fromJSON(
            readFileSync(resolve(ctx.cwd, trustStorePath), "utf8"),
          ).resolver();
        } else {
          const dir =
            stringFlag(flags, "identity-dir") ??
            process.env.DIRGHA_IDENTITY_DIR ??
            join(homedir(), ".dirgha", "identity");
          const identityStore = join(dir, "trust-store.json");
          if (existsSync(identityStore)) {
            keyResolver = ReceiptTrustStore.fromJSON(
              readFileSync(identityStore, "utf8"),
            ).resolver();
          }
        }
        const result = verifyGuardDecisionLogHeadPin({
          pinPath: resolve(ctx.cwd, pinPath),
          ...(logFlag !== undefined ? { logPath: resolve(ctx.cwd, logFlag) } : {}),
          ...(keyResolver !== undefined ? { trust: { keyResolver } } : {}),
        });
        if (asJson) {
          stdout.write(JSON.stringify(result, null, 2) + "\n");
        } else if (result.ok) {
          stdout.write(
            `Guard decision-log head pin: PASS (sig ${result.trust}, key ${result.key_id ?? "?"}, count ${result.count ?? "?"}, head ${result.head ?? "?"})` +
              (result.log !== undefined ? " — bound to log\n" : " — signature only (no --log)\n"),
          );
        } else {
          stdout.write(
            `Guard decision-log head pin: FAIL (${result.reason})\n`,
          );
        }
        return result.ok ? 0 : 1;
      } catch (err) {
        stderr.write(
          `Cannot verify guard decision-log head pin: ${err instanceof Error ? err.message : String(err)}\n`,
        );
        return 2;
      }
    }

    // `verify-anchor` — pin + anchor chain + log must agree and extend.
    if (sub === "verify-anchor") {
      const logArg =
        positionals[1] ?? (typeof flags.log === "string" ? flags.log : undefined);
      const pinArg =
        positionals[2] ?? (typeof flags.pin === "string" ? flags.pin : undefined);
      if (!logArg || !pinArg) {
        stderr.write(
          "Usage: dirgha guard verify-anchor <log> <pin.json> [--anchor-path=<registry.jsonl>] [--trust-store=<file>] [--json]\n",
        );
        return 2;
      }
      const logPath = resolve(ctx.cwd, logArg);
      const pinPath = resolve(ctx.cwd, pinArg);
      const anchorFlag = stringFlag(flags, "anchor-path");
      const anchorPath =
        anchorFlag !== undefined
          ? resolve(ctx.cwd, anchorFlag)
          : defaultGuardHeadAnchorPath();
      for (const [what, path] of [
        ["decision log", logPath],
        ["head pin", pinPath],
        ["anchor registry", anchorPath],
      ] as const) {
        if (!existsSync(path)) {
          stderr.write(`Guard ${what} not found: ${path}\n`);
          return 2;
        }
      }
      try {
        let keyResolver: ReceiptKeyResolver | undefined;
        const trustStorePath = stringFlag(flags, "trust-store");
        if (trustStorePath !== undefined) {
          keyResolver = ReceiptTrustStore.fromJSON(
            readFileSync(resolve(ctx.cwd, trustStorePath), "utf8"),
          ).resolver();
        } else {
          const dir =
            stringFlag(flags, "identity-dir") ??
            process.env.DIRGHA_IDENTITY_DIR ??
            join(homedir(), ".dirgha", "identity");
          const identityStore = join(dir, "trust-store.json");
          if (existsSync(identityStore)) {
            keyResolver = ReceiptTrustStore.fromJSON(
              readFileSync(identityStore, "utf8"),
            ).resolver();
          }
        }
        const result = verifyGuardHeadAnchor({
          logPath,
          pinPath,
          anchorPath,
          ...(keyResolver !== undefined ? { trust: { keyResolver } } : {}),
        });
        if (asJson) {
          stdout.write(JSON.stringify(result, null, 2) + "\n");
        } else if (result.ok) {
          stdout.write(
            `Guard decision-log anchor: PASS (entries ${result.anchor.entries}, anchored count ${result.latest_anchor?.count ?? "?"}, log count ${result.log_count ?? "?"}, head ${result.log_head ?? "?"})\n`,
          );
        } else {
          stdout.write(
            `Guard decision-log anchor: FAIL (${result.reason}${result.rollback_detected ? ", rollback detected" : ""})\n`,
          );
        }
        return result.ok ? 0 : 1;
      } catch (err) {
        stderr.write(
          `Cannot verify guard decision-log anchor: ${err instanceof Error ? err.message : String(err)}\n`,
        );
        return 2;
      }
    }

    if (sub === "verify-log") {
      const target =
        positionals[1] ??
        (typeof flags.log === "string" ? flags.log : undefined);
      if (!target) {
        stderr.write(
          "Usage: dirgha guard verify-log <file> [--expected-head=<hash>] [--expected-count=<n>] [--json]\n",
        );
        return 2;
      }
      const logPath = resolve(ctx.cwd, target);
      if (!existsSync(logPath)) {
        stderr.write(`Guard decision log not found: ${logPath}\n`);
        return 2;
      }
      const expectedHead = stringFlag(flags, "expected-head");
      let expectedCount: number | undefined;
      if (typeof flags["expected-count"] === "string") {
        const n = Number(flags["expected-count"]);
        if (!Number.isInteger(n) || n < 0) {
          stderr.write("--expected-count must be a non-negative integer\n");
          return 2;
        }
        expectedCount = n;
      }
      try {
        let head: unknown;
        const headPath = stringFlag(flags, "head");
        if (headPath !== undefined) {
          head = JSON.parse(readFileSync(resolve(ctx.cwd, headPath), "utf8"));
        }
        let keyResolver: ReceiptKeyResolver | undefined;
        const trustStorePath = stringFlag(flags, "trust-store");
        if (trustStorePath !== undefined) {
          keyResolver = ReceiptTrustStore.fromJSON(
            readFileSync(resolve(ctx.cwd, trustStorePath), "utf8"),
          ).resolver();
        }
        const result = verifyDecisionLogFile(logPath, {
          ...(expectedHead !== undefined ? { expectedHead } : {}),
          ...(expectedCount !== undefined ? { expectedCount } : {}),
          ...(head !== undefined ? { head } : {}),
          ...(keyResolver !== undefined ? { keyResolver } : {}),
        });
        if (asJson) {
          stdout.write(JSON.stringify(result, null, 2) + "\n");
        } else if (result.valid) {
          stdout.write(
            `Guard decision log: VALID (${result.count} record${result.count === 1 ? "" : "s"}, head ${result.head})\n`,
          );
        } else {
          stdout.write(
            `Guard decision log: INVALID (${result.reason ?? "invalid"}${result.brokenAtSeq !== undefined ? ` at seq ${result.brokenAtSeq}` : ""})\n`,
          );
        }
        return result.valid ? 0 : 1;
      } catch (err) {
        stderr.write(
          `Cannot read guard decision log: ${err instanceof Error ? err.message : String(err)}\n`,
        );
        return 2;
      }
    }

    if (sub !== "check" && sub !== "explain") {
      stderr.write(`Unknown guard subcommand: "${sub}"\n`);
      printGuardHelp();
      return 2;
    }

    const tool = stringFlag(flags, "tool");
    const action = stringFlag(flags, "action");
    const target = stringFlag(flags, "target");
    if (!tool || !action || !target) {
      stderr.write(
        "Usage: dirgha guard check --tool=<name> --action=<action> --target=<value> [--input='<json>'] [--explain=notes|fails|full] [--log=<file>] [--json]\n",
      );
      return 2;
    }

    let inputs: Record<string, unknown> | undefined;
    if (typeof flags.input === "string") {
      let parsed: unknown;
      try {
        parsed = JSON.parse(flags.input);
      } catch {
        stderr.write("Invalid JSON passed to --input\n");
        return 2;
      }
      inputs =
        typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
          ? (parsed as Record<string, unknown>)
          : { value: parsed };
    }

    const explainFlag = stringFlag(flags, "explain");
    if (
      explainFlag !== undefined &&
      !(EXPLAIN_LEVELS as readonly string[]).includes(explainFlag)
    ) {
      stderr.write(
        `Invalid --explain value ${JSON.stringify(explainFlag)}. Valid: notes | fails | full\n`,
      );
      return 2;
    }
    const explain: ExplainLevel =
      (explainFlag as ExplainLevel | undefined) ?? "fails";

    const call: GuardCall = {
      ...(typeof flags.id === "string" ? { id: flags.id } : {}),
      tool,
      action,
      target,
      ...(inputs !== undefined ? { inputs } : {}),
    };

    const guard = createGuard({ cwd: ctx.cwd });
    let decision = guard.check(call, { explain });

    if (flags["wasm-gate"] === true && flags.runtime === true) {
      stderr.write("Choose one engine: --wasm-gate or --runtime\n");
      return 2;
    }

    // `--runtime`: evaluate through the synchronous runtime permission engine
    // (Lokahi WASM + manifest + policy rules) and, with --log, receipt the
    // verdict through the same log + signing path. check/checkCall alone never
    // receipt; enforceCheck is the single receipt owner.
    if (flags.runtime === true) {
      const runtimeActions = ["read", "write", "edit", "exec", "delete", "network"] as const;
      if (!(runtimeActions as readonly string[]).includes(call.action)) {
        stderr.write(
          `--runtime supports actions ${runtimeActions.join("|")} (got ${JSON.stringify(call.action)}); use the rule engine for others\n`,
        );
        return 2;
      }
      let log;
      try {
        if (typeof flags.log === "string") {
          const signer =
            flags["no-receipts"] === true ? undefined : loadGuardSigner();
          log = createGuardDecisionLog({
            path: resolve(ctx.cwd, flags.log),
            ...(signer !== undefined ? { receipts: { signer } } : {}),
          });
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        decision = guard.failClosed(
          call,
          "guard.audit_unavailable",
          `audit_unavailable: ${message}`,
          { explain },
        );
        stderr.write(`Guard decision-log write failed: ${message}\n`);
        renderDecision(decision, asJson, sub === "explain");
        return 1;
      }
      const engine = createRuntimePermissionEngine({
        cwd: ctx.cwd,
        ...(log !== undefined ? { guardLog: log } : {}),
      });
      const req: PermissionCheck = {
        tool,
        action: call.action as PermissionCheck["action"],
        target,
      };
      const outcome = await engine.enforceCheck(req, {
        mode: "check",
        approvalMode: "ask",
        ...(inputs !== undefined ? { inputs } : {}),
        ...(typeof flags.id === "string" ? { callId: flags.id } : {}),
      });
      if (outcome.auditError !== undefined) {
        stderr.write(`Guard decision-log write failed: ${outcome.auditError}\n`);
      }
      renderDecision(outcome.guardDecision, asJson, sub === "explain");
      return outcome.guardDecision.effect === "allow" ? 0 : 1;
    }

    // `--wasm-gate`: evaluate the bundled lokahi_gate.wasm and receipt the
    // verdict through the same log + signing path as the TypeScript engine.
    if (flags["wasm-gate"] === true) {
      const critical =
        call.metadata !== undefined && call.metadata.critical === true;
      const gate = evaluateLokahiGateSync(call.target, critical);
      let log;
      try {
        if (typeof flags.log === "string") {
          const signer =
            flags["no-receipts"] === true ? undefined : loadGuardSigner();
          log = createGuardDecisionLog({
            path: resolve(ctx.cwd, flags.log),
            ...(signer !== undefined ? { receipts: { signer } } : {}),
          });
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        decision = guard.failClosed(
          call,
          "guard.audit_unavailable",
          `audit_unavailable: ${message}`,
          { explain },
        );
        stderr.write(`Guard decision-log write failed: ${message}\n`);
        renderDecision(decision, asJson, sub === "explain");
        return 1;
      }
      const outcome = await enforceWasmGate({
        call,
        gate,
        ...(log !== undefined ? { log } : {}),
        explain,
        mode: "check",
        approvalMode: "ask",
      });
      if (outcome.auditError !== undefined) {
        stderr.write(`Guard decision-log write failed: ${outcome.auditError}\n`);
      }
      renderDecision(outcome.decision, asJson, sub === "explain");
      return outcome.decision.effect === "allow" ? 0 : 1;
    }

    if (typeof flags.log === "string") {
      const logPath = resolve(ctx.cwd, flags.log);
      try {
        const signer =
          flags["no-receipts"] === true ? undefined : loadGuardSigner();
        const log = createGuardDecisionLog({
          path: logPath,
          ...(signer !== undefined ? { receipts: { signer } } : {}),
        });
        await log.append({
          decision,
          call,
          module: "dirgha-cli",
          mode: "check",
          approvalMode: "ask",
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (decision.effect !== "deny") {
          decision = guard.failClosed(
            call,
            "guard.audit_unavailable",
            `audit_unavailable: ${message}`,
            { explain },
          );
        }
        stderr.write(`Guard decision-log write failed: ${message}\n`);
        renderDecision(decision, asJson, sub === "explain");
        return 1;
      }
    }

    renderDecision(decision, asJson, sub === "explain");
    return decision.effect === "allow" ? 0 : 1;
  },
};
