# Kill and restore drill — measured RTO and RPO on one host

`scripts/db-kill-restore-drill.mjs` measures what happens when the single host
dies between backups. It is the recovery exercise behind the RTO/RPO numbers
in [`SLA-SCHEDULE.md`](SLA-SCHEDULE.md#recovery-posture) and the
database-loss game day in
[`INCIDENT-RESPONSE-COMMS.md`](INCIDENT-RESPONSE-COMMS.md#12-tabletop-and-game-day-record).

<!-- evidence: scripts/__tests__/db-kill-restore-drill.test.mjs -->

## What the drill does

1. Seeds a real control-plane SQLite database with the real schema, a real
   Ed25519 workspace key, a signed evidence bundle, an API token and
   `--rows` synthetic trace rows of `--row-bytes` each.
2. Starts the real control-plane server against it and waits for
   `GET /api/v1/health` to report `database: ok`.
3. Writes acknowledged records through the HTTP API
   (`POST /api/v1/workspaces/:wid/issues`) before the backup.
4. Takes a real backup bundle with `scripts/backup-control-plane.mjs` while
   the server is running (`VACUUM INTO` snapshot).
5. Writes more acknowledged records through the API after the backup — these
   are the writes a host loss before the next backup would lose.
6. Kills the server with `SIGKILL` and moves the live data directory away
   (the host volume is gone).
7. Restores the bundle into a fresh directory with
   `scripts/restore-control-plane.mjs`, verifies integrity, schema version,
   row counts and the database SHA-256 against the manifest, then starts the
   real server against the restored database and waits for health.
8. Reads the restored records back through the API: every pre-backup record
   must be present and every post-backup record must be absent.

## Measured numbers (2026-12-27)

Environment: one InstaBox sandbox (`sanc-305-ops`), Linux x64, 4 vCPU,
8,032 MiB RAM, Node v22.23.5, `node:sqlite`, same-host restore, scratch disk.
Every run passed all checks: `integrityCheck`, `schemaVersionMatch`,
`rowCountsMatch`, `checksumMatch`, `preBackupWritesPreserved` (5/5),
`postBackupWritesLost` (10/10), `killedBySigkill`, `backupExitZero`,
`restoreExitZero`, `rtoMeasured`.

| Database | Rows × bytes | RTO (kill → healthy) | Restore | Backup | RPO window | Lost acked writes |
|---|---|---:|---:|---:|---:|---:|
| 102.2 MB | 50,000 × 1,024 | 845 ms | 332 ms | 502 ms | 680 ms | 10/10 |
| 203.7 MB | 100,000 × 1,024 | 1,111 ms | 557 ms | 718 ms | 901 ms | 10/10 |
| 203.7 MB | 100,000 × 1,024 | 1,309 ms | 691 ms | 679 ms | 855 ms | 10/10 |
| 203.7 MB | 100,000 × 1,024 | 1,318 ms | 683 ms | 1,104 ms | 1,289 ms | 10/10 |
| 203.7 MB | 100,000 × 1,024 | 1,166 ms | 553 ms | 790 ms | 964 ms | 10/10 |
| 203.7 MB | 100,000 × 1,024 | 1,128 ms | 568 ms | 724 ms | 894 ms | 10/10 |
| 406.7 MB | 200,000 × 1,024 | 2,118 ms | 1,169 ms | 1,330 ms | 1,504 ms | 10/10 |
| 203.7 MB (recheck) | 100,000 × 1,024 | 1,743 ms | 793 ms | 1,306 ms | 1,506 ms | 10/10 |

**203.7 MB summary (5 runs):** RTO median **1,166 ms** (min 1,111, max
1,318); restore median **568 ms**; backup median **724 ms**; RPO window
median **901 ms**. Every run preserved 5/5 pre-backup acknowledged records
and lost exactly the 10/10 post-backup acknowledged records, as expected for
a backup taken before those writes. The recheck row is a later run on the
same box (after a code-only change, while the box was busier); treat the
same-host RTO for a ~200 MB database as roughly 1.1–1.7 s on this class of
host.

## How to read the numbers

- **RTO** is measured from `SIGKILL` to the restored service answering
  `GET /api/v1/health` with `database: ok`. It includes the host-loss move,
  the restore, the checksum verification and server start. It excludes
  fetching the bundle from off-host storage, DNS or traffic cutover, and
  re-provisioning a replacement host.
- **RPO** equals the backup interval: with the daily 02:00 backup, up to 24
  hours of writes can be lost. The drill's **RPO window** is the time between
  the newest record in the backup and the kill (0.7–1.5 s here because the
  drill writes immediately after the backup); it shows the restore recovers
  everything in the bundle and loses exactly the acknowledged writes after
  the snapshot.
- These are single-host, same-disk-class numbers on a seeded database. They
  are not a production RTO and not a failover claim: there is no failover.

## Reproduce

```bash
node scripts/db-kill-restore-drill.mjs --rows 100000 --row-bytes 1024 --json
node scripts/db-kill-restore-drill.mjs --rows 200000 --row-bytes 1024 --out kill-drill.json
```

Options: `--rows` (default 20,000), `--row-bytes` (default 512),
`--pre-writes` (default 5), `--post-writes` (default 10),
`--startup-timeout-ms` (default 30,000), `--out <file>`, `--json`, `--keep`.
Exit codes: 0 pass, 1 drill failure, 2 usage error. The drill needs
`node_modules` installed (it starts the real control-plane server) and a Node
build with `node:sqlite`.

## Relationship to the backup drill

[`BACKUP-RESTORE-DRILL.md`](BACKUP-RESTORE-DRILL.md) proves a bundle can be
restored and its evidence cryptographically verified on a tiny seeded
database (weekly CI). This drill adds the kill, the host-loss move, the
acknowledged writes before and after the backup, and the RTO/RPO
measurements on a database of realistic size. Both run on scratch
directories and delete them afterwards.
