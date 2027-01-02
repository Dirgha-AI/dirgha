/**
 * Append-only audit writer. The `dirgha audit list/tail/search` reader
 * already exists at ~/.dirgha/audit/events.jsonl; this module is the
 * producer side that was missing — without it, the audit subcommand
 * always reported "no audit entries yet".
 *
 * Every append swallows errors. Audit writes must never break the
 * actual CLI run; missing audit entries are a degraded feature, not
 * a fatal failure.
 */

import { homedir } from 'node:os';
import { join } from 'node:path';
import { appendPrivateFile, ensurePrivateDir } from '../utils/fs.js';

export interface AuditEntry {
  ts: string;
  kind: string;
  actor?: string;
  summary?: string;
  [key: string]: unknown;
}

// Resolve at call time so tests and hermetic HOME redirection work even
// after this module has been imported. DIRGHA_AUDIT_DIR is an explicit
// override for tests and isolated runners.
function auditDir(): string {
  return process.env.DIRGHA_AUDIT_DIR || join(homedir(), '.dirgha', 'audit');
}

function auditFile(): string {
  return join(auditDir(), 'events.jsonl');
}

let ensuredDir: string | null = null;

async function ensure(): Promise<void> {
  const dir = auditDir();
  if (ensuredDir === dir) return;
  await ensurePrivateDir(dir);
  ensuredDir = dir;
}

export async function appendAudit(partial: { kind: string; actor?: string; summary?: string; [key: string]: unknown }): Promise<void> {
  try {
    await ensure();
    const entry = { ts: new Date().toISOString(), ...partial };
    await appendPrivateFile(auditFile(), JSON.stringify(entry) + '\n');
  } catch { /* never break the CLI run for an audit write */ }
}

/**
 * Strict append for callers whose invariant is "the record exists, or the run fails"
 * (SAL-212). Nothing is swallowed: a failed mkdir or write rejects and the caller must
 * abort. Kept separate from `appendAudit` so the forgiving behaviour above stays intact for
 * callers that treat a missing audit line as a degraded feature. The host receipt ledger does
 * not use this module at all — `dirgha_hostd::HostState::append_receipt` is already strict.
 */
export async function appendAuditStrict(partial: { kind: string; actor?: string; summary?: string; [key: string]: unknown }): Promise<void> {
  await ensure();
  const entry = { ts: new Date().toISOString(), ...partial };
  await appendPrivateFile(auditFile(), JSON.stringify(entry) + '\n');
}
