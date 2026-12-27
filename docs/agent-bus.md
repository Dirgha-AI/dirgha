# Inter-session agent bus

<!-- evidence: src/__tests__/agent-a2a.test.ts src/__tests__/agent-mailbox.test.ts src/__tests__/fleet-dag-ask.test.ts -->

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

## Agent Card and task lifecycle (A2A shape)

M19 makes the mailbox describable in Agent2Agent (A2A) terms: an **Agent
Card** for discovery and a **task lifecycle** over the same durable rows.
There is still no server: cards are JSON a peer reads locally, tasks wrap
mailbox messages, and every transition appends a hash-chained receipt.

### Build vs integrate

| Need | Adopted component | License | Why |
|---|---|---|---|
| Card/task vocabulary | the A2A specification's field and state names, as data | spec | Interoperability is the point; no code was copied |
| Official A2A SDKs | **rejected** | Apache-2.0 | They are HTTP/JSON-RPC server frameworks. This milestone forbids a listener and any new dependency, so adopting one would break both rules to serve a transport we do not offer |
| Canonical JSON + signatures | the repo's RFC-8785 JCS and Ed25519 in `src/safety/lokahi-crypto.ts` | Apache-2.0 (ours) | Already shipped; digests and bundle signatures reuse it verbatim |
| Durable tasks/messages | SQLite via `better-sqlite3`, as in M14 | Public domain / MIT | One store, one claim pattern, no new dependency |

No new dependency was added (zod is not in this tree; the validators are
small hand-written shape checks), so there is no new licence obligation.

### Agent Card

```bash
dirgha agent card                       # prints the card JSON for $DIRGHA_SESSION_ID
dirgha agent card --file card.json      # writes it instead
```

The card is validated before it is emitted: a skill that is not a registered
capability, a `true` streaming flag, or a non-local interface refuses the
emit rather than shipping a card that lies. Skills are derived from the
built-in tool registry (`builtInTools`) at emit time — never hand-invented —
and `version` comes from `package.json`. There is no timestamp or hostname
in the card, so the same session + version + registry always produces the
same digest. Generated example, verbatim from `dirgha agent card --session
cli` except that 28 of the 30 skills are omitted here:

```json
{
  "name": "Dirgha Agent cli",
  "description": "Durable local-mailbox Dirgha agent: Agent Card discovery and task lifecycle over files. No HTTP A2A endpoint is served by this build.",
  "version": "2.1.3",
  "capabilities": { "streaming": false, "pushNotifications": false },
  "supportedInterfaces": [
    { "transport": "dirgha-local-mailbox", "url": "local://mailbox/cli" }
  ],
  "preferredTransport": "dirgha-local-mailbox",
  "defaultInputModes": ["text/plain"],
  "defaultOutputModes": ["text/plain"],
  "skills": [
    { "id": "agent_server", "name": "agent_server", "description": "Route specialized tasks to the agent server (port 4100).", "tags": ["built-in-tool"] },
    { "id": "audio_generate", "name": "audio_generate", "description": "Generate speech audio from text using kokoro-js (free, on-device TTS).", "tags": ["built-in-tool"] }
  ],
  "coordinatorSessionId": "cli"
}
```

### Task lifecycle

```bash
dirgha agent task create <session> "review the patch" [--from <s>] [--skill <id>] [--wait <seconds>]
dirgha agent task list [<session>]        # tasks to or from a session (added in dirgha-M20 for the desktop panel)
dirgha agent task working <id>            # submitted | input-required -> working
dirgha agent task input-required <id>     # working -> input-required [--message "<question>"]
dirgha agent task complete <id>           # working | input-required -> completed
dirgha agent task fail <id>               # submitted | working | input-required -> failed
dirgha agent task cancel <id>             # working -> canceled (only from working)
dirgha agent task show <id>               # task + history + linked messages + receipts
```

`task list --json` prints `{session, tasks}` (TaskRecords, expiry already
applied, so an overdue task lists as `failed`); the desktop agent panel
(`docs/desktop-agent-panel.md`) consumes exactly that shape.

Creating a task sends its request body through the mailbox to the target
session (message id `taskmsg-<task-id>`) and records the link. `--wait` on
create sets `expires_at`; when the clock reaches it, the next read or
transition moves the task to `failed` with reason `expired` — the task, its
history, its receipts and its mailbox messages all remain.

```
                 +-----------+        +-------------------+
     create      | submitted |        |     working       |<-------+
   ----------->  +-----------+        +-------------------+        |
                      |  |             |   |   |    |              |
              fail    |  | working     |   |   |    +-- cancel     |
                      v  v             v   |   |       (working   |
                   +----------------+    |   |        only)       |
                   |     failed     |<---+   |                    |
                   +----------------+        |                    |
                                  completed  |     +--------------+----+
                                  (working   +---->| input-required |    |
                                   or                              +------+
                                   input-required)   working resumes here,
                                                     attempt + 1
   expiry (now >= expires_at): any non-terminal state -> failed ("expired")
   completed / failed / canceled: terminal, no outgoing transitions
```

Every other move is refused by name (`AGENT-TASK-ILLEGAL-TRANSITION:
illegal transition submitted -> completed ...`). Each transition appends a
history row and a receipt: a per-task hash chain (`GENESIS` → …) over
RFC-8785 canonical JSON, carrying task id, states, actor and time — never a
message body, which also never reaches the audit sink.

### Export / import bundles

```bash
dirgha agent export-task <id> [--file bundle.json]   # signed JSON bundle
dirgha agent import-task <file>                       # verify, then import (all-or-nothing)
```

A bundle is card + task + history + links + messages + receipts, signed
with Ed25519 over its RFC-8785 canonical form; the signer's public key
travels inside (`signer_public_key_pem`, private key persisted at
`~/.dirgha/agent-keys/task-bundle.private.pem`). Import re-validates the
schema, card skills (against this build's registry), lifecycle legality of
the replayed history, the receipt chain, and the signature — all before
writing one row. A tampered bundle imports nothing
(`AGENT-BUNDLE-TAMPERED`); a structurally wrong one is refused as
`AGENT-BUNDLE-INVALID`. A clean import into a fresh database reproduces the
task, history, messages and receipts, and the receipt chain and signature
verify offline there. Verify the embedded public key out-of-band if you
need to authenticate the signer, not just the bundle's integrity.

### What we are not

- **No HTTP/JSON-RPC A2A endpoint.** Nothing listens on a port; there is no
  wire certification by Linux Foundation A2A or anyone else. The card and
  lifecycle speak A2A's vocabulary over local files.
- **No streaming, no push notifications.** Both capability flags are `false`
  and the validator refuses a card that claims otherwise.
- **No cross-host bus.** Cards and bundles are local files today; a peer on
  another machine receives a bundle file, not a live session.
- **No registry/marketplace submission.** Discovery is: read a card file,
  create a task against its coordinator session.
- The fake peer in `src/__tests__/agent-a2a.test.ts` is a test double. It
  proves the shape another vendor's agent would use; it is not a vendor.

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
| `AGENT-CARD-INVALID` | card/export | 1 | Card failed validation (invented skill, untruthful capability, non-local interface). Nothing emitted. |
| `AGENT-TASK-ILLEGAL-TRANSITION` | task | 1 | The move is not in the lifecycle; both states are named, state unchanged. |
| `AGENT-TASK-NOT-FOUND` | task | 1 | No task with that id. |
| `AGENT-TASK-DUPLICATE` | task create/import | 1 | The task (or a bundled message) already exists; nothing overwritten. |
| `AGENT-TASK-BAD-REQUEST` | task | 1 | Empty body, bad session/skill/actor, bad `--wait`. |
| `AGENT-TASK-UNAVAILABLE` | task/export | 1 | The local store or signing key is unavailable. |
| `AGENT-BUNDLE-INVALID` | import | 1 | Bundle schema, card, task shape, history legality or links are wrong. Nothing written. |
| `AGENT-BUNDLE-TAMPERED` | import | 1 | Receipt chain or bundle signature does not match the contents. Nothing written. |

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
npm run lint
npx vitest run --dir src --config vitest.offline.config.ts \
  src/__tests__/agent-mailbox.test.ts src/__tests__/fleet-dag-ask.test.ts \
  src/__tests__/fleet-dag.test.ts src/__tests__/agent-a2a.test.ts
```

The mailbox suite asserts, among other things, that send/inbox/read open no
`net.Socket`, call no `http(s).request` and call no `fetch`, and that the body
string does not appear anywhere in the audit sink. The M19 suite asserts the
same for card/task commands, that every advertised skill is a registered
built-in tool, that illegal transitions are refused by name, that expiry
fails the task without losing its mail, and that a tampered bundle imports
nothing while a clean one reproduces task + history + receipts offline.
