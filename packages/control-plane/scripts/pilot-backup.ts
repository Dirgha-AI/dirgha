#!/usr/bin/env node
/**
 * Take a consistent snapshot of the control-plane database.
 *
 *   node scripts/pilot-backup.ts --db data/control-plane.sqlite --out backups/pilot-2026-12-05.sqlite
 *
 * The operator runbook documents the equivalent `sqlite3 ... ".backup ..."`
 * command. This entry point exists for hosts without the sqlite3 CLI; both use
 * SQLite's own consistent-copy path and produce a normal database file.
 */

import { backupPilotDatabase, PilotBackupError } from "../src/pilot/backup.ts";

function usage(): string {
  return "usage: node scripts/pilot-backup.ts --db <database> --out <new-backup-file>";
}

function argValue(args: string[], name: string): string | undefined {
  const index = args.indexOf(name);
  if (index === -1) return undefined;
  return args[index + 1];
}

function main(): number {
  const args = process.argv.slice(2);
  if (args.includes("--help") || args.includes("-h")) {
    process.stdout.write(`${usage()}\n`);
    return 0;
  }
  const databasePath = argValue(args, "--db");
  const backupPath = argValue(args, "--out");
  if (!databasePath || !backupPath) {
    process.stderr.write(`${usage()}\n`);
    return 2;
  }
  try {
    const result = backupPilotDatabase(databasePath, backupPath);
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return 0;
  } catch (error) {
    const code = error instanceof PilotBackupError ? error.code : "backup_failed";
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`${JSON.stringify({ ok: false, error: { code, message } }, null, 2)}\n`);
    return 1;
  }
}

process.exitCode = main();
