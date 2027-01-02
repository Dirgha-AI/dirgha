# Causal Trace Protocol

The causal trace store records long-horizon multi-agent runs as append-only,
hash-chained JSONL segments with **zero silent truncation**. It replaces
bounded in-memory trace buffers for forensic audit and deterministic
root-cause analysis.

## Event schema

Every event is one JSON line:

| Field | Meaning |
|---|---|
| `traceId` | Run/thread identifier. Segments are keyed per trace. |
| `eventId` | Unique id within the trace (e.g. `step-50`). |
| `parentEventId` | Previous causal event, or `null` at the root. |
| `agentId` | Agent that produced the event. |
| `delegationTokenHash` | Hash of the token the agent held, or `null`. |
| `kind` | `prompt`, `tool_call`, `tool_result`, `memory_write`, `handoff`, `error`. |
| `payloadSha256` | SHA-256 of the payload (computed when `payload` is supplied). |
| `prevMerkleHash` | Previous event's `merkleHash` in this trace, or 64 zeros at genesis. |
| `merkleHash` | SHA-256 of `prevMerkleHash + "\n" + canonicalCore`. |
| `seq` | 1-based contiguous sequence within the trace. |
| optional | `memoryKey`, `toolName`, `toolSchemaSha256`, `promptSha256`, `targetAgentId` for lineage diagnosis. |

`canonicalCore` is the JSON array tagged `"dirgha.causal-trace.v1"` containing
`traceId, eventId, parentEventId, agentId, delegationTokenHash, kind,
payloadSha256, seq` and the optional lineage fields in fixed order.

## Storage and rotation

- Files: `trace-<key>-seg000001.jsonl`, `trace-<key>-seg000002.jsonl`, ...
- Rotation happens before a line would exceed `segmentBytes` (default 1 MiB).
- No event is dropped, sliced or overwritten, regardless of trace length.
- Resident state is O(1) per trace: head hash, count, current segment and size.
- `close()`/`flush()` writes `manifest-<key>.json` (`traceId`, `count`,
  `headMerkleHash`, `segments`) for truncation detection.

## Offline verification

`verifyTraceChain(dir, traceId?)` reads the segments in sequence order and
fails closed (`ok: false`, non-empty `errors`) when any of these holds:

- malformed JSON or invalid event shape,
- `seq` gap or mixed `traceId`,
- `prevMerkleHash` chain break,
- recomputed `merkleHash` mismatch (catches any 1-byte edit),
- manifest count/head drift or a manifest whose segments are missing.

## Deterministic diagnosis

`diagnoseFailure(events, failedEventId)` walks `parentEventId` back to the
lineage root, then scans root-to-failure for the **earliest** divergence:

| Category | Trigger on the lineage |
|---|---|
| `memory_poison` | a `memory_write` rewrites an existing `memoryKey` with a different `payloadSha256` |
| `tool_schema_mismatch` | a `tool_call`/`tool_result` changes `toolSchemaSha256` for a tool from its baseline |
| `prompt_drift` | a `prompt` changes `promptSha256` for an agent from its baseline |
| `delegation_violation` | a `handoff` lacks target/token, or the delegated agent uses a different `delegationTokenHash` |
| `external_error` | an `error` event has no earlier divergence |

The result includes `rootCauseEventId`, `category`, `causalChain` (root cause
through the failed event), `affectedAgents` (all agents descending from the root
cause) and a deterministic `explanation`. It uses no model calls, timers or
randomness.

## Proof

`src/trace/__tests__/causal-trace.test.ts` writes a real 10,000-step trace
across 10 agents into segmented JSONL files and asserts:

- `count === 10000` and `readEvents().length === 10000` (0 dropped entries),
- `verifyTraceChain` passes with `verifiedEvents === 10000`,
- a 1-byte edit to a stored event fails verification (`merkleHash mismatch`),
- the injected step-50 failure is diagnosed to `step-12` with category
  `memory_poison`, chain `step-12 ... step-50` and all 10 affected agents.
