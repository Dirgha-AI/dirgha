#!/usr/bin/env node
/**
 * Restore the control-plane database from a pilot backup.
 *
 *   node scripts/pilot-restore.ts --backup backups/pilot-2026-12-05.sqlite --db data/control-plane.sqlite
 *
 * The script refuses a missing, truncated, partial, older or newer backup
 * before touching the target. It prints the row counts and audit-chain length
 * for the backup, the target before the restore and the restored target; the
 * three must agree after the copy or the restore is reported as failed.
 *
 * Stop the control plane first. A pre-restore copy is kept beside the target.
 */

import {
  PilotBackupError,
  restorePilotDatabase,
  type PilotDatabaseSummary,
} from "../src/pilot/backup.ts";

function usage(): string {
  return "usage: node scripts/pilot-restore.ts --backup <backup-file> --db <target-database>";
}

function argValue(args: string[], name: string): string | undefined {
  const index = args.indexOf(name);
  if (index === -1) return undefined;
  return args[index + 1];
}

function brief(summary: PilotDatabaseSummary | null): unknown {
  if (!summary) return null;
  return {
    schemaVersion: summary.schemaVersion,
    auditChainLength: summary.auditChainLength,
    rowCounts: summary.tables,
  };
}

function main(): number {
  const args = process.argv.slice(2);
  if (args.includes("--help") || args.includes("-h")) {
    process.stdout.write(`${usage()}\n`);
    return 0;
  }
  const backupPath = argValue(args, "--backup");
  const databasePath = argValue(args, "--db");
  if (!backupPath || !databasePath) {
    process.stderr.write(`${usage()}\n`);
    return 2;
  }
  try {
    const result = restorePilotDatabase({ backupPath, databasePath });
    process.stdout.write(
      `${JSON.stringify(
        {
          ok: true,
          backupPath: result.backupPath,
          databasePath: result.databasePath,
          schemaVersion: result.schemaVersion,
          verified: result.verified,
          safetyCopy: result.safetyCopy,
          targetBefore: brief(result.targetBefore),
          backup: brief(result.backup),
          restored: brief(result.restored),
        },
        null,
        2,
      )}\n`,
    );
    return 0;
  } catch (error) {
    const code = error instanceof PilotBackupError ? error.code : "restore_failed";
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`${JSON.stringify({ ok: false, error: { code, message } }, null, 2)}\n`);
    return 1;
  }
}

process.exitCode = main();
