# Backup and restore drill

A drill proves the backup you actually hold can be restored, started and
verified. It is not a check that the backup file exists. Run it at least once a
quarter and after every schema migration or key-custody change
([pilot-operations.md](../pilot-operations.md), [BACKUP-RESTORE.md](../../deploy/compose/BACKUP-RESTORE.md)).

Backup and restore is a release gate for the single-writer SQLite design
([ADR 0001](../adr/0001-single-writer-sqlite.md)). This page is the drill
runbook; the day-to-day procedure and scheduling live in
[deploy/compose/BACKUP-RESTORE.md](../../deploy/compose/BACKUP-RESTORE.md).

## Scope

| What | Where | Covered by the bundle? |
|---|---|---|
| Control-plane SQLite database | `DIRGHA_DB_PATH` (default `data/control-plane.sqlite`; container `/data/dirgha.db`, [env.md](../deploy/env.md)) | Yes — consistent `VACUUM INTO` snapshot |
| Tables: users, sessions, workspaces, policies, approvals, traces, scans, evidence bundles, published artifacts, billing rows | SQLite ([schema.ts](../../packages/control-plane/src/db/schema.ts)) | Yes |
| Workspace files and history | `workspaces/<workspace-id>/`, `workspace-history/<workspace-id>.json` beside the database ([files.ts](../../packages/control-plane/src/workspaces/files.ts), [DATA-FLOW.md](../security/DATA-FLOW.md)) | **No** |
| `DIRGHA_MASTER_KEY`, OAuth/provider/billing secrets, `.env` | Deployment secret store | **No** — presence only (`key-required`, `master-key-bundled: false`) |
| External systems: object storage, billing provider, email, OAuth providers | Outside the deployment | **No** |

The whole deployment shares one database file, so the residency unit is the
deployment, not a workspace ([DATA-RESIDENCY.md](../privacy/DATA-RESIDENCY.md)).

## RPO / RTO targets

These are **targets**, not measured promises. Replace the RTO target with the
number measured in the latest drill.

| Metric | Target | Basis |
|---|---|---|
| RPO | Equal to the backup interval — up to 24 h of writes with the daily 02:00 backup | [BACKUP-RESTORE.md](../../deploy/compose/BACKUP-RESTORE.md) "RPO/RTO limits" |
| RTO | Under 60 minutes for a sub-GB database restored on the same VM, including service start and health check | Planning target; the 2026-12-22 in-repo drill measured 9.6-16.4 s from restore start to health on a tiny seeded database across runs — a lower bound, not a production RTO |

There is no failover: SQLite is single-writer and the topology is one host
([KNOWN-LIMITS.md](../KNOWN-LIMITS.md)). RTO here means "host down until the
volume is restored somewhere else", not an automatic switch.

The kill/restore drill ([`RTO-RPO-DRILL.md`](RTO-RPO-DRILL.md)) measures the
same-host recovery on a realistic database: on 2026-12-27 a 203.7 MB database
reached health in a median 1,166 ms after `SIGKILL` and host-volume loss
(5 runs, 1,111–1,318 ms), losing exactly the acknowledged writes made after
the backup.

## Prerequisites

- Node.js >= 22.6 (`package.json` `engines`), and dependencies installed
  (`npm ci` at the repository root). Without `node_modules` the control plane
  cannot start.
- A bundle from `scripts/backup-control-plane.mjs`, ideally the newest one from
  off-host storage — drill what you actually stored, not a fresh local copy.
- `DIRGHA_MASTER_KEY` from the secret store if `manifest.json` says
  `key-required: true`.
- A scratch directory outside the live data directory.
- `sqlite3` is optional; `node:sqlite` is the fallback used below.

## Drill procedure

### 1. Take or fetch the bundle

While the service is running, the documented snapshot is:

```bash
node scripts/backup-control-plane.mjs --data-dir <data-dir> --out <bundle-dir>
```

It uses SQLite's `VACUUM INTO`, so the snapshot is consistent even with an
active writer. The bundle is `<db-file>` + `manifest.json` +
`config.metadata.json` + `SHA256SUMS`, with 0700 directory and 0600 file modes.
Expected output ends with `integrity: ok` and `master-key-bundled: false`.

A cold copy is the alternative: stop the service, then
`sqlite3 <db> ".backup '<out>.sqlite'"` ([pilot-operations.md](../pilot-operations.md))
or copy the database with the service stopped. Never copy a live database file
by hand and ignore its `-wal`/`-shm`.

### 2. Verify the bundle checksums

```bash
cd <bundle-dir>
sha256sum -c SHA256SUMS
```

On Windows, compare `Get-FileHash -Algorithm SHA256 <db-file>` with the line in
`SHA256SUMS`. The restore script re-checks checksums, manifest, config,
integrity, schema version and row counts before it writes anything, so this
step is an early warning, not the only gate.

### 3. Restore into a scratch directory

```bash
node scripts/restore-control-plane.mjs --bundle <bundle-dir> --target-dir <scratch-dir>
```

Expected: exit 0, and output reporting `restored:`, `database:`, `config:`,
`schema-version:`, `key-required:`, `master-key-bundled: false`, `health: ok`.

A non-empty target is refused without `--force`. Do not use `--force` in the
drill unless the target is a scratch directory you own; `--force` replaces the
managed database, its `-wal`/`-shm` and `config.metadata.json`, and does **not**
keep the previous database.

### 4. Check integrity and row counts

```bash
sqlite3 <scratch-dir>/dirgha.db "PRAGMA integrity_check;"
```

If `sqlite3` is not installed (it is absent on the Windows laptop), the same
check through `node:sqlite`:

```bash
"import { DatabaseSync } from 'node:sqlite'; const db = new DatabaseSync(process.argv[1], { readOnly: true }); console.log(db.prepare('PRAGMA integrity_check').all()); db.close();" <scratch-dir>/dirgha.db | node --input-type=module -
```

Expect `ok`. Then compare the `users`, `workspaces`, `policies`,
`workspace_keys` and `evidence_bundles` row counts with `manifest.json`.

### 5. Start the control plane against the restored copy

The automated drill (below) does this step for you on a scratch database; the
manual equivalent is:

```bash
DIRGHA_DB_PATH=<scratch-dir>/dirgha.db PORT=4199 node packages/control-plane/src/server.ts
```

In another shell:

```bash
curl -s http://127.0.0.1:4199/api/v1/health
curl -s http://127.0.0.1:4199/api/health
```

Both routes are registered in
[health/routes.ts](../../packages/control-plane/src/health/routes.ts); the body
reports status, service, version, time and a database boolean. If
`key-required: true`, re-provision `DIRGHA_MASTER_KEY` first and smoke-test one
signing or decryption operation.

### 6. Verify evidence and receipts

From the restored database, export the newest evidence bundle and verify it
offline ([AGENT-INTEGRATION.md](../AGENT-INTEGRATION.md)):

```bash
dirgha evidence verify --in <evidence-bundle.json> --key <trusted-public.pem>
```

Per-host receipts, which stay verifiable with the daemon stopped:

```bash
dirgha-hostd verify-ledger --ledger <dir>/ledger.jsonl --pubkey <dir>/host.pub
```

`dirgha evidence verify` exits 0 only when the chain is unbroken and every
signature matches the supplied public key; a broken chain exits 2. The API's
own path is `POST /api/v1/evidence/bundles/verify`, backed by
[verify.ts](../../packages/control-plane/src/evidence/verify.ts).

If the restored database has no evidence rows, record the step as **not
exercised**; do not count it as a pass.

### 7. Record the result

Write down: date, bundle id/digest from `manifest.json`, schema version, row
counts, health output, evidence verification result, measured RTO (from restore
start to health `ok`), and the operator. Keep it next to the backup log, and
update the RTO target above with the measurement.

## Rollback

- The restore script verifies before writing and rolls back on failure, so a
  failed drill leaves the scratch target unusable but the live data untouched.
  The simplest rollback for a drill is to delete the scratch directory.
- Before restoring over a live data directory, take a fresh backup: `--force`
  does not keep the previous database.
- The pilot restore path keeps `<target>.pre-restore-<timestamp>` beside the
  target; roll back by stopping the service and copying it over:

  ```bash
  cp "$DIRGHA_DB_PATH.pre-restore-<timestamp>" "$DIRGHA_DB_PATH"
  ```

- After any bad restore: stop the service, put the previous bundle back with a
  scratch restore (or copy the pre-restore file), remove stale `-wal`/`-shm`,
  start, and repeat the health check.

## Honest gaps

What this drill cannot yet do automatically:

1. **No verify-only CLI.** Verifying a bundle without a target means restoring
   into a scratch directory and deleting it ([BACKUP-RESTORE.md](../../deploy/compose/BACKUP-RESTORE.md) "Verify only").
2. **Workspace files are not in the bundle.** `workspaces/` and
   `workspace-history/` live beside the database and need a separate copy; no
   script does that today.
3. **The master key is never in the bundle.** Without the secret store the
   bundle is restorable but unusable (encrypted workspace keys stay unreadable).
4. **Off-host copy and retention are manual.** The scripts write a local
   bundle; moving it off-host, rotating it and deleting aged copies is an
   operator duty. The bundle is plaintext SQLite and must be protected like the
   database.
5. **WAL window.** Only the `VACUUM INTO` snapshot is in the bundle; writes
   after the snapshot start are in the next bundle.
6. **Production scheduling and retention are still operator-owned.** The drill
   itself now runs weekly in `.github/workflows/backup-drill.yml`, but that
   proves the in-repo scripts against a scratch database, not the production
   host; off-host retrieval, retention and deletion remain manual.
7. **`sqlite3` may be absent**, so the drill uses `node:sqlite` for the
   integrity check.
8. **No HA.** Single writer, one host, no failover; RTO is manual by design.
9. **Backups hold personal data.** Restrict access and delete them under the
   same retention window as the records they contain
   ([pilot-operations.md](../pilot-operations.md)).

## Automated drill script

`scripts/backup-restore-drill.mjs` runs steps 1-5 as one command. It seeds a
throwaway SQLite database with the real control-plane schema, or stages a copy
of a database passed with `--db <path>`, takes a real bundle with
`backup-control-plane.mjs`, restores it with `restore-control-plane.mjs` into a
second scratch directory, re-checks `PRAGMA integrity_check`, the schema
version, the row counts and the database SHA256 against `manifest.json`, then:

- starts the real control-plane server (`packages/control-plane/src/server.ts`)
  against the restored database on an ephemeral `127.0.0.1` port;
- polls `GET /api/v1/health` with a bounded timeout and requires HTTP 200 with a
  valid JSON body whose database check is `ok` (a non-200, invalid JSON or a
  server that exits fails the drill, never a fake pass);
- writes one known API token into the restored *scratch* copy, then reads a
  restored workspace and evidence bundle back through
  `GET /api/v1/workspaces` and `GET /api/v1/evidence/bundles/<id>`;
- in seeded mode creates a **real Ed25519 workspace keypair**, encrypts the
  private key with a fresh per-run test master key (the same AES-256-GCM path
  the service uses), and seeds a genuinely signed `dirgha.evidence-bundle/1`
  receipt. After restore it decrypts the restored ciphertext with that master
  key, requires the derived public key to match the restored fingerprint, and
  posts the restored document to `POST /api/v1/evidence/bundles/verify`, which
  loads the public key from the *restored* database. A pass therefore means the
  signature verifies against the restored trusted key, not that the row was
  copied intact;
- posts one tampered copy (a single flipped decision, still structurally valid
  but signature-breaking) to the same endpoint and requires `ok: false`, so a
  verifier that accepts anything fails the drill;
- reports the verification result and the trusted key fingerprint
  (`key:sha256:...`) in the summary. The private key and master key are never
  written to the summary or stdout;
- stops the server (`SIGTERM`, then `SIGKILL` after a bound) and deletes every
  scratch directory, on success and on failure;
- reports measured `durations` (`backupMs`, `restoreMs`, `verifyMs`,
  `startupToHealthyMs`, `totalMs`) and `rtoMs`, measured from restore start to
  health `ok`.

```bash
node scripts/backup-restore-drill.mjs --json
node scripts/backup-restore-drill.mjs --db <path-to-a-database-copy>
node scripts/backup-restore-drill.mjs --startup-timeout-ms 120000
```

`--json` prints one summary object with schema
`dirgha.backup-restore-drill/v1`; `--help` lists the options. Exit codes: 0 when
the drill passes or skips, 1 when it fails, 2 for a usage error. Without `--db`
the script needs `node:sqlite`; when that module is missing it prints an
explicit SKIP with the reason instead of pretending to pass. Starting the
restored service needs the control-plane dependencies in `node_modules`, so
the drill runs `npm ci` first in CI.

`.github/workflows/backup-drill.yml` runs `npm run backup:drill` weekly
(Monday 03:00 UTC) and on `workflow_dispatch`, on Node 24 with `contents: read`
and the same pinned action SHAs as `ci-heavy.yml`; `ci-heavy.yml` also runs the drill on
pull requests. `scripts/docs-backup-drill-workflow.test.mjs` fails the docs
gates if that workflow stops invoking the drill or the runbook stops describing
the cryptographic verification.

## Measured drill (2026-12-22)

Environment: `dirgha-server` (Linux, 2 vCPU), Node v22.23.5 with `node:sqlite`.
Command: `node scripts/backup-restore-drill.mjs --json`, using
`scripts/backup-control-plane.mjs` and `scripts/restore-control-plane.mjs` from
this tree, then starting the real control-plane server against the restored
database.

| Source | Database measured | Result | Durations | `rtoMs` |
|---|---|---|---|---|
| Seeded control-plane schema with a real Ed25519 workspace key and signed receipt | 94 tables; 1 row each in users, workspaces, workspace_members, workspace_keys, policies, evidence_bundles | pass | backup 2985 ms, restore 1825 ms, verify 475 ms, startup-to-healthy 7993 ms, total 29701 ms | 10316 |

Every passing run reported `integrityCheck: "ok"`, `schemaVersionMatch: true`,
`rowCountsMatch: true`, `checksumMatch: true`, `configMetadata: true`,
`restoredKeyDecryptable: true`, exit codes 0 for both the backup and restore
children, `GET /api/v1/health` HTTP 200 with `database: ok`, the restored
workspace `wsp_drill1`, and evidence `evb_drill1` verified through
`POST /api/v1/evidence/bundles/verify` (`ok: true`, 1/1 receipts) against the
restored workspace key fingerprint. A tampered copy of the same document was
rejected with `signature verification failed`, and the run reported
`tamperedEvidenceRejected: true`. The bundle had `keyRequired: true`; the
drill's per-run test master key decrypted the restored ciphertext, but the
real deployment's master key is still operator-supplied and never bundled.

What `rtoMs` is: restore start to health `ok`, including restore, post-restore
verification and service startup. It excludes taking the bundle and the
pre-restore checksum pass, and it is **not** a production RTO: off-host
retrieval, master-key custody, TLS/DNS and a real deployment database are
outside this measurement. Durations move with host load: across runs of the
same drill on the same host, total was 27-49 s, startup-to-healthy 7.8-10.9 s
and `rtoMs` 9.6-16.4 s, so treat them as one local measurement, not a promise.

Before 2026-12-22 the drill stopped after restore verification. Those
restore-only runs measured 603-989 ms across sources and are not comparable
with the end-to-end numbers above.
