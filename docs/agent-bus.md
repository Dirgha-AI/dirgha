# Inter-session agent bus

`dirgha agent` lets two running sessions leave each other a durable message.
It is one SQLite table in the store every session already uses, and a
three-verb CLI over it. There is no daemon, no listening port and no cloud
relay: a message survives the recipient being dead because it is a row on
disk, and the reader claims it exactly once.

```bash
# session A
dirgha agent send ses_01H... "the migration touches the auth tables; hold your patch"

# session B, now or hours later
dirgha agent inbox --wait 30        # blocks up to 30s, returns one message
dirgha agent inbox                  # lists undelivered ids (no body)
dirgha agent read <id>              # prints the body, marks it read
```

`$DIRGHA_SESSION_ID` supplies the local session for all three verbs, so a
session can run `dirgha agent inbox --wait 30` without repeating its own id.

## Build vs integrate

The durable half is **not** ours to write:

| Need | Adopted component | License | Why |
|---|---|---|---|
| Durable row, atomic claim, WAL | **SQLite** via the existing `better-sqlite3` (pinned `12.9.0`) and the existing `~/.dirgha/dirgha.db` | Public domain / MIT | Already shipped, already the session store, no new dependency |
| One-consumer delivery | SQLite's guarded `UPDATE … WHERE delivered_at IS NULL` | — | The same claim the control plane uses for device tasks and the host session uses for actions |
| CLI parsing, JSON, exit codes | the repo's `parseFlags` and `Subcommand` table | — | Adding a parser would be a second convention |

Rejected: a broker (Redis/RabbitMQ — needs a daemon and a port), an A2A HTTP
surface (forbidden by this milestone, and a socket), and a message-queue npm
package (a commodity re-implementation of one guarded `UPDATE`). The only
built part is the policy: at-most-once, refusal over eviction, and a body that
never reaches a log.

## Wire shape

One table, `agent_mail`:

| Column | Type | Meaning |
|---|---|---|
| `id` | TEXT PRIMARY KEY | Idempotency key. Supplied by the caller or generated. A second insert of the same id is refused. |
| `from_session` | TEXT | Sender session id (`[A-Za-z0-9._-]`, 1-128 chars). |
| `to_session` | TEXT | Recipient session id. |
| `body` | TEXT | UTF-8 message, at most 64 KiB. Never logged. |
| `created_at` | INTEGER | Epoch milliseconds. |
| `delivered_at` | INTEGER NULL | Set once, by the winning claim. `NULL` means undelivered. |
| `read_at` | INTEGER NULL | Set once, by the recipient's `read`. |
| `attempt` | INTEGER | Delivery claims; a second claim cannot happen, so it is 0 or 1. |

`read --json` prints the row as camelCase JSON:

```json
{
  "id": "msg-01H...",
  "fromSession": "ses_a",
  "toSession": "ses_b",
  "body": "...",
  "createdAt": 1796461200000,
  "deliveredAt": 1796461260000,
  "readAt": 1796461261000,
  "attempt": 1
}
```

### CLI

```
dirgha agent send <session> "<message>" [--from <session>] [--id <id>] [--json]
dirgha agent inbox [<session>] [--wait <seconds>] [--all] [--json]
dirgha agent read <id> [--session <session>] [--json]
```

Exit codes:

| Code | Meaning |
|---|---|
| 0 | Delivered, listed, read or waited successfully |
| 1 | Usage error, a refused send, or a storage failure |
| 2 | `--wait` reached its deadline with nothing delivered |

`inbox` without `--wait` lists metadata only (id, from, to, timestamp,
attempt); it does not consume. `inbox --wait` claims and prints one body.
`read` prints the body and is idempotent: a second read returns the same row
and does not re-deliver it.

## DAG `ask` steps

`dirgha fleet dag` is a sequential chain. An `ask` step pauses the chain, sends
a question through the same mailbox, waits bounded for one reply addressed to
the DAG's own session, and makes that reply the next step's context:

```bash
dirgha fleet dag \
  "step: draft the migration" \
  'ask:reviewer:"does this migration lock the approvals table?"' \
  "step: fold the reviewer's answer into the patch"
```

The DAG prints its session id (`DAG session: <id>`) so the peer can reply with
`dirgha agent send <id> "<answer>"`. `--ask-timeout <seconds>` sets the bound
(default 120). A timeout returns `DAG-ASK-TIMEOUT` with `success: false` and
stops the chain; the question is **not** withdrawn, so a late reply is still
readable rather than lost.

One `ask` consumes the next message addressed to the DAG session. A DAG that
also receives unrelated mail should run with a dedicated `--session` id.

## Failure modes

| Code | Where | Exit | Behaviour |
|---|---|---|---|
| `MAILBOX-DUPLICATE` | send | 1 | The id already exists. Nothing is overwritten or duplicated. |
| `MAILBOX-FULL` | send | 1 | The recipient has 512 undelivered messages. New mail is refused; queued mail is never evicted. |
| `MAILBOX-BAD-REQUEST` | send/read | 1 | Empty body, bad session id or a too-short id. |
| `MAILBOX-BODY-TOO-LARGE` | send | 1 | Body exceeds 64 KiB. |
| `MAILBOX-NOT-FOUND` | read | 1 | No row with that id. |
| `MAILBOX-NOT-YOURS` | read | 1 | The reader is not `to_session`; the body is not returned. |
| `MAILBOX-UNAVAILABLE` | all | 1 | The local store cannot be opened (e.g. `better-sqlite3` not installed). |
| `MAILBOX-TIMEOUT` | inbox `--wait` | 2 | Deadline expired; nothing was delivered. |
| `DAG-ASK-TIMEOUT` | dag | 1 | No reply within `--ask-timeout`; the chain stops with a named failure. |
| `DAG-ASK-NO-MAILBOX` | dag | 1 | An ask step ran without a mailbox. |
| `DAG-ASK-INVALID` | dag | 1 | Missing session or empty question. |
| `DAG-ASK-SEND-REFUSED` | dag | 1 | The mailbox refused the question (duplicate/full/limits). |
| `DAG-ASK-WAIT-FAILED` | dag | 1 | The wait itself failed (store error). |

## Delivery rules

- **At most once.** A claim runs in an `IMMEDIATE` transaction: select the
  oldest undelivered row, then `UPDATE … WHERE id = ? AND delivered_at IS NULL`.
  Zero changed rows means another reader won, and this caller gets nothing.
- **A dead recipient loses nothing.** The row outlives the process. The first
  `inbox --wait` or `read` after the session resumes delivers it once.
- **Refuse, do not evict.** The backlog cap and body cap reject a write; no
  queued row is dropped to make space.
- **Two processes, one file.** WAL mode is already on for
  `~/.dirgha/dirgha.db`; writers serialise on SQLite's own lock.

### Mirroring `fleet/host-session.ts`

The host session proves four rules; three carry over unchanged and one is
deliberately inverted:

- *Single-use claim* → the guarded `UPDATE` above.
- *Refuse rather than evict* → `MAILBOX-FULL` on a full backlog.
- *Bounded retry* → `--wait` polls a bounded number of times inside a deadline;
  it never retries forever.
- *At-most-once* → a claimed message is never re-sent. The host session
  cancels an in-flight action when the channel dies instead of replaying it;
  the mailbox likewise never re-delivers a row whose `delivered_at` is set. A
  recipient that dies after claiming loses that message rather than risking a
  double execution. That is the same trade the host session makes, and it is
  why `attempt` stays 0 or 1.

## Security and privacy

- The message **body is never written to the audit log**. Log lines carry only
  `kind`, `id`, `from`, `to`, byte count, attempt and failure code
  (`~/.dirgha/audit/events.jsonl`). The body is printed only by `read` /
  `inbox --wait`, to the caller's stdout.
- Only the addressed session can read a body (`MAILBOX-NOT-YOURS` otherwise).
- Bodies are capped at 64 KiB and a recipient's backlog at 512 rows, so a
  misbehaving sender cannot fill the disk.
- Session ids are a filename-safe, colon-free token; `ask` uses `:` as its
  separator, so a session id can never be confused with a question.

## Explicit non-goals

No cloud relay, no A2A HTTP surface, no new daemon, no new port, no UI queue,
no push notification. A session that wants push polls its own inbox; the
durable row is the contract. Adding a transport later (an SSE event on the
existing gateway, a remote relay) must keep this table and these codes.

## Verification

```bash
npm run typecheck
npx vitest run --dir src --config vitest.offline.config.ts \
  src/__tests__/agent-mailbox.test.ts src/__tests__/fleet-dag-ask.test.ts src/__tests__/fleet-dag.test.ts
```

The mailbox suite asserts, among other things, that send/inbox/read open no
`net.Socket`, call no `http(s).request` and call no `fetch`, and that the body
string does not appear anywhere in the audit sink.
