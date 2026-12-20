/**
 * `dirgha spend` — shared spend authority CLI.
 *
 * Mutating commands default to an honest dry-run: they operate on an
 * in-memory snapshot seeded read-only from the ledger file, never create or
 * modify files, and mark their JSON output `dryRun: true`. Pass `--apply` to
 * persist a live mutation.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { stdout, stderr } from "node:process";
import { assertRealDispatchAllowed } from "../../safety/dry-run.js";
import type { Subcommand } from "./index.js";
import {
  SpendLedger,
  SpendValidationError,
  createSpendKeyFile,
  loadOrCreateSpendKey,
  readPublicKeyPem,
  readSpendKeyFile,
  signerFromKeyFile,
  spendKeyPathForDb,
  verifySpendExport,
  type SpendExport,
  type SpendKeyFile,
  type SpendSigner,
} from "../../spend/index.js";

const HELP = `Usage: dirgha spend <command> [options]

Shared spend authority (local ledger, no payment rails, no custody).
Mutating commands are dry-run by default; pass --apply to persist.

Commands:
  status [--db <path>] [--json]
      Show envelopes, balances, and totals (read-only snapshot).
  create-envelope --workspace <id> --scope-kind <kind> --scope-id <id>
                  --currency <usd_cents|micro_usdc|sats>
                  --per-tx <n> --day <n> --lifetime <n> --cumulative <n>
                  [--expires-at <iso>] [--payee <payee> ...]
                  [--db <path>] [--apply] [--json]
      Create an envelope. Zero/missing caps fail closed.
  authorize --envelope <id> --idempotency-key <key> --action-id <id>
            --action-digest <sha256:...> --amount <n>
            [--payee <payee>] [--purpose <text>]
            [--db <path>] [--apply] [--json]
      Atomically authorize and reserve amount. (alias: reserve)
  commit --reservation <id> --settlement-ref <ref> [--tx-hash <hash>]
         [--db <path>] [--apply] [--json]
      Move a reservation from in_flight to committed; idempotent.
  release --reservation <id> --reason <text>
          [--db <path>] [--apply] [--json]
      Release an in_flight reservation; idempotent.
  export [--db <path>] [--out <bundle.json>] [--key <keyfile>]
         [--public-key-out <public.pem>] [--json]
      Export the ledger bundle for offline verification.
  verify (--in <bundle.json> | --db <path>) --key <public.pem|keyfile> [--json]
      Offline-verify signatures, hash chains, and cap conservation.
  keygen [--out <keyfile>] [--kid <id>] [--force] [--json]
      Generate a local Ed25519 spend signing key (0600, private key never printed).

Options:
  --db <path>   Ledger path (default: ~/.dirgha/spend/ledger.db)
  --key <path>  Signing key file (default: <db>.key.json)
  --apply       Persist a live mutation (default is dry-run)
  --json        Machine-readable JSON output
  --help, -h    Show this help
`;

interface ParsedArgs {
  command?: string;
  flags: Map<string, string | true>;
  multi: Map<string, string[]>;
  errors: string[];
}

const VALUE_FLAGS = new Set([
  "db",
  "key",
  "out",
  "kid",
  "public-key-out",
  "in",
  "workspace",
  "scope-kind",
  "scope-id",
  "currency",
  "per-tx",
  "day",
  "lifetime",
  "cumulative",
  "expires-at",
  "envelope",
  "idempotency-key",
  "action-id",
  "action-digest",
  "amount",
  "payee",
  "purpose",
  "reservation",
  "settlement-ref",
  "tx-hash",
  "reason",
]);
const BOOL_FLAGS = new Set(["apply", "json", "help", "h", "force"]);

function parseArgs(argv: string[]): ParsedArgs {
  const flags = new Map<string, string | true>();
  const multi = new Map<string, string[]>();
  const errors: string[] = [];
  let command: string | undefined;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if (arg === "-h") {
      flags.set("help", true);
      continue;
    }
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      const name = eq >= 0 ? arg.slice(2, eq) : arg.slice(2);
      if (BOOL_FLAGS.has(name)) {
        if (eq >= 0) {
          errors.push(`--${name} does not take a value`);
        } else {
          flags.set(name, true);
        }
        continue;
      }
      if (!VALUE_FLAGS.has(name)) {
        errors.push(`unknown option: --${name}`);
        continue;
      }
      const value = eq >= 0 ? arg.slice(eq + 1) : argv[++index];
      if (value === undefined) {
        errors.push(`--${name} requires a value`);
        continue;
      }
      if (name === "payee") {
        const list = multi.get(name) ?? [];
        list.push(value);
        multi.set(name, list);
        flags.set(name, value);
      } else {
        flags.set(name, value);
      }
      continue;
    }
    if (command === undefined) command = arg;
    else errors.push(`unexpected argument: ${arg}`);
  }
  return { command, flags, multi, errors };
}

function stringFlag(parsed: ParsedArgs, name: string): string | undefined {
  const value = parsed.flags.get(name);
  return typeof value === "string" ? value : undefined;
}

function intFlag(parsed: ParsedArgs, name: string): number | undefined {
  const value = stringFlag(parsed, name);
  if (value === undefined) return undefined;
  if (!/^-?\d+$/.test(value.trim())) return Number.NaN;
  return Number(value);
}

function writeJson(value: unknown): void {
  stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

function defaultDbPath(): string {
  return join(homedir(), ".dirgha", "spend", "ledger.db");
}

function dbPathFor(parsed: ParsedArgs): string {
  return resolve(stringFlag(parsed, "db") ?? defaultDbPath());
}

function keyPathFor(parsed: ParsedArgs, dbPath: string): { path: string; explicit: boolean } {
  const explicit = stringFlag(parsed, "key");
  if (explicit) return { path: resolve(explicit), explicit: true };
  return { path: spendKeyPathForDb(dbPath), explicit: false };
}

async function resolveSignerForCommand(
  parsed: ParsedArgs,
  dbPath: string,
  apply: boolean,
): Promise<{ signer: SpendSigner; key: SpendKeyFile | null }> {
  const keyPath = keyPathFor(parsed, dbPath);
  if (apply) {
    const loaded = await loadOrCreateSpendKey(keyPath.path);
    return { signer: signerFromKeyFile(loaded.key), key: loaded.key };
  }
  if (keyPath.explicit) {
    const key = await readSpendKeyFile(keyPath.path);
    return { signer: signerFromKeyFile(key), key };
  }
  if (existsSync(keyPath.path)) {
    const key = await readSpendKeyFile(keyPath.path);
    return { signer: signerFromKeyFile(key), key };
  }
  // Dry-run with no existing key: ephemeral key in memory only, no file write.
  const ephemeral = createSpendKeyFile();
  return { signer: signerFromKeyFile(ephemeral), key: null };
}

async function openLedger(
  parsed: ParsedArgs,
  dbPath: string,
  apply: boolean,
): Promise<{ ledger: SpendLedger; key: SpendKeyFile | null }> {
  // Fail closed: a live ledger write is a spend dispatch. DRY_RUN must suppress
  // it (and the key file it may create) unless the operator explicitly allows
  // the spend kind with DRY_RUN_OVERRIDE. `--apply` is the call-site half of
  // that two-key override.
  if (apply) assertRealDispatchAllowed("spend", { override: true });
  const { signer, key } = await resolveSignerForCommand(parsed, dbPath, apply);
  const ledger = SpendLedger.open({
    path: dbPath,
    dryRun: !apply,
    signer,
  });
  return { ledger, key };
}

function fail(parsed: ParsedArgs, error: unknown, code = 2): number {
  const message = error instanceof Error ? error.message : String(error);
  const errorCode = error instanceof SpendValidationError ? error.code : "ERROR";
  if (parsed.flags.get("json") === true) {
    writeJson({ ok: false, dryRun: parsed.flags.get("apply") !== true, error: { code: errorCode, message } });
  } else {
    stderr.write(`SPEND_ERROR: ${message}\n`);
  }
  return code;
}

export const spendSubcommand: Subcommand = {
  name: "spend",
  description: "Shared spend authority: capped envelopes, reserve/commit/release ledger, offline verification",
  async run(argv: string[]): Promise<number> {
    const parsed = parseArgs(argv);
    const json = parsed.flags.get("json") === true;
    if (parsed.errors.length > 0) {
      if (json) writeJson({ ok: false, error: { code: "USAGE", message: parsed.errors.join("; ") } });
      else stderr.write(`${parsed.errors.join("; ")}\n${HELP}`);
      return 2;
    }
    const command = parsed.command;
    if (!command || command === "help" || parsed.flags.get("help") === true) {
      stdout.write(HELP);
      return 0;
    }
    const apply = parsed.flags.get("apply") === true;
    const dryRun = !apply;

    try {
      if (command === "keygen") {
        const out = resolve(
          stringFlag(parsed, "out") ?? join(homedir(), ".dirgha", "spend", "ledger.key.json"),
        );
        if (existsSync(out) && parsed.flags.get("force") !== true) {
          throw new SpendValidationError("KEY_EXISTS", `key file already exists: ${out} (use --force)`);
        }
        const kid = stringFlag(parsed, "kid") ?? "spend-key-1";
        const key = createSpendKeyFile(kid);
        await mkdir(dirname(out), { recursive: true, mode: 0o700 });
        await writeFile(out, `${JSON.stringify(key, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
        const payload = { ok: true, kid: key.kid, publicKeyPem: key.publicKeyPem, keyPath: out };
        if (json) writeJson(payload);
        else stdout.write(`spend key written: ${out}\nkid: ${key.kid}\n${key.publicKeyPem}`);
        return 0;
      }

      if (command === "status") {
        const dbPath = dbPathFor(parsed);
        const exists = existsSync(dbPath);
        const { ledger } = await openLedger(parsed, dbPath, false);
        try {
          const status = ledger.status();
          const payload = {
            ok: true,
            mode: apply ? "live" : "dry-run",
            dryRun,
            ledgerPath: dbPath,
            exists,
            envelopes: status.envelopes,
            totals: status.totals,
          };
          if (json) writeJson(payload);
          else {
            stdout.write(
              `spend ledger (${dryRun ? "dry-run" : "live"}): ${dbPath}${exists ? "" : " (missing)"}\n` +
                `  envelopes: ${status.totals.envelopes}  reservations: ${status.totals.reservations}  ` +
                `reserved: ${status.totals.reserved}  spent: ${status.totals.spent}  released: ${status.totals.released}\n`,
            );
            for (const balance of status.envelopes) {
              stdout.write(
                `  ${balance.envelope.id} [${balance.envelope.currency}] ` +
                  `spent=${balance.spent} reserved=${balance.reserved} day=${balance.dayUsed}/${balance.envelope.dayCap} ` +
                  `lifetime=${balance.lifetimeUsed}/${balance.envelope.lifetimeCap} spendable=${balance.remaining.spendable}\n`,
              );
            }
          }
          return 0;
        } finally {
          ledger.close();
        }
      }

      if (command === "create-envelope") {
        const dbPath = dbPathFor(parsed);
        const workspace = stringFlag(parsed, "workspace");
        const scopeKind = stringFlag(parsed, "scope-kind");
        const scopeId = stringFlag(parsed, "scope-id");
        const currency = stringFlag(parsed, "currency");
        const perTxCap = intFlag(parsed, "per-tx");
        const dayCap = intFlag(parsed, "day");
        const lifetimeCap = intFlag(parsed, "lifetime");
        const cumulativeCap = intFlag(parsed, "cumulative");
        if (!workspace || !scopeKind || !scopeId || !currency) {
          throw new SpendValidationError(
            "USAGE",
            "--workspace, --scope-kind, --scope-id, and --currency are required",
          );
        }
        const { ledger } = await openLedger(parsed, dbPath, apply);
        try {
          const envelope = ledger.createEnvelope({
            workspaceId: workspace,
            scope: { kind: scopeKind as never, id: scopeId },
            currency: currency as never,
            perTxCap: perTxCap as number,
            dayCap: dayCap as number,
            lifetimeCap: lifetimeCap as number,
            cumulativeCap: cumulativeCap as number,
            expiresAt: stringFlag(parsed, "expires-at") ?? null,
            payeeAllowlist: parsed.multi.get("payee") ?? null,
          });
          const payload = { ok: true, dryRun, envelope };
          if (json) writeJson(payload);
          else {
            stdout.write(
              `envelope ${envelope.id} ${dryRun ? "(dry-run, not persisted)" : "created"} ` +
                `[${envelope.currency}] perTx=${envelope.perTxCap} day=${envelope.dayCap} ` +
                `lifetime=${envelope.lifetimeCap} cumulative=${envelope.cumulativeCap}\n`,
            );
          }
          return 0;
        } finally {
          ledger.close();
        }
      }

      if (command === "authorize" || command === "reserve") {
        const dbPath = dbPathFor(parsed);
        const envelopeId = stringFlag(parsed, "envelope");
        const idempotencyKey = stringFlag(parsed, "idempotency-key");
        const actionId = stringFlag(parsed, "action-id");
        const actionDigest = stringFlag(parsed, "action-digest");
        const amount = intFlag(parsed, "amount");
        if (!envelopeId || !idempotencyKey || !actionId || !actionDigest || amount === undefined) {
          throw new SpendValidationError(
            "USAGE",
            "--envelope, --idempotency-key, --action-id, --action-digest, and --amount are required",
          );
        }
        const { ledger } = await openLedger(parsed, dbPath, apply);
        try {
          const result = ledger.authorize({
            envelopeId,
            idempotencyKey,
            actionId,
            actionDigest,
            amount,
            payee: stringFlag(parsed, "payee") ?? null,
            purpose: stringFlag(parsed, "purpose") ?? null,
          });
          if (json) writeJson(result);
          else {
            stdout.write(
              `${result.status.toUpperCase()}${result.status === "allowed" ? ` reservation=${result.reservationId} remaining=${result.remaining.spendable}` : ` reason=${result.reasonCode}`}` +
                `${result.dryRun ? " (dry-run)" : ""}\n`,
            );
          }
          return result.status === "allowed" ? 0 : 1;
        } finally {
          ledger.close();
        }
      }

      if (command === "commit") {
        const dbPath = dbPathFor(parsed);
        const reservationId = stringFlag(parsed, "reservation");
        const settlementRef = stringFlag(parsed, "settlement-ref");
        if (!reservationId || !settlementRef) {
          throw new SpendValidationError("USAGE", "--reservation and --settlement-ref are required");
        }
        const { ledger } = await openLedger(parsed, dbPath, apply);
        try {
          const result = ledger.commit({
            reservationId,
            settlementRef,
            txHash: stringFlag(parsed, "tx-hash") ?? null,
          });
          if (json) writeJson(result);
          else {
            stdout.write(
              result.status === "committed"
                ? `COMMITTED reservation=${result.reservationId} receipt=${result.receipt.receiptId}${result.dryRun ? " (dry-run)" : ""}\n`
                : `${result.status.toUpperCase()} reason=${result.reasonCode}\n`,
            );
          }
          return result.status === "committed" ? 0 : 1;
        } finally {
          ledger.close();
        }
      }

      if (command === "release") {
        const dbPath = dbPathFor(parsed);
        const reservationId = stringFlag(parsed, "reservation");
        const reason = stringFlag(parsed, "reason");
        if (!reservationId || !reason) {
          throw new SpendValidationError("USAGE", "--reservation and --reason are required");
        }
        const { ledger } = await openLedger(parsed, dbPath, apply);
        try {
          const result = ledger.release({ reservationId, reason });
          if (json) writeJson(result);
          else {
            stdout.write(
              result.status === "released"
                ? `RELEASED reservation=${result.reservationId} receipt=${result.receipt.receiptId}${result.dryRun ? " (dry-run)" : ""}\n`
                : `${result.status.toUpperCase()} reason=${result.reasonCode}\n`,
            );
          }
          return result.status === "released" ? 0 : 1;
        } finally {
          ledger.close();
        }
      }

      if (command === "export") {
        const dbPath = dbPathFor(parsed);
        const { ledger, key } = await openLedger(parsed, dbPath, false);
        let bundle: SpendExport;
        try {
          bundle = ledger.exportState();
        } finally {
          ledger.close();
        }
        // Align issuer metadata with the live key file when available.
        const keyPath = keyPathFor(parsed, dbPath);
        let publicKeyPem: string | null = key?.publicKeyPem ?? null;
        if (!publicKeyPem && existsSync(keyPath.path)) {
          const loaded = await readSpendKeyFile(keyPath.path);
          publicKeyPem = loaded.publicKeyPem;
          bundle.issuer = {
            kid: loaded.kid,
            publicKeyFingerprint: bundle.issuer.publicKeyFingerprint,
            publicKeyPem: loaded.publicKeyPem,
          };
        } else if (publicKeyPem) {
          bundle.issuer.publicKeyPem = publicKeyPem;
        } else if (bundle.audit.length > 0) {
          const last = bundle.audit[bundle.audit.length - 1]!;
          bundle.issuer = {
            kid: last.signature.kid,
            publicKeyFingerprint: last.issuer,
          };
        } else {
          delete bundle.issuer.publicKeyPem;
        }
        bundle.dryRun = false;
        const out = stringFlag(parsed, "out");
        const publicKeyOut = stringFlag(parsed, "public-key-out");
        if (publicKeyOut) {
          if (!publicKeyPem) {
            throw new SpendValidationError("KEY_FILE_MISSING", "--public-key-out requires an existing key file or --key");
          }
          const target = resolve(publicKeyOut);
          await mkdir(dirname(target), { recursive: true });
          await writeFile(target, publicKeyPem, { encoding: "utf8", mode: 0o644 });
        }
        if (out) {
          const target = resolve(out);
          await mkdir(dirname(target), { recursive: true });
          await writeFile(target, `${JSON.stringify(bundle, null, 2)}\n`, "utf8");
          const payload = {
            ok: true,
            out: target,
            ...(publicKeyOut ? { publicKeyOut: resolve(publicKeyOut) } : {}),
            counts: {
              envelopes: bundle.envelopes.length,
              reservations: bundle.reservations.length,
              entries: bundle.entries.length,
              receipts: bundle.receipts.length,
              audit: bundle.audit.length,
            },
          };
          if (json) writeJson(payload);
          else stdout.write(`exported spend ledger bundle to ${target}\n`);
        } else {
          writeJson(bundle);
        }
        return 0;
      }

      if (command === "verify") {
        const input = stringFlag(parsed, "in");
        const dbFlag = stringFlag(parsed, "db");
        const keyFlag = stringFlag(parsed, "key");
        if (!keyFlag) {
          throw new SpendValidationError("USAGE", "verify requires --key <public.pem|keyfile>");
        }
        if ((input && dbFlag) || (!input && !dbFlag)) {
          throw new SpendValidationError("USAGE", "verify requires exactly one of --in <bundle.json> or --db <path>");
        }
        const publicKeyPem = await readPublicKeyPem(resolve(keyFlag));
        let bundle: unknown;
        if (input) {
          let text: string;
          try {
            text = await readFile(resolve(input), "utf8");
          } catch (error) {
            throw new SpendValidationError(
              "BUNDLE_MISSING",
              `cannot read bundle ${input}: ${error instanceof Error ? error.message : String(error)}`,
            );
          }
          try {
            bundle = JSON.parse(text);
          } catch {
            throw new SpendValidationError("INVALID_BUNDLE", "bundle is not valid JSON");
          }
        } else {
          const dbPath = resolve(dbFlag!);
          const ephemeral = createSpendKeyFile();
          const ledger = SpendLedger.open({
            path: dbPath,
            dryRun: true,
            signer: signerFromKeyFile(ephemeral),
          });
          try {
            bundle = ledger.exportState();
          } finally {
            ledger.close();
          }
        }
        const result = verifySpendExport(bundle, publicKeyPem);
        if (json) writeJson(result);
        else {
          stdout.write(
            result.ok
              ? `spend ledger verified: ${result.verified.envelopes} envelopes, ${result.verified.reservations} reservations, ` +
                  `${result.verified.entries} entries, ${result.verified.receipts} receipts, ${result.verified.audit} audit events\n`
              : `spend ledger verification FAILED (${result.errors.length} errors)\n${result.errors
                  .map((error) => `  - ${error}`)
                  .join("\n")}\n`,
          );
        }
        return result.ok ? 0 : 1;
      }

      if (json) {
        writeJson({ ok: false, error: { code: "USAGE", message: `unknown spend command: ${command}` } });
      } else {
        stderr.write(`unknown spend command "${command}"\n${HELP}`);
      }
      return 2;
    } catch (error) {
      return fail(parsed, error);
    }
  },
};
