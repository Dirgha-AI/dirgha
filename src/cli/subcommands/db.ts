/**
 * `dirgha db migrate sqlite→postgres` — move the SQLite store to PostgreSQL.
 *
 * Dry-run by default: prints the schema/data diff and the exact DDL, writes
 * nothing to the target. Pass `--apply` to run the schema, rows and identity
 * sequences in one transaction, then verify every table, foreign key, row
 * count and row digest. Every completed migration (dry run or apply) emits a
 * signed `dirgha.receipt/v1` of kind `db.migration`; a failure before a plan
 * exits 1 without one.
 *
 * The Python/`psql` boundary is injectable (`createPsqlTarget`), so tests
 * drive the whole path with an in-memory target.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { mkdir, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { stdout, stderr } from 'node:process';
import type { Subcommand, SubcommandCtx } from './index.js';
import { parseFlags } from '../flags.js';
import { getOrCreateAuditKeyPair } from '../../gateway/audit/audit-keypair.js';
import { payloadSha256 } from '../../receipts/index.js';
import {
  buildDbMigrationReceiptPayload,
  createPsqlTarget,
  migrateSqliteToPostgres,
  openSqliteDatabase,
  signDbMigrationReceipt,
  type MigrationResult,
  type PostgresTarget,
  type PostgresTargetInfo,
} from '../../db/index.js';

const HELP = `Usage: dirgha db migrate sqlite→postgres [options]

Migrate the SQLite store to PostgreSQL. Dry-run by default: prints the
schema and row diff and the DDL that would run, and writes nothing to the
target. Pass --apply to create the schema, copy every row and reset the
identity sequences in one transaction, then verify every table, foreign
key, row count and row digest.

Options:
  --sqlite <path>        Source SQLite database (default ~/.dirgha/dirgha.db)
  --postgres-url <url>   Target PostgreSQL URL, or set DIRGHA_POSTGRES_URL
  --dry-run              Report the diff only (default unless --apply;
                         combining --apply and --dry-run is a usage error)
  --apply                Run the migration and the verification pass
  --out <file>           Write the migration plan JSON to this file
  --receipt-out <file>   Write the signed db.migration receipt here
                         (default .dirgha/receipts/<payload_sha256>.json);
                         every completed migration (dry run or apply) writes
                         one, while a failure before a plan (unopenable SQLite
                         file, psql error) exits 1 without a receipt
  --json                 Machine-readable output
  --help, -h             Show this help

Exit codes: 0 migrated or dry run clean, 1 verification failed or error,
2 usage error.
`;

export type MigrationDirection = 'sqlite->postgres';

export function normalizeDirection(raw: string): MigrationDirection | null {
  const cleaned = raw.toLowerCase().replace(/→/g, '->').replace(/\s+/g, '');
  if (
    cleaned === 'sqlite->postgres' ||
    cleaned === 'sqlite->postgresql' ||
    cleaned === 'sqlite-to-postgres' ||
    cleaned === 'sqlite:postgres'
  ) {
    return 'sqlite->postgres';
  }
  return null;
}

export function offlinePostgresTarget(label: string): PostgresTarget {
  const empty: PostgresTargetInfo = { tables: {}, foreignKeys: [] };
  return {
    describe: () => label,
    inspect: async () => empty,
    apply: async () => {
      throw new Error('No PostgreSQL target configured (pass --postgres-url or set DIRGHA_POSTGRES_URL).');
    },
    readRows: async () => [],
    close: async () => {},
  };
}

/** `--postgres-url` wins; otherwise `DIRGHA_POSTGRES_URL`; otherwise empty. */
export function resolvePostgresUrl(
  flags: Record<string, string | boolean>,
  env: Record<string, string | undefined> = process.env,
): string {
  if (typeof flags['postgres-url'] === 'string' && flags['postgres-url'].trim() !== '') {
    return flags['postgres-url'].trim();
  }
  return (env.DIRGHA_POSTGRES_URL ?? '').trim();
}

export interface DbMigrateDeps {
  /** Injectable target for tests; defaults to the psql target for the URL. */
  target?: PostgresTarget;
}

export async function runDbMigrate(
  argv: string[],
  cwd: string,
  deps: DbMigrateDeps = {},
): Promise<number> {
  const { flags, positionals } = parseFlags(argv);
  const directionRaw = positionals[1] ?? 'sqlite->postgres';
  const direction = normalizeDirection(directionRaw);
  if (!direction) {
    stderr.write(`Unknown migration direction '${directionRaw}'. Only sqlite→postgres is supported.\n`);
    return 2;
  }
  if (flags.apply === true && flags['dry-run'] === true) {
    stderr.write('--apply and --dry-run cannot be combined.\n');
    return 2;
  }
  const sqlitePath = resolve(
    cwd,
    typeof flags.sqlite === 'string' ? flags.sqlite : join(homedir(), '.dirgha', 'dirgha.db'),
  );
  const url = resolvePostgresUrl(flags);
  const apply = flags.apply === true;
  const json = flags.json === true;

  let db;
  try {
    db = openSqliteDatabase(sqlitePath);
  } catch (error) {
    stderr.write(
      `Cannot open SQLite database '${sqlitePath}': ${error instanceof Error ? error.message : String(error)}\n`,
    );
    return 1;
  }
  const target =
    deps.target ?? (url ? createPsqlTarget(url, { cwd }) : offlinePostgresTarget('not configured'));
  let result: MigrationResult;
  try {
    result = await migrateSqliteToPostgres({ db, target, dryRun: !apply });
  } catch (error) {
    stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    await target.close();
    db.close();
    return 1;
  }
  await target.close();
  db.close();

  const payload = buildDbMigrationReceiptPayload({
    plan: result.plan,
    verification: result.verification,
    dryRun: !apply,
  });
  const keyPair = getOrCreateAuditKeyPair(cwd);
  const receipt = signDbMigrationReceipt(payload, keyPair.privateKey, {
    keyId: `dirgha-cli:${keyPair.pubKeyHex.slice(0, 16)}`,
  });
  const digest = receipt.payload_sha256 ?? payloadSha256(payload as unknown as Record<string, unknown>);
  const receiptPath =
    typeof flags['receipt-out'] === 'string'
      ? resolve(cwd, flags['receipt-out'])
      : join(cwd, '.dirgha', 'receipts', `${digest}.json`);
  await mkdir(dirname(receiptPath), { recursive: true });
  await writeFile(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`, 'utf8');
  if (typeof flags.out === 'string') {
    const outPath = resolve(cwd, flags.out);
    await mkdir(dirname(outPath), { recursive: true });
    await writeFile(outPath, `${JSON.stringify(result.plan, null, 2)}\n`, 'utf8');
  }

  const verified = result.verification ? result.verification.ok : true;
  const ok = (!apply || verified) === true;
  if (json) {
    stdout.write(
      `${JSON.stringify(
        {
          ok,
          direction,
          dry_run: !apply,
          applied: result.applied,
          plan: result.plan,
          verification: result.verification ?? null,
          receipt: { path: receiptPath, payload_sha256: digest, key_id: receipt.key_id },
        },
        null,
        2,
      )}\n`,
    );
  } else {
    stdout.write(
      `${apply ? 'Migrated' : 'Dry run'}: ${result.plan.source.tables.length} table(s), ${result.plan.source.rows} row(s) — sqlite→postgres\n`,
    );
    stdout.write(`Target: ${result.plan.target.label}\n`);
    for (const diff of result.plan.diff.tables) {
      const state = !diff.targetExists
        ? 'new'
        : diff.missingColumns.length > 0 || diff.extraColumns.length > 0
          ? `columns differ (+${diff.missingColumns.length} missing, +${diff.extraColumns.length} extra)`
          : diff.targetRows === diff.sourceRows
            ? 'equal'
            : `${diff.targetRows} → ${diff.sourceRows} rows`;
      stdout.write(`  ${diff.table.padEnd(28)} ${String(diff.sourceRows).padStart(6)}  ${state}\n`);
    }
    if (result.verification) {
      stdout.write(`Verification: ${result.verification.ok ? 'PASS' : 'FAIL'}\n`);
      for (const issue of result.verification.issues) stdout.write(`  - ${issue}\n`);
      stdout.write(
        `  tables ${result.verification.tables.filter((t) => t.equal).length}/${result.verification.tables.length} equal, foreign keys ${result.verification.foreignKeys.target}/${result.verification.foreignKeys.source}\n`,
      );
    }
    stdout.write(`Receipt: ${receiptPath} (${digest})\n`);
  }
  return ok ? 0 : 1;
}

export const dbSubcommand: Subcommand = {
  name: 'db',
  description: 'Database migration (sqlite→postgres) with dry-run diff, verification and signed receipt',
  async run(argv: string[], ctx: SubcommandCtx): Promise<number> {
    const { flags, positionals } = parseFlags(argv);
    const cwd = ctx?.cwd ?? process.cwd();
    if (flags.help === true || flags.h === true || positionals.length === 0 || positionals[0] === 'help') {
      stdout.write(HELP);
      return 0;
    }
    const sub = positionals[0];
    if (sub === 'migrate') return runDbMigrate(argv, cwd);
    stderr.write(`Unknown db command '${sub}'. Run 'dirgha db migrate --help'.\n`);
    return 2;
  },
};
