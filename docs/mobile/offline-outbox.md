# Mobile Offline Outbox & Queue (M5)

<!-- evidence: mobile/src/__tests__/outbox-queue.test.ts -->

A durable, dependency-free outbox for requests created while the phone is
offline (prompts, approval decisions, any HTTP intent). It survives app
restarts through an injectable storage adapter, replays in order when the
network returns, and never applies the same intent twice.

## Modules (`mobile/src/outbox/`)

| File | Responsibility |
| --- | --- |
| `types.ts` | `OutboxItem`, states, enqueue/send/response shapes. |
| `hash.ts` | Canonical JSON, FNV-1a 64 request fingerprint, idempotency key generation. |
| `storage.ts` | `OutboxStorage` contract, `MemoryOutboxStorage`, IndexedDB adapter (no `idb`/Dexie dependency). |
| `connectivity.ts` | `Connectivity` contract, browser `online`/`offline`/`visibilitychange` source, manual source for tests. |
| `transport.ts` | `OutboxTransport` contract and fetch-backed sender (`Idempotency-Key`, `X-Request-Hash`, `X-Outbox-Attempt`, Retry-After parsing). |
| `retry.ts` | HTTP status classification and capped exponential backoff. |
| `conflict.ts` | 409 view model (local vs server, versions, actions) and accessible DOM card. |
| `outbox.ts` | `Outbox` queue: enqueue, FIFO replay, dedupe, TTL, backoff, conflict and failure handling. |

## Item lifecycle

`queued → sending → acked`, or from `sending`: back to `queued` (retry with
backoff), `conflict` (409), `failed` (permanent 4xx or exhausted retry
budget). `acked` entries are kept as a duplicate ledger for a retention
window and then pruned; expired items are deleted, never sent.

Each item stores `idempotencyKey`, `requestHash`, `seq` (FIFO order),
`createdAt`, `expiresAt`, `attempts`, `nextAttemptAt`, `lastStatus`,
`lastError` and, for conflicts, the server response.

## Semantics

- **Enqueue while offline.** Enqueue only persists. Nothing is sent until
  `drain()` runs, or `start()` is active and connectivity returns.
- **Replay in order.** Pending items are drained by `seq`. A transient
  failure stops the pass so later intents cannot overtake the head item;
  conflicts and permanent failures are parked and the pass continues.
- **Duplicate suppression.** Reusing an idempotency key always returns the
  existing item and never sends it twice. Identical content (same request
  hash) is suppressed while a copy is still pending, failed or conflicting;
  once the first copy is acknowledged or discarded, the same content is a
  new intent. The server is expected to dedupe on `Idempotency-Key` as the
  final guard, including after a crash mid-send (the `sending` state is
  persisted before the transport call).
- **TTL.** `expiresAt = createdAt + ttlMs` (per-kind defaults: approvals
  1 h, everything else 24 h; pass the server TTL when known). Expired items
  are dropped on the next drain/prune, including approvals that expired
  while the phone was in airplane mode.
- **Backoff.** `base × 2^(attempts−1)`, capped (`1 s` base, `60 s` cap by
  default), optionally jittered. A server `Retry-After` hint is honoured
  within the cap. The attempt count resets only when the item is replayed
  after success or resolved manually.
- **409 conflict.** The item is parked with the server body. The UI shows
  the local summary next to the server summary and their versions, with
  three actions: *keep* (adopt the server version, re-hash, requeue),
  *retry* (same payload, fresh key) and *discard*. Nothing is applied
  silently.
- **Permanent failures.** 4xx other than 408/409/425/429 move the item to
  `failed` with `lastError`/`lastStatus`; it stays listed for the UI and can
  be retried or discarded manually. 5xx, 408, 425, 429 and network errors
  are retried until the TTL or the attempt budget ends.

## Storage and connectivity

`Outbox` accepts any `OutboxStorage`. Without one it uses IndexedDB when the
platform exposes it and falls back to memory. Tests inject
`MemoryOutboxStorage` (and an IndexedDB contract fake). Connectivity is
injected the same way; the browser source listens to `online`/`offline` and
`visibilitychange` (a backgrounded mobile WebView can miss `online`).

No runtime dependency was added: the IndexedDB adapter is written against
the platform API, and the hash is a local FNV-1a implementation.

## Tests

```bash
# from the repository root, with the root dev dependencies installed
npx vitest run --config mobile/vitest.config.ts
npx tsc -p mobile/tsconfig.json --noEmit
```

Covered: offline replay and FIFO order, crash recovery from `sending`,
duplicate suppression (key, content, stored duplicates), TTL expiry and
pruning, exponential backoff and Retry-After, permanent failures and the
attempt budget, manual retry/discard, 409 view model and card rendering
(including text-only payloads), transport headers/body/Retry-After parsing,
and an airplane-mode end-to-end simulation with a mid-replay drop.

## Limits

- The IndexedDB adapter is verified against an in-memory contract fake, not
  a real browser engine; an instrumented Android airplane-mode run remains
  the device gate.
- Conflict resolution is UI logic plus the queue transition; the hosted PWA
  is responsible for mounting the card and calling `resolveConflict`.
- Queued approvals are intent, not execution: the server must still
  re-check policy and the approval hash when the replay arrives.
