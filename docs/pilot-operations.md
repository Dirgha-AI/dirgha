# Operating the pilot pipeline

<!-- evidence: packages/control-plane/test/pilot.test.ts -->

This runbook is for the operator on call for the Dirgha pilot pipeline. It
covers the three things that page someone: reading the counters, finding the
event that explains a transition, and putting the database back after a bad
change. It assumes you can reach the control plane and its database file; it
does not assume you have read the source.

The pipeline is one workspace. Name it with `DIRGHA_PILOT_WORKSPACE_ID`; with
that unset the pilot routes answer `503 pilot_not_configured` rather than
guessing a tenant.

## 1. Read the counters

The endpoint is admin-only. Use a workspace owner/admin token:

```bash
curl -sS \
  -H "Authorization: Bearer $DIRGHA_TOKEN" \
  "http://127.0.0.1:4100/api/v1/pilot/metrics" | jq
```

A viewer gets `403`; an unauthenticated caller gets `401`. The response is
plain JSON with a fixed shape. Every lifecycle key is present even when its
value is `0`, so a chart can show an empty stage instead of a gap.

```json
{
  "schemaVersion": 1,
  "module": "pilot",
  "generatedAt": "2026-12-05T06:00:00.000Z",
  "requests": {
    "byStage": {
      "intake": 4, "qualified": 2, "proposed": 1, "signed": 1,
      "onboarding": 0, "running": 1, "review": 0, "closed": 1
    }
  },
  "qualification": { "byBand": { "accept": 3, "review": 2, "decline": 1 } },
  "stageTransitions": {
    "byActorRole": {
      "owner": 0, "admin": 5, "approver": 0,
      "viewer": 0, "public": 0, "unknown": 0
    }
  },
  "deliveryRuns": {
    "byState": { "queued": 0, "running": 1, "review": 0, "closed": 2, "blocked": 0 }
  },
  "gateRefusals": 1,
  "intake": { "rateLimitHits": 0 },
  "auditExport": { "runs": 2 }
}
```

How to read each group:

| Counter | What it means | What to do when it looks wrong |
|---|---|---|
| `requests.byStage` | Where every stored request sits now. | A pile in `intake` usually means no one has qualified it; a pile in `proposed` means proposals are waiting on the client. |
| `qualification.byBand` | The deterministic scorer's band for every request. `decline` requests are never auto-accepted. | A sudden run of `decline` is usually a form or scoring change, not a sales problem. |
| `stageTransitions.byActorRole` | Stage moves grouped by the actor's role at the time of the move. Older rows without a recorded role fall back to the actor's current seat. | All `admin` and no `approver` means gate approvals are not being recorded; check the audit export. |
| `deliveryRuns.byState` | Delivery runs by state. `blocked` is a side state; a run keeps the state it paused at. | A `blocked` run has a reason on its row and an event line; read both before unblocking. |
| `gateRefusals` | Stored `refused` decisions across the three lifecycle gates. | A refusal is final. A new attempt is a new request, not a changed decision. |
| `intake.rateLimitHits` | Intake submissions refused by the per-address or per-contact rate limit. | A spike is either a retry loop or abuse. The limiter stores only hashes, so it cannot tell you the address. |
| `auditExport.runs` | Successful stage-audit exports since this process started. | Zero while someone claims they exported means the export failed before returning bytes. |

Two counters are per process and reset on restart: `intake.rateLimitHits`
(because the limiter is in memory) and `auditExport.runs` (because it counts
successful responses, not a table). The rest is read from the database and
survives a restart.

The snapshot carries no request row, contact name, address, org, note or id.
If you need the record behind a number, use the admin queue
(`GET /api/v1/pilot/requests`) with the same token.

## 2. Read the lifecycle event log

Every lifecycle transition writes one JSON line. The default sink is `stderr`;
set `DIRGHA_PILOT_EVENT_SINK` to a file path to capture it, or to `off` to
disable it. A line looks like this:

```json
{"event":"pilot.transition","schema":1,"at":"2026-12-05T06:01:02.000Z","request":"req_4f1c9a02b7d3e651","stage":"qualified","role":"approver","reasonCode":"gate.approved","gate":"qualified"}
```

| Field | Meaning |
|---|---|
| `request` | A truncated SHA-256 of the workspace and the request's public id. Use it to correlate lines; it is not the id and not the email. |
| `stage` | The stage the request is in after the transition (for intake, `intake`). |
| `from` | The stage left, on a stage move only. |
| `role` | The actor's granted role: `owner`, `admin`, `approver`, `viewer`, `public` (intake), or `unknown`. |
| `reasonCode` | The bounded code below. |
| `gate` | The lifecycle gate, on a gate decision. |
| `deliveryState` | The delivery run's state, on a delivery event. |

Reason codes:

| Code | Meaning |
|---|---|
| `intake.received` | A new request was stored (not a replay). |
| `gate.approved` / `gate.refused` | A human recorded a lifecycle gate decision. |
| `stage.advanced` / `stage.closed` | A request moved forward, or was closed from a live stage. |
| `delivery.created` | A delivery run opened at `queued`. |
| `delivery.approved` / `delivery.refused` | A human recorded the run's one approval decision. |
| `delivery.started` / `delivery.reviewed` / `delivery.closed` / `delivery.blocked` | The run moved to that state. |

The line contains no contact field, no free-text note and no token. If the sink
cannot be written, the event falls back to `stderr` and the lifecycle write
still succeeds; check `stderr` before concluding an event is missing.

## 3. Back up the pilot database

The backup is a normal SQLite database, not a custom archive. The documented
command is SQLite's own online backup, which is safe while the control plane is
running:

```bash
sqlite3 "$DIRGHA_DB_PATH" ".backup 'backups/pilot-$(date -u +%Y%m%dT%H%M%SZ).sqlite'"
```

`DIRGHA_DB_PATH` defaults to `data/control-plane.sqlite` in the control-plane
package directory. Store the file on a different disk from the live database.

On a host without the `sqlite3` CLI, the repository entry point uses the same
engine through `VACUUM INTO` and refuses to overwrite an existing file:

```bash
node scripts/pilot-backup.ts \
  --db "$DIRGHA_DB_PATH" \
  --out "backups/pilot-$(date -u +%Y%m%dT%H%M%SZ).sqlite"
```

It prints the schema version, every pilot row count and the audit length. Keep
that output with the backup; the restore compares against it.

Backups hold contact data. Treat them as personal data: restrict access, do not
copy them to a laptop, and delete them under the same retention window as the
records they contain.

## 4. Run the restore drill

A restore replaces the database, so **stop the control plane first**. Then:

```bash
node scripts/pilot-restore.ts \
  --backup backups/pilot-20261205T060000Z.sqlite \
  --db "$DIRGHA_DB_PATH"
```

The script, in order:

1. Refuses a missing, truncated, unreadable or corrupt backup.
2. Refuses a backup missing any pilot table.
3. Refuses a backup whose schema version is older or newer than this build.
4. Refuses to replace a target that is not a complete pilot database.
5. Keeps `<target>.pre-restore-<timestamp>` beside the target.
6. Copies to a temporary file, verifies its row counts and audit length, then
   renames it into place after removing stale `-wal`/`-shm` files.
7. Re-opens the restored file and verifies every count again.

On success it prints `verified: true`, the schema version, the target state
before the restore, and the backup/restored counts. The backup and restored
`rowCounts` and `auditChainLength` must be identical; a mismatch is reported as
a failed restore, never as a warning.

If the restore fails after the rename, the pre-restore copy remains. To roll
back, stop the service and copy it over the target:

```bash
cp "$DIRGHA_DB_PATH.pre-restore-<timestamp>" "$DIRGHA_DB_PATH"
```

Drill quarterly: restore the most recent backup into a scratch path, run
`sqlite3 <restored> "PRAGMA integrity_check"`, then compare the printed counts
with the backup record. A drill that only checks the file exists is not a drill.

Do not restore a backup taken before a schema migration and expect this build
to migrate it. Take a new backup after every deploy that changes the schema.

### Restore refusal codes

| Code | Meaning | Action |
|---|---|---|
| `path_invalid` | Backup and target are the same path, or one is empty. | Use two different paths. |
| `backup_missing` | No file at the path. | Check the path and the backup job. |
| `backup_unreadable` | Not a readable SQLite database, or shorter than a header. | The copy is truncated; use another backup. |
| `backup_corrupt` | `PRAGMA integrity_check` did not return `ok`. | Do not attempt a partial restore; use another backup. |
| `backup_missing_table` | A pilot table is absent. | The file is not a complete control-plane backup. |
| `backup_schema_older` | The backup predates this build's schema. | Deploy the matching build, or take a current backup. |
| `backup_schema_newer` | The backup came from a newer build. | Upgrade the control plane first. |
| `backup_exists` | The backup command would overwrite a file. | Choose a new timestamped name. |
| `target_not_pilot_database` | The target exists but is not a complete pilot database. | Point at the control-plane database, or an empty file. |
| `restore_failed` | The copy or rename failed (permissions, disk, open handle). | Stop the service, free the handle and retry. |
| `restore_verification_failed` | The copied file does not match the backup. | The target was not replaced before verification; restore the pre-restore copy and investigate. |

## 5. Refusals in the pipeline itself

These are routine and mean the record is being protected, not that the service
is broken.

| Refusal | Meaning |
|---|---|
| `gate_not_applicable` | The gate is behind the request's current stage. Approvals are recorded before the move, not after. |
| `gate_already_decided` | One decision per gate. A refusal is final; a second approval cannot overwrite it. |
| `illegal_transition` | The lifecycle only moves one stage forward, or to `closed`. It never skips or goes backward. |
| `proposal_not_open` | A proposal is created at `qualified`; a revision needs the previous version `sent` or `declined`. |
| `proposal_signed` | A signed proposal is final. A new engagement is a new request. |
| `onboarding_not_open` | The checklist opens only after the pilot is `signed`. |
| `delivery_not_open` | A run opens between `qualified` and `review`, not after close. |
| `live_run_exists` | One live delivery run per request. Close the current run before opening another. |
| `delivery_not_startable` | Only a `queued` or `blocked` run can be approved. |
| `delivery_closed` | A closed run is final and accepts no evidence or state change. |
| `document_not_rendered` | The proposal predates document snapshots. Create a new version to render one. |

## 6. Retention

Retention is explicit, never a silent timer.

- `DIRGHA_PILOT_RETENTION_DAYS` is the window after a closed request's last
  stage change. Default `365`; the maximum accepted value is `3650`.
- Only `closed` requests are eligible. An old open request is never deleted,
  however old it is: silence is not consent.
- `GET /api/v1/pilot/retention/preview` is a dry run. It reports the window,
  the exact cutoff and the eligible count, and deletes nothing.
- `POST /api/v1/pilot/retention/purge` requires admin, `confirm: true` and a
  cutoff no newer than the configured window. It deletes at most 500 requests
  per call; repeat until `remaining` is `0`.
- A purge removes the request and, by cascade, its proposals, documents,
  approvals, checklist, delivery runs, evidence and audit trail. Each non-empty
  batch is recorded in `pilot_retention_runs`, which outlives the requests.

Before a purge, export the stage audit for the same range
(`GET /api/v1/pilot/audit/export?from=...&to=...`, admin, NDJSON) and store it
with the backup. Once the batch is purged, the audit for those requests is gone
by design.

## 7. First five minutes of an incident

1. `GET /api/v1/pilot/metrics` — is the pipeline moving, stopped at a gate, or
   refusing intake?
2. `GET /api/v1/pilot/audit/export?from=<today>&to=<today>` — which stage moves
   actually happened, and by which public reference?
3. Read the event sink around the same instant — which role made the last move,
   and with what reason code?
4. If the database is damaged, stop the service, take a fresh backup if it is
   readable, then restore the newest verified backup and compare the printed
   audit length.
5. Record what you did in the incident note: the backup file, the restore
   output, and the metrics snapshot before and after.
