/**
 * `dirgha receipt verify` — offline verifier for Dirgha Receipts.
 *
 * Accepts a canonical `dirgha.receipt/v1` receipt, a hash-chained ledger
 * (JSONL of chain entries) with an optional signed Merkle checkpoint, or
 * legacy Dirgha evidence/audit records. Output is always machine-readable
 * JSON with an honest `state` (`verified`, `legacy-unchecked` or `failed`).
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { stdout, stderr } from "node:process";
import type { Subcommand, SubcommandCtx } from "./index.js";
import { verifyGuardDecisionLogHead } from "../../safety/guard/decision-log.js";
import {
  CHAIN_ENTRY_SCHEMA,
  GUARD_DECISION_LOG_HEAD_KIND,
  RECEIPT_SCHEMA,
  ReplayGuard,
  TrustStore,
  summarizeReceiptKind,
  verifyAnyReceipt,
  verifyLegacyAuditChain,
  verifyLedger,
  verifyReceipt,
  type AggregateVerification,
  type LedgerVerificationResult,
  type ReceiptCheckpoint,
  type ReceiptVerification,
  type ReceiptVerifyOptions,
} from "../../receipts/index.js";

const HELP = `Usage: dirgha receipt <command> [options]

Commands:
  verify --in <file|-> [options]
      Offline-verify a canonical receipt, a hash-chained receipt ledger
      (JSONL chain entries), a Guard decision-log head pin, legacy
      evidence/audit records, or a dirgha.lokahi-trace.v1 trace (the
      format dirgha demo --out writes). Output is JSON with an honest
      state: verified | legacy-unchecked | failed.

      Known canonical kinds: guard.decision, guard.rule-approved,
      guard.rule-applied, pay.spend.decision, pay.spend.outcome,
      heal.proposed, heal.applied, redteam.campaign, redteam.scope,
      job.execution, job.verification, inference.generation,
      serve.benchmark, decision, audit, run-record (plus
      guard.decision-log.head pins).
      A registered kind whose payload does not carry that kind's marker
      fails closed with kind_payload_mismatch.

Options:
  --in <path|->          Receipt, ledger, bundle, head pin or JSONL file to
                         verify. \`-\` reads stdin.
  --format <fmt>         Input format: json | jsonl (default: auto-detect).
  --key <path>           Pinned Ed25519 public key (PEM) for verification.
                         Required for a dirgha.lokahi-trace.v1 trace.
  --trust-store <path>   Offline trust store JSON (dirgha.trust-store/v1).
  --checkpoint <path>    Signed receipt-ledger checkpoint JSON.
  --now <rfc3339>        Verification clock for key validity and receipt age
                         (default: current time).
  --max-age <seconds>    Reject a canonical receipt whose issued_at is older
                         than this many seconds (receipt_expired). Off by
                         default; configuring it enables freshness protection.
  --future-skew <secs>   Allow issued_at to lead the clock by this many seconds
                         (default 0; requires --max-age).
  --json                 Print machine-readable JSON (always on).
  --help, -h             Show this help.

Exit codes: 0 verified, 1 failed or legacy-unchecked, 2 usage error,
             3 verified but truncation_unchecked (no --checkpoint).
`;

type InputFormat = "json" | "jsonl";

const HEAD_PIN_SCHEMA = "dirgha.guard.decision-log.head.v1";

/** Injectable stdin seam so offline tests can exercise `--in -`. */
export const receiptStdin = {
  read(): string {
    return readFileSync(0, "utf8");
  },
};

function withKind(result: ReceiptVerification): ReceiptVerification {
  const payload = result.payload;
  if (!isRecord(payload) || typeof result.kind !== "string") return result;
  const summary = summarizeReceiptKind(result.kind, payload);
  if (summary === null) return { ...result, kind_known: false };
  return { ...result, kind_known: true, kind_summary: summary };
}

function withReceiptAge(
  result: ReceiptVerification,
  receipt: unknown,
  options: ReceiptVerifyOptions,
): ReceiptVerification {
  if (
    result.format !== "canonical" ||
    !isRecord(receipt) ||
    typeof receipt.issued_at !== "string"
  ) {
    return result;
  }
  const clock = options.now ?? new Date();
  const nowMs = clock instanceof Date ? clock.getTime() : Date.parse(clock);
  const issuedMs = Date.parse(receipt.issued_at);
  const ageSeconds =
    Number.isFinite(nowMs) && Number.isFinite(issuedMs)
      ? Number(((nowMs - issuedMs) / 1000).toFixed(3))
      : null;
  const replayWindowApplied = options.maxAgeSeconds !== undefined;
  return {
    ...result,
    receipt_age_seconds: ageSeconds,
    replay_window_applied: replayWindowApplied,
    ...(replayWindowApplied
      ? { max_age_seconds: options.maxAgeSeconds }
      : { freshness_unchecked: true }),
  };
}

function writeLedgerResult(result: LedgerVerificationResult): number {
  stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  if (!result.ok || result.state !== "verified") return 1;
  return result.truncation_unchecked ? 3 : 0;
}

function verifyHeadPin(
  head: unknown,
  options: ReceiptVerifyOptions,
): ReceiptVerification {
  const result = verifyGuardDecisionLogHead(head, options);
  const payload = isRecord(head)
    ? {
        ...(typeof head.count === "number" ? { count: head.count } : {}),
        ...(typeof head.head === "string" ? { head: head.head } : {}),
        ...(typeof head.issued_at === "string" ? { issued_at: head.issued_at } : {}),
      }
    : {};
  const summary = summarizeReceiptKind(GUARD_DECISION_LOG_HEAD_KIND, payload);
  return {
    ok: result.ok,
    reason: result.reason,
    format: "guard-head-pin",
    kind: GUARD_DECISION_LOG_HEAD_KIND,
    kind_known: true,
    ...(summary !== null ? { kind_summary: summary } : {}),
    ...(result.key_id !== undefined ? { key_id: result.key_id } : {}),
    algorithm: "Ed25519",
    trust: result.trust,
    payload,
    state: result.ok ? "verified" : "failed",
  };
}

interface ParsedArgs {
  command?: string;
  input?: string;
  key?: string;
  trustStore?: string;
  checkpoint?: string;
  format?: InputFormat;
  now?: string;
  maxAge?: number;
  futureSkew?: number;
  errors: string[];
}

/** Whole non-negative seconds, or `null` when the text is not one. */
function parseWholeSeconds(text: string | undefined): number | null {
  if (text === undefined || !/^\d+$/.test(text)) return null;
  const value = Number(text);
  return Number.isSafeInteger(value) ? value : null;
}

function parseArgs(argv: string[]): ParsedArgs {
  const parsed: ParsedArgs = { errors: [] };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index]!;
    if (argument === "--help" || argument === "-h") {
      parsed.command = "help";
      return parsed;
    }
    if (argument === "--json") continue;
    if (argument === "--in") {
      const value = argv[++index];
      if (!value) parsed.errors.push("--in requires a path");
      else parsed.input = value;
      continue;
    }
    if (argument === "--key") {
      const value = argv[++index];
      if (!value) parsed.errors.push("--key requires a path");
      else parsed.key = value;
      continue;
    }
    if (argument === "--trust-store") {
      const value = argv[++index];
      if (!value) parsed.errors.push("--trust-store requires a path");
      else parsed.trustStore = value;
      continue;
    }
    if (argument === "--checkpoint") {
      const value = argv[++index];
      if (!value) parsed.errors.push("--checkpoint requires a path");
      else parsed.checkpoint = value;
      continue;
    }
    if (argument === "--now") {
      const value = argv[++index];
      if (!value) parsed.errors.push("--now requires an RFC 3339 timestamp");
      else parsed.now = value;
      continue;
    }
    if (argument === "--max-age") {
      const value = parseWholeSeconds(argv[++index]);
      if (value === null) parsed.errors.push("--max-age requires whole non-negative seconds");
      else parsed.maxAge = value;
      continue;
    }
    if (argument === "--future-skew") {
      const value = parseWholeSeconds(argv[++index]);
      if (value === null) parsed.errors.push("--future-skew requires whole non-negative seconds");
      else parsed.futureSkew = value;
      continue;
    }
    if (argument === "--format") {
      const value = argv[++index];
      if (value === "json" || value === "jsonl") parsed.format = value;
      else parsed.errors.push("--format must be json or jsonl");
      continue;
    }
    if (argument.startsWith("--")) {
      parsed.errors.push(`unknown option: ${argument}`);
      continue;
    }
    if (parsed.command === undefined) parsed.command = argument;
    else parsed.errors.push(`unexpected argument: ${argument}`);
  }
  if (parsed.futureSkew !== undefined && parsed.maxAge === undefined) {
    parsed.errors.push("--future-skew requires --max-age");
  }
  return parsed;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isAuditEntry(value: unknown): boolean {
  return (
    isRecord(value) &&
    typeof value.id === "string" &&
    typeof value.ts === "string" &&
    typeof value.kind === "string" &&
    typeof value.prevHash === "string" &&
    typeof value.hash === "string" &&
    "payload" in value
  );
}

function parseJsonLines(text: string): unknown[] {
  const out: unknown[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    out.push(JSON.parse(line) as unknown);
  }
  return out;
}

function parseInput(text: string, format?: InputFormat): unknown[] | unknown {
  if (format === "jsonl") return parseJsonLines(text);
  if (format === "json") return JSON.parse(text) as unknown;
  const trimmed = text.trim();
  if (trimmed.length === 0) throw new Error("input is empty");
  try {
    return JSON.parse(trimmed) as unknown;
  } catch {
    return parseJsonLines(trimmed);
  }
}

function aggregate(
  results: ReceiptVerification[],
  format: string,
): AggregateVerification {
  const total = results.length;
  const verified = results.filter((result) => result.state === "verified").length;
  if (total === 0) {
    return {
      ok: false,
      reason: "no_records",
      format,
      trust: "untrusted",
      state: "failed",
      verified: 0,
      total: 0,
      results,
    };
  }
  const failed = results.find((result) => result.state === "failed");
  if (failed) {
    return {
      ok: false,
      reason: failed.reason,
      format,
      trust: "untrusted",
      state: "failed",
      verified,
      total,
      results,
    };
  }
  const unchecked = results.find((result) => result.state === "legacy-unchecked");
  if (unchecked) {
    return {
      ok: false,
      reason: unchecked.reason,
      format,
      trust: "chain-only",
      state: "legacy-unchecked",
      legacy_unchecked: true,
      verified,
      total,
      results,
    };
  }
  return {
    ok: true,
    reason: "ok",
    format,
    trust: "ed25519-verified",
    state: "verified",
    verified,
    total,
    results,
  };
}

function failResult(format: string, reason: string): ReceiptVerification {
  return {
    ok: false,
    reason,
    format,
    trust: "untrusted",
    state: "failed",
  };
}

export const receiptSubcommand: Subcommand = {
  name: "receipt",
  description: "Offline-verify canonical Dirgha receipts, ledgers and checkpoints",
  async run(argv: string[], ctx: SubcommandCtx): Promise<number> {
    void ctx;
    const parsed = parseArgs(argv);
    if (parsed.errors.length > 0) {
      stderr.write(`${parsed.errors.join("; ")}\n`);
      return 2;
    }
    if (!parsed.command || parsed.command === "help") {
      stdout.write(HELP);
      return 0;
    }
    if (parsed.command !== "verify") {
      stderr.write(`Unknown receipt command: ${parsed.command}\n${HELP}`);
      return 2;
    }
    if (!parsed.input) {
      stderr.write("dirgha receipt verify requires --in <file>\n");
      return 2;
    }

    try {
      const verifyOptions: ReceiptVerifyOptions = {};
      if (parsed.now !== undefined) verifyOptions.now = parsed.now;
      if (parsed.maxAge !== undefined) verifyOptions.maxAgeSeconds = parsed.maxAge;
      if (parsed.futureSkew !== undefined) verifyOptions.futureSkewSeconds = parsed.futureSkew;
      if (parsed.key) {
        verifyOptions.publicKey = await readFile(parsed.key, "utf8");
      }
      if (parsed.trustStore) {
        const storeText = await readFile(parsed.trustStore, "utf8");
        const store = TrustStore.fromJSON(storeText);
        verifyOptions.keyResolver = store.resolver();
      }
      let checkpoint: ReceiptCheckpoint | null = null;
      if (parsed.checkpoint) {
        checkpoint = JSON.parse(await readFile(parsed.checkpoint, "utf8")) as ReceiptCheckpoint;
      }

      const text =
        parsed.input === "-" ? receiptStdin.read() : await readFile(parsed.input, "utf8");
      const parsedInput = parseInput(text, parsed.format);
      const list = Array.isArray(parsedInput) ? parsedInput : null;

      if (list !== null) {
        if (list.length === 0) {
          const result = aggregate([], "receipt-list");
          stdout.write(`${JSON.stringify(result, null, 2)}\n`);
          return 1;
        }
        if (list.every((item) => isRecord(item) && item.schema === CHAIN_ENTRY_SCHEMA)) {
          return writeLedgerResult(
            verifyLedger(list, {
              ...verifyOptions,
              ...(checkpoint ? { checkpoint } : {}),
            }),
          );
        }
        if (checkpoint) {
          const result = failResult("receipt-list", "checkpoint_requires_chain_entries");
          stdout.write(`${JSON.stringify(result, null, 2)}\n`);
          return 1;
        }
        if (list.every(isAuditEntry)) {
          const result = verifyLegacyAuditChain(list);
          stdout.write(`${JSON.stringify(result, null, 2)}\n`);
          return result.ok && result.state === "verified" ? 0 : 1;
        }
        const replayGuard = new ReplayGuard();
        const results = list
          .map((item) =>
            withReceiptAge(
              verifyAnyReceipt(item, { ...verifyOptions, replayGuard }),
              item,
              verifyOptions,
            ),
          )
          .map((result) => withKind(result));
        const result = aggregate(results, "receipt-list");
        stdout.write(`${JSON.stringify(result, null, 2)}\n`);
        return result.ok && result.state === "verified" ? 0 : 1;
      }

      const value = parsedInput;
      if (isRecord(value) && value.schema === CHAIN_ENTRY_SCHEMA) {
        return writeLedgerResult(
          verifyLedger([value], {
            ...verifyOptions,
            ...(checkpoint ? { checkpoint } : {}),
          }),
        );
      }
      if (checkpoint) {
        const result = failResult("single-record", "checkpoint_requires_chain_entries");
        stdout.write(`${JSON.stringify(result, null, 2)}\n`);
        return 1;
      }
      let result: ReceiptVerification | AggregateVerification;
      if (isRecord(value) && value.schema === HEAD_PIN_SCHEMA) {
        result = verifyHeadPin(value, verifyOptions);
      } else if (isRecord(value) && value.schema === RECEIPT_SCHEMA) {
        result = withKind(withReceiptAge(verifyReceipt(value, verifyOptions), value, verifyOptions));
      } else {
        result = withKind(withReceiptAge(verifyAnyReceipt(value, verifyOptions), value, verifyOptions));
      }
      stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      return result.ok && result.state === "verified" ? 0 : 1;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      stderr.write(`RECEIPT_ERROR: ${message}\n`);
      const failed = failResult("invalid-json", "malformed_input");
      failed.errors = [message];
      stdout.write(`${JSON.stringify(failed, null, 2)}\n`);
      return 1;
    }
  },
};
