# Shared projects and multiplayer

A workspace is also the **shared project** surface: every member sees the same
project snapshot, live presence, run comments and steer queue, whether they are
on desktop, web, CLI or mobile. All surfaces use the same control-plane HTTP
API and the existing workspace event stream, so a change made by one client is
visible to the others without a separate sync service.

This slice is clean-room: no third-party code was copied or vendored.

## Data model

The control-plane SQLite schema adds one forward-only migration with four
workspace-scoped tables:

| Table | Purpose |
|---|---|
| `shared_project_comments` | Threaded comments on an Avatar/relay run (`target_kind='run'`) or one step (`target_kind='step'`, `step_id`), with `reply_to`, author, timestamps, `edited_at`, and soft-delete (`deleted_at`, `deleted_by`) |
| `shared_project_steers` | Steer messages addressed to an active run: body, author, `status` (`queued`/`delivered`/`cancelled`), timestamps and who delivered it |
| `shared_project_presence` | One row per `(workspace, user, surface, target_kind, target_id)` with `last_seen_at` and `expires_at` |
| `shared_project_audit` | Append-only audit log of shared-project mutations, enforced by SQLite `BEFORE UPDATE`/`BEFORE DELETE` triggers |

Comments and steers reference `automation_runs` with `ON DELETE CASCADE`; the
audit table has no cascading delete so history is never rewritten. Presence
rows are read with `expires_at > now`, so an expired viewer disappears without
a background sweeper.

## API

All routes are under `/api/v1/workspaces/:wid/shared-project`. Reads require
`viewer`; cookie sessions must send CSRF on every mutation; bearer tokens work
for automation/runner callers. Cross-workspace ids answer `404`; non-members
answer `403`.

| Method | Path | Role | Notes |
|---|---|---|---|
| `GET` | `/` | viewer | Shared project snapshot: project info, caller role, members, active runs (queued/running with automation/Avatar/relay labels), pending approvals, recent comments, active presence, counts |
| `GET` | `/comments?runId=&limit=` | viewer | Comments in chronological order, optionally filtered to one run |
| `POST` | `/comments` | viewer | Body `{ runId, targetKind?: "run"\|"step", stepId?, replyTo?, body }`; author/timestamp come from the session, never the body; returns `201 { comment }` |
| `PATCH` | `/comments/:cid` | author | Edit own live comment body (`edited_at`/`updated_at` set); other members get `403`; deleted comments get `409` |
| `DELETE` | `/comments/:cid` | author or admin+ | Soft-delete; idempotent; returns the tombstone comment (`deleted: true`, `body: "[deleted]"`) |
| `GET` | `/runs/:rid/steer?status=` | viewer | List steer messages for a run, optionally filtered to `queued`/`delivered`/`cancelled` |
| `POST` | `/runs/:rid/steer` | approver+ | Queue `{ body }` against a `queued` or `running` run; terminal runs return `409`; returns `201 { steer }` |
| `POST` | `/steer/:sid/deliver` | approver+ | Mark a queued steer delivered (idempotent; cancelled or terminal-run cases are `409`) |
| `GET` | `/presence?targetKind=&targetId=` | viewer | Active (non-expired) viewers, optionally filtered to the project or one run |
| `POST` | `/presence` | viewer | Heartbeat `{ surface?: "desktop"\|"web"\|"cli"\|"mobile", targetKind?: "project"\|"run", targetId?, ttlSeconds? }`; TTL is 1–600 s, default 30 s; returns `{ presence, joined }` |
| `DELETE` | `/presence` | viewer | Leave: removes the caller's matching presence rows and returns `{ removed }` |
| `GET` | `/audit?limit=` | admin+ | Append-only audit entries, newest first |

### Permission matrix

| Action | viewer | approver (collaborating member) | admin | owner |
|---|---|---|---|---|
| Read snapshot, comments, steers, presence | yes | yes | yes | yes |
| Comment on a run/step | yes | yes | yes | yes |
| Edit own comment | yes | yes | yes | yes |
| Delete own comment | yes | yes | yes | yes |
| Delete another member's comment | no | no | yes | yes |
| Queue or deliver a steer message | no | yes | yes | yes |
| Read the audit log | no | no | yes | yes |

A `viewer` can take part in discussion but cannot steer execution. An
`approver` is the collaborating member role that can steer. Admins and owners
moderate comments and read the audit log.

## Realtime sync

Every mutation writes a durable row to the existing `events` table and then
publishes to the in-process bus behind `GET /api/v1/events?workspaceId=...`
(Server-Sent Events). Event types:

- `comment.created`, `comment.updated`, `comment.deleted`
- `steer.queued`, `steer.delivered`
- `presence.updated` (heartbeats with `online: true`; leaves with `online: false`)
- `run.updated` (automation run queued/claimed/completed state changes)

The SSE route already supports `Last-Event-ID`: the bus keeps a ring buffer of
recent events and replays events after the supplied id, so a client that drops
its connection does not lose the last minute of activity. Events are
workspace-scoped and require at least `viewer`.

Queued steer messages are also appended to the run's durable event journal
(`automation_run_events` kinds `steer_queued` and `steer_delivered`) and are
readable through the existing `GET
/api/v1/workspaces/:wid/automation-runs/:rid/events` route. This is the runner
delivery hook: a runner can poll the steer queue or watch the run journal and
then acknowledge delivery through `POST /steer/:sid/deliver`. Steer messages are
recorded instructions, not an autonomous execution path; no tool is invoked by
queueing one.

## Audit

Every comment create/edit/delete, steer queue/deliver and presence join/leave
appends a row to `shared_project_audit` with the acting user id/email, action,
target kind/id, bounded JSON data and timestamp. Presence heartbeats refresh
the row and publish `presence.updated`, but only the online transition
(`presence.joined`) and leave (`presence.left`) write audit rows so a long
session does not flood the log. The table is append-only at the database layer,
and the audit endpoint is admin/owner-only.

## Honesty and limits

- The snapshot and SSE stream are the cross-surface sync mechanism; there is
  no WebSocket channel or collaborative text editing/CRDT layer.
- Presence expiry is lazy (evaluated on read against the server clock); there
  is no expiry sweep job.
- Step comments accept a bounded free-form `stepId` string; they are not
  cross-validated against an executor-specific step schema.
- Comments are soft-deleted tombstones so threads keep their shape; the body is
  redacted to `[deleted]` in API responses.
- Steer messages are queued and acknowledged only; automatic injection into a
  running executor is a runner-side integration left to the runner consuming
  the journal/queue.

## Verification

```bash
node --test packages/control-plane/test/shared-projects.test.ts
node --test packages/control-plane/test/route-coverage.test.ts \
  packages/control-plane/test/approvals.test.ts \
  packages/control-plane/test/automations.test.ts
npx tsc --noEmit -p packages/control-plane/tsconfig.json
```

The acceptance test boots the real app and uses two real sessions: client A
posts comments/steer/presence and changes run state while client B receives
the SSE frames and reads the same snapshot; it also covers the permission
matrix, threading, edit/delete rules, presence expiry, `Last-Event-ID` replay,
workspace isolation and append-only audit entries.
