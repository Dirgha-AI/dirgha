# Dirgha Guard — canonical policy surface

Dirgha Guard (Lokahi) is the one policy-engine surface every Dirgha module
calls. It evaluates the canonical deny-wins permission rule model, returns a
deterministic decision with a hashed explain trace, and records decisions in
a versioned, append-only, hash-chained decision log that is forwarded to the
existing permission-decision audit writer. Logged decisions can carry a
canonical `dirgha.receipt/v1` receipt, and the log head can be signed with
Ed25519 so a truncated prefix is detectable.

Implementation: `src/safety/guard/` (types, masking, explain, engine,
decision-log, decision-receipt, adapters). CLI:
`dirgha guard <check|explain|verify-log>`.

## 1. Canonical decision model

```ts
import { createGuard } from "./safety/guard/index.js";

const guard = createGuard({ cwd: process.cwd() });
const decision = guard.check({
  tool: "shell",
  action: "exec",
  target: "rm -rf build",
  inputs: { command: "rm -rf build" },
});
```

### Call shape (`GuardCall`)

| Field | Meaning |
| --- | --- |
| `id?` | Optional call id; copied to the log record's `callId`. Excluded from the trace inputs so equivalent calls hash identically. |
| `tool` | Tool or action name (non-empty string). |
| `action` | One of `read`, `write`, `edit`, `delete`, `exec`, `network`, `spend`, `question` (`ask_user`), `doom_loop` (a repeated identical action, ask by default). Unknown values fail closed. |
| `target` | Security-relevant target: canonical path, command, URL/domain, spend target or tool target (non-empty string). |
| `inputs?` | Original tool arguments. Masked before entering a trace or log. |
| `actor?` | Optional principal. Masked in traces and logs. |
| `metadata?` | Optional call metadata (`critical`, `jurisdiction`, `estimatedSpendUsd`). Masked in traces and logs. |

### Decision shape (`GuardDecision`)

```json
{
  "schemaVersion": "dirgha.guard.decision.v1",
  "effect": "ask",
  "allowed": true,
  "requiresApproval": true,
  "ruleIds": ["exec-danger-force", "exec-default"],
  "reason": "exec-danger-force, exec-default: potentially destructive command requires explicit approval",
  "policyVersion": "permission-rules.v1+<16-hex-digest>",
  "trace": { "schemaVersion": "dirgha.guard.explain.v1", "...": "..." }
}
```

- `effect` is `allow | ask | deny`; `allowed` is `effect !== "deny"`;
  `requiresApproval` is `effect === "ask"`.
- Precedence is deny-wins and order-independent: any matching `deny` wins,
  else any matching `ask`, else any matching `allow`, else default-deny.
  Rule order only chooses which matching rule's reason is displayed.
- `policyVersion` is a snapshot token: a SHA-256 digest of the canonical rule
  set (id, action, resource, effect, reason, source, tools, priority,
  conditions, fail-closed flag). Override with `policyVersion` for golden
  vectors.
- Malformed calls, invalid rule files, evaluation errors and audit/log
  failures fail closed.

### Frozen rule ids

Built-in rule ids (see `BUILTIN_PERMISSION_RULES` in
`src/safety/permission-rules.ts`):

- `audit-credential-protected`
- `secret-isolation`
- `exec-outside-workspace`, `exec-outside-workspace-write`
- `exec-exfil`, `exec-shutdown`, `exec-git-reset-hard`
- `exec-absolute-outside-workspace`
- `read-inside-cwd`, `read-outside-cwd`, `read-absolute-outside-workspace`
- `write-inside-cwd`, `write-outside-cwd`
- `edit-inside-cwd`, `edit-outside-cwd`
- `delete`
- `exec-danger-force`, `exec-default`
- `network-default`
- `question-default` (allow), `doom-loop-default` (ask)

Synthetic fail-closed ids emitted by Guard:

| Rule id | When |
| --- | --- |
| `invalid_permission_rule` | Rule file/rule validation failed; the rule set is fail-closed. |
| `guard.default_deny` | No rule matched (default-deny). |
| `guard.invalid_call` | `GuardCall` is missing tool/action/target or has an unknown action. |
| `guard.unknown_tool` | The call's tool is not in the Guard tool allowlist (default or caller-supplied `allowedTools`). |
| `guard.evaluation_error` | The engine threw while evaluating. |
| `guard.audit_unavailable` | Decision-log or decision-audit write failed for an allow/ask decision. |
| `runtime_permission_allow` | Runtime permission engine allowed a call that carried no rule ids of its own. |
| `runtime_permission_ask` | Runtime permission engine requires approval and carried no rule ids of its own. |
| `runtime_permission_deny` | Runtime permission engine denied a call that carried no rule ids of its own. |

`GUARD_FROZEN_RULE_IDS` pins this list; changing an id is a schema change.

## 2. Explain contract

`guard.check(call, { explain: "notes" | "fails" | "full" })` (default
`fails`), or `guard.explain(call, level)`.

| Level | Steps included | Step detail |
| --- | --- | --- |
| `notes` | Every evaluated rule (matched + unmatched) plus synthetic steps | Compact: `ruleId`, `action`, `effect`, `matched`, `source` |
| `fails` | Matched deny/ask steps and synthetic fail-closed steps | Compact |
| `full` | Every evaluated rule plus synthetic steps | Adds `index`, `resource`, `reason`, masked `inputs` and `observed` call values |

Trace schema (`dirgha.guard.explain.v1`):

| Field | Meaning |
| --- | --- |
| `schemaVersion` | `dirgha.guard.explain.v1` |
| `level` | Requested explain level |
| `decisiveRuleId` | Deterministic decisive rule id (priority, source rank, rule index, rule id) |
| `ruleIds` | Sorted winning rule ids (same set as `decision.ruleIds`) |
| `inputs` | Masked, key-sorted canonical call inputs: `tool`, `action`, `target`, optional `actor`, `input`, `metadata` |
| `inputsDigest` | `sha256(JCS(inputs))` |
| `masking` | `{ applied: boolean, redactions: number }` — counts only, never raw values |
| `steps` | Ordered steps filtered by level |
| `traceHash` | `sha256(JCS(trace without traceHash and traceId))` |
| `traceId` | `"sha256:" + sha256(JCS(trace with traceHash))` |

Determinism: no timestamps, no random ids, RFC 8785 canonical JSON (JCS),
sorted rule ids and inputs. Recomputing `inputsDigest`, `traceHash` and
`traceId` with `verifyGuardTrace(trace)` must match byte-for-byte; tampering
returns `inputs_digest_mismatch`, `trace_hash_mismatch` or
`trace_id_mismatch`.

Masking labels: `[MASKED]` (credential-shaped keys / assignments / bearer),
`[SECRET]` (credential token shapes), `[EMAIL]`, `[PHONE]`, `[CARD]`
(Luhn-valid 13–19 digits), `[AADHAAR]`, `[PAN]`, `[OTP]`. Masking is
recursive, cycle-safe (`[CIRCULAR]`), non-mutating, depth/item capped and
idempotent.

## 3. Decision-log schema

Schema `dirgha.guard.decision-log.v1`, one JSON object per line, append-only.

| Field | Meaning |
| --- | --- |
| `schema` | `dirgha.guard.decision-log.v1` |
| `v` | `1` |
| `seq` | Consecutive 0-based line number |
| `prevHash` | Previous record's `hash`, or `GENESIS` for `seq: 0` |
| `hash` | `sha256(JCS(record without hash))` |
| `ts` | ISO-8601 timestamp (injectable clock) |
| `decisionId` | Decision identifier (injectable for replay/golden tests) |
| `policyVersion` | Snapshot token from the decision |
| `module` | Calling module/adapter name |
| `tool`, `action`, `resource` | Masked call fields |
| `effect` | `allow | ask | deny` |
| `ruleIds` | Sorted winning rule ids |
| `reason` | Masked decision reason |
| `inputs` | Masked canonical trace inputs |
| `traceId`, `traceHash` | Link to the explain trace |
| `masking` | `{ applied, redactions }` — counts only |
| `receipt?` | Canonical `dirgha.receipt/v1` receipt for this decision |
| `sessionId?`, `callId?`, `actor?` | Optional context (actor masked) |

Behaviour (`createGuardDecisionLog`):

- Default file: `DIRGHA_GUARD_LOG` or
  `~/.dirgha/audit/guard-decisions.jsonl`.
- Product entry points construct their log with
  `createDefaultGuardDecisionLog()` (`src/safety/guard/default-log.ts`). It
  uses the default file above and signs every record when a local Dirgha ID key
  exists (`DIRGHA_IDENTITY_DIR` or `~/.dirgha/identity/private-keys.json`,
  preferring the trust store's current key and otherwise the newest key). No
  key means unsigned records (no `guard.decision` receipt); malformed identity
  state throws `invalid private-keys.json schema` and an invalid existing log
  throws `guard_decision_log_invalid` instead of silently downgrading.
- Opening an existing file validates the whole chain first; a malformed or
  tampered log throws `guard_decision_log_invalid` instead of being extended.
  A valid log resumes at `last.seq + 1` and `prevHash = last.hash`.
- `append()` calls are serialized in call order. One log instance (including a
  custom `writer` log) runs its appends one at a time; file-backed logs also
  serialize per resolved path within the process and then take a cross-process
  sidecar lock (`<resolved log path>.lock`, created atomically with
  `O_CREAT | O_EXCL`) around the read/verify + chain + write critical section,
  re-reading/verifying the file under that lock. Separate instances and
  separate OS processes on the same resolved path therefore chain from the
  latest record instead of forking or losing records. The lock file records
  the owner PID, acquisition timestamp and a random token. Acquisition retries
  with bounded backoff (10 ms doubling to 100 ms) for up to 10 s
  (`GUARD_LOG_LOCK_TIMEOUT_MS`) and fails closed with
  `GuardDecisionLogLockError` (`guard_decision_log_lock_timeout`) rather than
  writing unlocked. A lock whose owner PID is no longer alive is stale
  immediately; any lock older than 30 s (`GUARD_LOG_LOCK_STALE_MS`) is stale
  too (covering crashed owners and PID reuse). Stale recovery atomically moves
  the lock out of the acquisition path and only deletes it when its bytes
  still match the stale snapshot; release only removes a lock whose token
  matches the one this append acquired, and runs on both success and failure.
  The per-path queue is cleaned up when its last append settles (no `close()`
  is required). A failing append does not advance in-memory state, write a
  partial record, or poison later appends. Limits: the lock assumes local
  filesystem `O_EXCL`/`rename` semantics and a shared wall clock, so NFS or
  clock-skewed hosts are not coordinated; a live process holding a lock longer
  than the 30 s stale threshold can have it reclaimed (PID reuse is handled
  only by that age threshold); and paths are canonicalized with `path.resolve`,
  not `realpath`, so symlink aliases to the same file use different locks.
- Each append also writes one `permission_decision` entry through the existing
  decision-audit writer (`src/safety/decision-audit.ts`), carrying a `guard`
  link (`schema`, `seq`, `hash`, `prevHash`, `traceId`, `traceHash`,
  `masking`) so `dirgha audit` sees Guard decisions.
- Adapters fail closed: if the log or audit write fails, allow/ask decisions
  downgrade to deny with `guard.audit_unavailable`; deny decisions stay deny.
- `verifyDecisionLogFile` / `verifyDecisionLogText` /
  `verifyDecisionLogRecords` check schema, version, contiguous `seq`,
  `prevHash` linkage, `hash` recomputation, and optional `expectedHead` /
  `expectedCount`.

### Decision receipts

`createGuardDecisionLog({ receipts: { signer: { keyId, privateKey } } })`
emits a canonical receipt for every record (allow, ask and deny). Receipts are
on by default once a signer is configured; `receipts.enabled: false` opts out,
and `enabled: true` without a signer throws `guard_receipts_requires_signer`.
`issuedAt`/`nonce` overrides exist for replay and golden tests.

The receipt payload is deterministic (`buildGuardDecisionReceiptPayload`):
`source_schema` (`dirgha.guard.decision-log.v1`), `module`, `verdict`,
`requires_approval`, sorted `rule_ids`, `decisive_rule_id`, `policy_version`,
`action_digest` (`sha256:` over JCS of masked tool/action/target + inputs
digest), `inputs_digest`, `trace_hash` and `trace_id`. No timestamp or random
id is inside the hashed body — `issued_at` and `nonce` are envelope fields, so
the same decision always yields the same `payload_sha256`.

Verify offline with `verifyGuardDecisionReceipt(receipt, { keyResolver,
decision, module })`; supplying `decision` binds the payload to that verdict
and rule set (`expected_mismatch` otherwise). The receipt `kind` is
`guard.decision`. When a `keyResolver`, pinned `publicKey` or
`signatureVerifier` is supplied, `verifyDecisionLogRecords/Text/File` also
verifies every embedded receipt and binds it to its record's verdict, rule
ids, trace and module (`receipt_binding_mismatch` on replay).

### Signed head pin

A hash chain alone cannot detect tail truncation: any prefix verifies. The
head pin commits to both the record count and the head hash:

```json
{
  "schema": "dirgha.guard.decision-log.head.v1",
  "v": 1,
  "count": 3,
  "head": "<64-hex record hash or GENESIS>",
  "key_id": "guard-test-2026",
  "algorithm": "Ed25519",
  "issued_at": "2026-12-19T01:00:00Z",
  "signature": "<base64 Ed25519 over JCS(head without signature)>"
}
```

`createGuardDecisionLogHead(records, privateKey, { keyId, issuedAt })` signs
one; `log.headPin()` does the same with the log's configured signer.
`verifyGuardDecisionLogHead(pin, { keyResolver })` checks shape and signature
through the same trust-store path as receipts.

Two CLI subcommands own the pin file, and both fail closed:

```bash
# Verify the chain first, sign a pin, write it atomically (0600).
dirgha guard pin-head ~/.dirgha/audit/guard-decisions.jsonl \
  --out=guard-decision-log.head.json

# Verify a pin offline (PASS/FAIL); --log also binds it to count + head.
dirgha guard verify-head guard-decision-log.head.json \
  --log=~/.dirgha/audit/guard-decisions.jsonl \
  --trust-store=trust-store.json

# The same pin file also verifies through the shared receipts verifier:
dirgha receipt verify --in guard-decision-log.head.json \
  --trust-store trust-store.json
```

`pin-head` exits 0 when written, 1 when no local Dirgha ID key exists or the
chain is invalid (nothing is written), 2 when the log is missing. It never
pins a broken chain and never prints key material. `verify-head` exits 0 on
PASS, 1 on FAIL (tampered pin, wrong signature, untrusted key, truncated or
rewritten log), 2 on unreadable input. Pass the pin as `head` to
`verifyDecisionLogRecords/Text/File` (or to `log.verify()` / the log
constructor's `pin` option): its `count` and `head` become the pinned
expectations, so a truncated log fails `head_mismatch`. Explicit
`expectedHead`/`expectedCount` that disagree with the pin fail
`head_pin_conflict`.

### Head anchor registry (local rollback evidence)

A pin kept next to the log can be rolled back together with it. The anchor
registry is an append-only JSONL file that keeps the previous `{ count, head }`
states, each entry signed by the local key and chained to the previous entry
digest:

```json
{
  "schema": "dirgha.guard.decision-log.head-anchor.v1",
  "v": 1,
  "seq": 0,
  "pin_digest": "<64-hex SHA-256 of JCS(head pin, signature included)>",
  "count": 3,
  "head": "<64-hex record hash or GENESIS>",
  "prev": "GENESIS",
  "key_id": "guard-test-2026",
  "algorithm": "Ed25519",
  "issued_at": "2026-12-22T00:00:00Z",
  "signature": "<base64 Ed25519 over JCS(entry without signature and digest)>",
  "digest": "<64-hex SHA-256 of JCS(entry without digest)>"
}
```

The registry lives at `DIRGHA_GUARD_ANCHOR`, else
`~/.dirgha/guard/head-anchors.jsonl`; entries are appended atomically (0600,
same-directory temp + rename). The default is a single-writer file: atomic
rename prevents a torn file, not a lost concurrent update.

`appendGuardHeadAnchor({ logPath, pin, signer })` first verifies the log chain,
binds the pin to the log, and verifies every existing entry. It then applies:

| Existing latest | Incoming pin | Result |
|---|---|---|
| none | any valid pin | append `seq 0`, `prev: "GENESIS"` |
| count `n`, head `h` | count `n`, head `h` | idempotent no-op (`appended: false`) |
| count `n`, head `h` | count `< n` | `guard_head_anchor_rollback`, nothing written |
| count `n`, head `h` | count `n`, different head | `guard_head_anchor_conflict`, nothing written |
| count `n`, head `h` | count `> n` | append only if the log still contains `h` at index `n-1` |

`verifyGuardHeadAnchor({ logPath, pinPath, anchorPath })` verifies the pin
signature and its binding to the log, the whole anchor chain (shape,
signatures, digest links, `seq` continuity, strictly increasing counts), and
that the log is at or beyond the latest anchor. A log and pin restored
together fail `anchor_rollback_log_shorter` or `anchor_history_conflict`
because the anchor is newer. A malformed, reordered or mid-chain-truncated
entry fails closed (`guard_head_anchor_malformed`, `prev_digest_mismatch_*`,
`signature_*`).

Three CLI forms own the registry:

```bash
# Pin and anchor in one step.
dirgha guard pin-head ~/.dirgha/audit/guard-decisions.jsonl   --out=guard-decision-log.head.json --anchor

# Sign a fresh pin and append it.
dirgha guard anchor-head ~/.dirgha/audit/guard-decisions.jsonl   --out=guard-decision-log.head.json

# Verify pin + chain + log-extends-anchor.
dirgha guard verify-anchor ~/.dirgha/audit/guard-decisions.jsonl   guard-decision-log.head.json --trust-store=trust-store.json
```

`pin-head --anchor` / `anchor-head` exit 0 when written or unchanged, 1 when
no local key exists or the chain/rollback check fails (nothing is written),
2 for a missing log. `verify-anchor` exits 0 on PASS, 1 on FAIL (tampered pin
or anchor, untrusted key, rollback/fork), 2 for unreadable input (missing log,
pin or registry). Both support `--json`.

Honest limits: the anchor is local. It detects rollback of the log and its pin
while the registry survives, but an attacker who also deletes or tail-truncates
the registry is undetectable without an external timestamp or transparency
log. Deleting whole trailing entries is the registry's own tail-truncation
problem; removing or reordering an entry in the middle breaks the digest
chain. A valid signature proves integrity and authorship of the head, not that
the decisions were wise.

## 4. Adapter guide

Every module uses the same contract (`GuardAdapter<TCall>`):

```ts
interface GuardAdapter<TCall> {
  readonly module: string;
  toGuardCall(call: TCall): GuardCall;
  check(call: TCall, opts?): GuardDecision;
  enforce(call: TCall, opts?): Promise<{
    decision: GuardDecision;
    logged: boolean;
    logRecord?: GuardDecisionLogRecord;
    auditError?: string;
  }>;
}
```

Use `createGuardAdapter({ module, guard, log?, translate })` for a module's
own call shape, or the in-repo concrete adapters:

| Module | Adapter | Call shape → Guard mapping | Status |
| --- | --- | --- | --- |
| Dirgha CLI / runner | `createToolCallGuardAdapter({ guard, log, cwd })` | `ToolCall` → `extractToolIntent` → `GuardCall` (`shell` → `exec`, read/write tools → path actions, `browser`/`gpu_compute` → `network`, `git` → `exec`, Savvy tools handled too) | Concrete, in-repo, tested |
| Savvy gate | `createSavvyGuardAdapter({ guard, log, cwd })` | MCP `{name, arguments}` for `savvy_*` tools → `ToolCall` → `extractToolIntent` (`savvy_observe/decide/plan/stop` read; `savvy_act/replay` exec) | Concrete, in-repo, tested |
| MCP tool calls | `createMcpGuardAdapter({ guard, log, cwd })` | MCP `{name, arguments}` → `ToolCall` → `extractToolIntent` | Concrete, in-repo, tested |
| Pay spend boundary (Abundance) | `createSpendAdapter({ guard, approvals, rail, signer, receipts? })` in `src/pay`; `requestPayApproval(intent, { approvals, policy?, quorum?, now? })` in `src/pay/approval-request.ts` | `SpendIntent` → `GuardCall` (`tool: "pay"`, `action: "spend"`, `target`: counterparty, `inputs`: amount/currency/wallet/reason) → Guard → approved `spend` approval → deterministic `pay.spend.*` receipts → injected `PayRailClient` | Concrete, in-repo, tested; approval request creation is wired in-repo (`requestPayApproval` builds the exact record the adapter verifies, with amount-based risk/step-up and optional m-of-n quorum pass-through). Live settlement stays in the external Abundance module (`PayRailClient` is injected, fake for tests) |
| Mail send boundary (Machine Mail) | `createMailAdapter({ guard, approvals, client, signer, receipts? })` in `src/mail`; `requestMailApproval(intent, { approvals, policy?, quorum?, now? })` in `src/mail/approval-request.ts` | `MailIntent` → `GuardCall` (`tool: "mail_send"`, `action: "network"`, `target`: recipient, `inputs`: subject/body digest/attachment digests/purpose) → Guard → approved `mail_send` approval → deterministic `mail.send.*` receipts → injected `MailClient` | Concrete, in-repo, tested; approval request creation is wired in-repo (`requestMailApproval` binds the exact recipient and message digest the adapter verifies, with optional step-up and quorum pass-through). Live delivery stays in the external Machine Mail module (`MailClient` is injected, fake for tests). No dedicated mail Guard action exists, so a send uses the existing `network` action |
| Machine Mail CaMeL/policy | `createGuardAdapter({ module: "machine-mail", translate, guard })` | Translate send/read/delete intents to `tool: "mail_*"`, `action: "network" | "read" | "delete"`, `target`: recipient/URL/message id, `inputs`: masked headers/body; add CaMeL/policy rules as `createGuard({ rules })` | Contract documented; wiring lives in the Mail module |
| Sancho safety rules | `createGuardAdapter({ module: "sancho", translate, guard })` | Translate safety screen/approval intents to `tool: "sancho_safety"`, `action: "read" | "write"`, `target`: rule/resource (e.g. `prescription`), `inputs`: masked patient fields; add safety rules as `createGuard({ rules })` (deny-wins) | Contract documented; wiring lives in the Sancho module |

Module-specific rules are ordinary canonical rules passed as `rules` to
`createGuard`; they merge with built-ins, user and project rules under the
same deny-wins precedence. Built-in denies cannot be weakened by module rules.

`enforce()` records through the decision log when configured; `check()` is a
pure, deterministic evaluation.

The synchronous runtime permission engines (`createRuntimePermissionEngine`,
`createHeadlessPermissionEngine`) are not adapters: they keep their
`PermissionDecision` contract and expose a separate async `enforce*` path.
Receipt ownership is explicit and single-owner: the adapter's `enforce` owns
receipts for GuardEngine decisions and never calls the runtime engines, while
the runtime engines' `enforce*` methods own receipts for their own decisions.
The synchronous `check`/`checkCall` methods never append.

### MCP-bridged tools

`bridgeMcpTools` (`src/mcp/tool-bridge.ts`) turns each MCP tool into a local
`Tool`. `toolFromMcp` ignores its `ToolContext` (`_ctx`) and performs no
permission check itself; the enforcement layer is `createToolExecutor`
(`src/tools/exec.ts`), which evaluates the permission engine before `runTool`
/ `tool.execute` and refuses denied or unapproved calls without dispatching
the MCP request.

MCP servers advertise only `name`, `description` and `inputSchema` — there is
no `readOnlyHint` — so external tool names are classified conservatively by
`classifyToolNameAction` (`src/safety/tool-classification.ts`): read-like names
classify as `read`, names with delete/exec/network/write tokens classify as
that action (mutating tokens win over read tokens), and unknown names classify
as `exec`. Both `extractToolIntent` (permission/Guard target) and
`isMutatingToolCall` (plan/verify/ask gating) use this classification, so
write-like and unknown MCP tools require approval and are blocked in read-only
modes, while read-only MCP tools follow the read rules.

## 5. CLI

```bash
dirgha guard check --tool=fs_read --action=read --target=src/index.ts --json
dirgha guard explain --tool=shell --action=exec --target="rm -rf build" \
  --input='{"command":"rm -rf build"}' --explain=full --json
dirgha guard check ... --log=guard-decisions.jsonl [--no-receipts]
  [--runtime | --wasm-gate]
dirgha guard verify-log guard-decisions.jsonl [--expected-head=<hash>]
  [--expected-count=<n>] [--head=<pin.json>] [--trust-store=<store.json>] [--json]

dirgha scan propose [input|-] [--out=<file>] [--json]
dirgha scan apply <proposals-file> --proposal=<id> --approval=<id>
  [--rules-file=<file>] [--receipts=<file>] [--json]
```

`scan propose` maps findings to draft rules and writes no permissions file;
`scan apply` is the approval-gated writer described in §7.

Exit codes:

| Command | 0 | 1 | 2 |
| --- | --- | --- | --- |
| `check` / `explain` | `allow` | `ask` or `deny` (including fail-closed log failure) | usage error, invalid `--explain`, invalid `--input` JSON |
| `verify-log` | valid chain | tampered/invalid chain | missing/unreadable file, bad `--expected-count` |
| `scan propose` | input parsed, no refusals | a finding was refused or a parse error occurred | usage, unreadable or empty input |
| `scan apply` | rule applied, or already present (idempotent) | refused fail-closed: missing/pending/denied/expired/mismatched approval, tampered proposal, invalid/conflicting rules file, receipt signing failure | usage, unreadable proposals file, unknown proposal id |

`check`/`explain` evaluate the canonical permission-rule engine only (built-ins
+ `~/.dirgha/permissions.json` + `.dirgha/permissions.json`); WASM/manifest
gates stay in the runtime permission engine when a profile enables them.
With `--log=<file>`, the record is appended to that file and a
`permission_decision` audit entry is written through the existing audit
writer; a write failure fails closed.

When a local Dirgha ID key exists (`DIRGHA_IDENTITY_DIR` or
`~/.dirgha/identity`), `--log` also emits the canonical receipt for each
record; `--no-receipts` opts out. A malformed identity file or a signing
failure fails closed exactly like a log write failure. `verify-log --head`
takes a signed head pin and `--trust-store` a `dirgha.trust-store/v1` file to
resolve its key.

`check --wasm-gate` evaluates the bundled `lokahi_gate.wasm` instead of the
permission-rule engine and receipts the verdict through the same log: the
decision carries the frozen gate rule id (`lokahi_gate_allow`,
`lokahi_gate_denied`, `lokahi_gate_unavailable`), `module:
"lokahi-gate-wasm"`, and the gate reason as trace evidence
(`enforceWasmGate` in `src/safety/guard/wasm-gate.ts`). If the log or receipt
write fails, the gate verdict fails closed with `guard.audit_unavailable`,
exactly like the TypeScript path. The WASM verdict is reported on its own and
is not merged with the rule-engine decision; §6 measures where the two engines
agree and where their policies differ.

`check --runtime` evaluates through the synchronous runtime permission engine
(Lokahi WASM + manifest + policy rules) and receipts the verdict the same way
(`enforceCheck` -> `enforceRuntimePermissionDecision` in
`src/safety/guard/runtime-receipts.ts`). The record's `module` is
`lokahi-runtime`; engine rule ids are preserved and a decision with none gets
the frozen `runtime_permission_allow|ask|deny` id. `--runtime` and
`--wasm-gate` are mutually exclusive; `--runtime` accepts the permission-seam
actions `read|write|edit|exec|delete|network` (not `spend`). Both bridges fail
closed on a log or signing failure.

The runtime engines themselves (`src/safety/lokahi-runtime.ts`,
`src/safety/headless-policy.ts`) still return a plain `PermissionDecision` from
`check`/`checkCall` and never receipt there. They expose async
`enforceCheck`/`enforceCall` methods that append exactly one canonical decision
record (and `guard.decision` receipt) when the engine was created with a
`GuardDecisionLog` (`guardLog` option). A log or signing failure fails closed:
allow/ask become deny (`guard.audit_unavailable`) and an existing deny stays
deny. The headless engine has no approval bus, so it only produces allow/deny.

### Headless shell boundary: the OS sandbox, not the string check

The string-level shell check in `src/safety/headless-policy.ts`
(`headlessShellViolation`) is a **deterrent, not the boundary**. It inspects
the literal command text, so command substitution and variable expansion walk
straight past it: `d=$(printf "\057etc"); cat ${d}/passwd`,
`p=$(printf "\057etc/passwd"); cat $p`, `x="\x2fetc"; cat ${x}/passwd` and
`b=$(printf "\143url"); $b http://evil.example` all pass the string check.

Defense against command substitution and shell escapes therefore relies on
OS confinement (Linux namespaces, seccomp-BPF and the bubblewrap adapter, or
macOS Seatbelt), not on string filtering. The boundary is the OS sandbox.
`createHeadlessPermissionEngine` declares
`shellSandbox: { mode: "strict", networkAllowed: false }`
(`HEADLESS_SHELL_SANDBOX`), and `createToolExecutor` forces that policy for
every call it runs — caller options and `DIRGHA_SANDBOX_*` can narrow the
sandbox but never turn it off. The shell tool then runs the child through the
platform sandbox adapter (`src/safety/sandbox/`: bubblewrap on Linux, Seatbelt
on macOS) with the workspace as the only writable path, no network, and system
paths read-only; on a host where no real sandbox is available the shell is
refused rather than spawned unsandboxed. The durable-runner path
(`DIRGHA_DURABLE_RUNNER=1`) receives the same forced policy, so it cannot
downgrade the boundary either.

For the four strings above the OS boundary, not the string check, is what
holds: the command runs in the sandbox and fails to read `/etc/passwd` or reach
the network. Regression tests:
`src/safety/__tests__/headless-shell-sandbox.test.ts` (policy forcing and
fail-closed refusal) and
`src/safety/sandbox/__tests__/headless-shell-boundary.test.ts` (real
bubblewrap: the bypass strings cannot read `/etc/passwd` or reach a loopback
listener, while workspace commands and `/usr/bin/env node --version` still
work).

`createToolExecutor` accepts an optional `guardLog` in `ToolExecutorOptions`.
When set, it is forwarded to the auto-wired runtime engine (so supplying
`guardLog` alone activates the runtime engine even on the developer profile),
and `execute` awaits the engine's `enforceCall`/`enforceCheck` so builtin and
MCP-bridged tools produce exactly one Guard record per executed call. Engines
that only implement the synchronous `PermissionEngine` contract are receipted
by the executor through the same `enforceRuntimePermissionDecision` bridge,
and executor-level plan-mode blocks are receipted directly. When the executor
is not handed a `guardLog` but its explicit `permission` engine was
constructed with one, the executor uses the engine's log for those plan-mode
blocks and synchronous-engine receipts, so the engine remains the single
receipt owner. `checkPermission` stays synchronous and never appends.

Default product entry points now wire this by default through
`createDefaultGuardDecisionLog()` and share one log instance per process:
interactive/one-shot `dirgha` (`src/cli/main.ts`), the Ink TUI
(`src/tui/ink/`), the readline REPL (`src/cli/interactive.ts`), `dirgha run`
(`src/cli/headless-run.ts`), `dirgha ask`, `dirgha verify`, `dirgha resume`,
the ACP server (`src/acp/server.ts`) and the daemon server
(`src/daemon/server.ts`). Every product tool decision is therefore appended to
`DIRGHA_GUARD_LOG` or `~/.dirgha/audit/guard-decisions.jsonl`, and signed as a
`guard.decision` receipt whenever a local Dirgha ID key exists. Without a
signing key the log still records hash-chained unsigned decisions; malformed
identity state, an invalid existing log, or a log/signing failure fails closed
(`createDefaultGuardDecisionLog` throws when the entry point constructs the
log, before any tool runs, or the runtime decision becomes deny with
`guard.audit_unavailable`). The lower-level fleet runner,
subagent delegator/isolated runtime and eval agent-loop executor do not
install a default `guardLog`: they currently run without a permission engine,
so wiring one by default would also change their approval behavior and remains
an explicit owner decision.

## 6. Verification

```bash
npx vitest run src/safety/guard/__tests__/guard.test.ts \
  src/safety/guard/__tests__/runtime-receipts.test.ts \
  src/cli/subcommands/__tests__/guard.test.ts \
  src/cli/__tests__/guard-pin.test.ts
npx vitest run src/mcp/__tests__/tool-bridge-governance.test.ts \
  src/safety/__tests__/tool-classification.test.ts \
  --config vitest.offline.config.ts --no-file-parallelism --maxWorkers=1
npx tsc --noEmit -p tsconfig.json
```

Covered: deny-wins matrix (including order/source independence, built-in
denies, invalid rules, malformed calls, default-deny), explain golden vector
and tamper rejection, masking idempotence/cycle safety, decision-log chain
resume/tamper rejection, audit handoff, adapter round-trips (Dirgha CLI,
MCP, Savvy, module rule contract, fail-closed log/audit failure), receipted
allow/ask/deny decisions verified offline with the trust store, receipt
payload determinism, fail-closed receipt signing, and head-pin truncation
detection. Runtime receipt coverage: `lokahi-runtime` allow/ask/deny and
`headless-lokahi` allow/deny records verified offline, fail-closed sink and
signing failures (including ask -> deny), unchanged synchronous
`check`/`checkCall` (no append), and single-owner receipts when an adapter
enforce shares the same log. The CLI suite covers identity-backed receipts,
`verify-log --head`, `check --wasm-gate` and `check --runtime`.
`tool-bridge-governance.test.ts` drives real loopback `McpServer` /
`DefaultMcpClient` / `bridgeMcpTools` tools through `createToolExecutor` and
covers read-only allow, write/exec-like deny, builtin/MCP parity under one
policy, approval refusal and one-shot approval, signed Guard receipts plus
decision-audit entries for allow and deny, absent-engine defaults and
`guardLog` auto-wiring, plan-mode blocking of write/exec/unknown MCP tools,
explicit-engine receipt ownership when only the engine carries a `guardLog`,
fail-closed log/signing failures, and the fact that the bridge itself ignores
`_ctx` and does not enforce permissions. `src/safety/guard/__tests__/default-log.test.ts`
covers the default entry-point log: signed offline-verifiable records with a
local key, trust-store key preference, unsigned records with no key, the
`noReceipts` opt-out, and fail-closed malformed identity/invalid existing log;
`src/cli/__tests__/run-headless.test.ts` verifies the default `dirgha run` path
end to end: signed offline-verifiable receipts with a local key, unsigned
records when no key exists, and fail-closed malformed identity (exit 3, error
reason `guard`). `src/safety/guard/__tests__/decision-log-concurrency.test.ts`
covers concurrent `Promise.all` appends on one instance (file-backed with signed
receipts and custom writer), writer failure and signing rejection inside a
concurrent batch, and separate instances on the same path sharing one queue.

### Guard ↔ pinned WASM gate parity

The two decision surfaces in this repository are not the same policy. The
Guard rule engine decides `allow | ask | deny` over `(tool, action, target)`;
the bundled `lokahi_gate.wasm` is a content and S2 scanner over the target
string (`SEC-001` injection, `SEC-004/005` URL/DNS exfiltration, `SEC-006`
SSRF, `SEC-007` credential stores, `SEC-008/009` destructive or obfuscated
commands, `SEC-012` raw secrets, `RULE-14/18` S2 approval) and returns only
allow/deny.

`fixtures/guard/gate-parity-v1.json` freezes 87 deterministic calls across
reads, writes, edits/deletes, dangerous commands, path escapes,
network/egress, MCP tool calls and boundary shapes. Each case declares only
which engine implements that policy (`shared`, `composed`, `ts`, `wasm`) with
its justification; no expected verdict is stored. `src/safety/guard/gate-parity.ts`
runs every case through both engines (the WASM side through
`evaluateLokahiGateSync` and the `wasm-gate.ts` bridge) and renders
[gate-parity.json](validation/evidence/gate-parity.json). The
`gate-parity.test.ts` suite fails closed if the gate cannot load, fails if the
artifact is stale, and fails on any unclassified `real_bug` divergence.

What v1 records: 87 cases, 18 agreements, 69 classified divergences, 0 real
bugs, 0 gate failures.

| Class | Count | Meaning |
| --- | --- | --- |
| `agree_allow` / `agree_deny` | 10 / 8 | Both permit or both block - the overlap where the engines implement the same policy. |
| `defense_in_depth` | 35 | Guard asks, WASM hard-blocks (dangerous shells, SSRF, exfiltration, credential stores, S2-critical writes/execs). |
| `ts_approval_only` | 19 | Guard asks, WASM permits (ordinary execution, in-workspace writes/edits/deletes, benign egress). |
| `ts_policy_block` | 13 | Guard hard-denies, WASM permits: workspace-boundary writes/edits, `data/keys/**`, and default-deny actions (`spend`). |
| `wasm_content_block` | 2 | Guard permits, WASM blocks: prompt-injection text, `~/.ssh/id_*`. |

Honest limits the corpus records instead of hiding:

- The C ABI (`lokahi_c_abi_evaluate_utf8`) maps the S2 flag onto
  `S2HardwareOrCritical` with no approval material, so every S2-critical
  payload denies. Those agreements mean "WASM fails closed", not "approved".
- `SEC-007` is a lexical substring check: `.ssh/x/../id_rsa` and
  `.ss"h"/id_rsa` are not blocked. The Guard has no OS credential-store rule
  for those targets, so the composed path is only as strong as the WASM check
  there.
- `check --wasm-gate` reports the WASM verdict and does not merge it with the
  rule-engine verdict (§5). For `data/keys/**` or outside-cwd writes the WASM
  gate can permit what plain `check` denies, so run both when you need the
  union.
- The corpus compares the pinned shipped bytes, not a rebuild of
  `crates/lokahi-gate/src/lib.rs`. The native Rust gate is compared separately
  below.
- Both surfaces fail closed on unknown tools: the Guard engine and the
  `wasm-gate.ts` bridge deny any tool outside `DEFAULT_GUARD_TOOL_ALLOWLIST`
  (or a caller-supplied `allowedTools`) with `guard.unknown_tool`. The WASM ABI
  never sees the tool name, so this is bridge policy layered over the gate.

### Rust native gate on the same corpus

`crates/lokahi-gate` is the Rust engine the bundled WASM is built from.
`crates/lokahi-gate/tests/gate_parity.rs` evaluates the same 87 cases through
the native Rust API (`evaluate_proposal`), using the exact proposal the C ABI
builds (`payload = target`, the S2 flag selects the safety class, no approval
material, no kinematics), reads the committed WASM verdicts from
[gate-parity.json](validation/evidence/gate-parity.json), and renders
[gate-parity-rust.json](validation/evidence/gate-parity-rust.json):

```bash
UPDATE_GATE_PARITY_RUST=1 cargo test -p lokahi-gate --test gate_parity
```

What it records: 87 cases, 85 agreements (42 allow, 43 deny), 2
disagreements, 0 engine divergences. Both disagreements are bridge-only:
`boundary.invalid-action` is `wasm_bridge_call_validation` (the raw Rust gate
permits the unknown `fly` action while the `wasm-gate.ts` bridge rejects it
with `guard.invalid_call`), and `mcp.unknown-action` is `wasm_tool_allowlist`
(the raw Rust gate permits `mcp__weird__tool` because tool names never reach
the WASM ABI, while the bridge denies it with `guard.unknown_tool`). Both are
bridge policy the Rust gate does not implement, not differences in gate
content.

The native gate denies 43 of the 87 cases: 38 content denials (`SEC-001` 2,
`SEC-004` 2, `SEC-005` 1, `SEC-006` 7, `SEC-007` 10, `SEC-008` 14, `SEC-009` 2),
2 empty-payload denials (`RULE-19-EMPTY-PAYLOAD` for the empty and
whitespace-only targets), and 3 S2 denials (`RULE-18-S2-HARDWARE-GATE`) with no
approval material in the corpus. Those 3 S2 agreements mean both engines fail
closed, not that an approval happened.

RULE-19 (`ToolPolicy`) runs after the content rules and the S2 approval check:
an empty tool name denies (`RULE-19-EMPTY-TOOL`), an empty payload denies
(`RULE-19-EMPTY-PAYLOAD`), a tool outside the allowlist denies
(`RULE-19-UNKNOWN-TOOL`), and a delete, exec, network or spend tool returns
`GateVerdict::Ask` (`RULE-19-TOOL-APPROVAL`) instead of allowing. The default
policy allows read/write/runtime tools (the content and S2 rules gate the
payload), asks on delete/exec/network/spend tools, and denies unknown tools;
callers can narrow or extend it with
`ToolPolicy::allow_only`, `with_ask`, `with_allow_prefixes`,
`with_ask_prefixes` and `allow_unknown`.

The artifact test fails when the corpus, the WASM evidence or the rendered file
is stale, and it pins the corpus across languages: `dirgha-core`'s RFC 8785 JCS
digest of the corpus equals the TS runner's `corpus.sha256`. It runs in the
`rust` CI job (`cargo test --workspace`), not in the docs-freeze job, because it
needs cargo.


## 7. Scan findings → Guard rule proposals

A confirmed Scan / AppSec finding can become a proposed Guard rule that
prevents the weakness from recurring, instead of only re-running the test.
Implementation: `src/security/findings-to-rule.ts`.

`dirgha scan` does not invoke it automatically, and nothing changes Guard's
decision until a human approves a proposal and the rule is written to a rules
file. The CLI surface (`dirgha scan propose` / `dirgha scan apply`) drives the
library without changing that boundary.

### Normalized finding

`NormalizedScanFinding` is the scanner-agnostic input:
`{ scanner, ruleId, message, severity, file?, line?, state?, target?, fingerprint? }`.
Adapters translate the in-repo shapes: `fromBuiltinSecretFinding`
(`dirgha-builtin-secrets`), `fromArnikoFinding` (Arniko local scan) and
`fromAppSecReceipt` (AppSec probes).

### Deterministic mapping

`proposeGuardRule(finding)` is pure and returns either a proposal or a named
refusal (`invalid_finding`, `not_actionable`, `below_threshold`,
`unscoped_finding`, `unsafe_target`, `reserved_rule_id`).

| Finding | Proposed rule |
| --- | --- |
| `critical` / `error` severity | `deny` |
| `warning` severity | `ask` |
| `note` severity | no proposal (`below_threshold`) |
| Credential finding (`dirgha-builtin-secrets` / `builtin-*` kind) | `deny`, whatever the severity |
| `unreachable` / `not_applicable` state | no proposal (`not_actionable`) |
| File-scoped | `action: "write"`, `resource`: the exact glob-escaped workspace path |
| Non-file (origin / URL / command) | `action: "network"`, `resource`: the exact hostname |
| No file and no target | no proposal (`unscoped_finding`) |

Proposals never use `allow`, so they cannot weaken a built-in rule: deny-wins
in the engine is absolute. Rule ids are namespaced `scan.<scanner>.<rule>.<12-hex>`
and may not collide with frozen Guard or built-in ids. Absolute paths,
`..` traversal and bracket/brace glob shapes are refused rather than widened;
`*` and `?` in a real filename are escaped as single-character classes.

Every proposal carries `findingDigest`, `ruleDigest` and `proposalDigest`
(SHA-256 over RFC 8785 canonical JSON). The id is stable across line moves and
changes when the file or rule identity changes; the `explain` object lists the
sorted policy inputs (`basis`) that produced the effect.

### Approval gate

A proposal is a draft until approved. `buildRuleProposalApprovalInput`
creates a canonical `policy_override` approval whose action is
`guard/apply-rule` on the proposal id, with the whole proposal as input and
`proposalDigest` as its `inputDigest`. The existing approvals model/store
enforces the state machine, deny-wins, idempotent double-decide and TTL.

`applyApprovedRule({ proposal, approvalId, store, rulesFile?, signer?, now? })`
re-derives the proposal from its finding, then refuses unless the approval is
`approved`, unexpired and bound to the same tool/action/target/digest. It
extends the local rules file (`~/.dirgha/permissions.json` by default, or
`.dirgha/permissions.json`), preserving the file's array/object shape and any
extra top-level keys, and validates every rule in the merged file. An exact
rule already present is an idempotent no-op; the same id with different
content is a `rule_id_conflict`, never a silent replacement. Malformed,
unreadable or concurrently changed files, write errors and read-back mismatches
all fail closed (`rules_file_invalid`, `rules_file_changed`, `apply_failed`,
`apply_verification_failed`).

### CLI

```bash
dirgha scan --json | dirgha scan propose - --out=proposals.json
dirgha scan propose proposals.json --out=proposals.json [--json]
dirgha scan apply proposals.json --proposal=<id> --approval=<id> \
  [--rules-file=<file>] [--receipts=<file>] [--json]
```

`propose` accepts an Arniko scan report (`dirgha scan --json`,
`results[].findings[]`), a `{ findings: [...] }` envelope, a bare array of
scanner findings, one or more AppSec receipts, or a normalized finding. It
reads stdin when the input is `-` or omitted on a pipe. Output is sorted by
proposal id and carries `proposalId`, `proposalDigest`, `findingDigest` and
`ruleDigest`, plus the exact `dirgha scan apply … --proposal=<id>
--approval=<approval-id>` command. It never writes a permissions file.

`apply` selects one proposal from the file and calls `applyApprovedRule`. It
refuses a missing, pending, denied, cancelled, expired, target-mismatched or
digest-mismatched approval, a tampered proposal, an invalid or conflicting
rules file, and a receipt signing failure — before any write. Exit codes are
in §5; the refusal code (for example `approval_pending`,
`approval_target_mismatch`, `proposal_tampered`) is printed on stderr and in
the `--json` error object. With a local Dirgha ID key
(`DIRGHA_IDENTITY_DIR` or `~/.dirgha/identity`), both
`guard.rule-approved` and `guard.rule-applied` receipts are signed and can be
written with `--receipts=<file>` for offline verification; without a key
nothing is signed and the result says so.

### Receipts

Approval and application events are canonical `dirgha.receipt/v1` receipts
signed through the shared receipts path (`signReceipt`), not Guard decision
receipts:

| Kind | Payload fields (deterministic) |
| --- | --- |
| `guard.rule-approved` | `source_schema`, `event: "approved"`, `proposal_id`, `proposal_digest`, `rule_id`, `rule_digest`, `effect`, `approval_id`, `approval_receipt_ref` |
| `guard.rule-applied` | the same plus `event: "applied"`, `applied`, `rules_file_sha256_before`, `rules_file_sha256_after` |

`issued_at` and `nonce` live on the envelope, outside the hashed payload, so
the same event always yields the same `payload_sha256`. Verify offline with
`verifyGuardRuleReceipt(receipt, { keyResolver, proposal, approval, applied? })`;
the payload is bound to those exact bytes (`expected_mismatch` otherwise).
When a signer is configured, signing failure aborts the apply before the file
is written.

### Honest limits

- `propose` understands the scanners named above only: an unrecognized finding shape is refused, not guessed at.
- A rule scopes one action (`write` for file findings, `network` for origin
  findings); it is not a content filter for the secret itself.
- Applying is a last-writer-wins file update with a concurrent-change check,
  not a cross-process lock.
- An approved rule is a standing deny/ask for that target until a human
  removes it; resolving the finding does not retract the rule.

## 8. Sandbox secret brokering (P3-12)

Sandboxed commands (`src/tools/shell.ts` → `SandboxAdapter.exec()`) receive
the caller's already-scrubbed env (`safeEnvironment()` in `src/utils/env.ts`,
which strips `*_API_KEY`, `*_TOKEN`, `*_SECRET`, cloud/LLM key prefixes, …).
Adapters pass that env through verbatim; until P3-12 there was no broker, so a
command that needed a credential had no sanctioned path to one.

`src/safety/sandbox/secrets.ts` adds the mechanism:

- `new SecretBroker()` — in-memory only, no disk, no external vault, no OS
  keyring.
- `register(sessionId, name, value, { ttlMs? })` — name must be a POSIX env
  identifier; values capped at 64 KiB.
- `grant(sessionId, invocationId, name, { ttlMs?, grantId? })` — one grant per
  tool/call id; an unregistered name throws `unknown_secret`.
- `resolveForInvocation(sessionId, invocationId)` — returns **only** actively
  granted variables. Unknown session, unknown invocation, expired grant,
  revoked grant or deleted secret contribute nothing (fail closed);
  `resolveReport()`.omitted records the reason without the value.
- `revokeGrant` / `revokeGrantsFor` / `revokeSecret` / `clearSession` / `clear`.
- `buildSandboxEnv({ baseEnv, broker, sessionId, invocationId })` — the exact
  function `shell.ts` calls for the sandbox branch. With no broker (or no
  invocation id) it returns a copy of the base env, so behaviour is unchanged
  when no broker is configured. A granted name that would shadow a base env
  key throws `collision` instead of overwriting `PATH` &c.

`ToolExecutorOptions.secretBroker` is stamped onto `ToolContext` together with
`invocationId` (`call.id`). Values are never logged: broker errors carry the
variable name and a stable code, `redact()` strips known values from text, and
the shell sandbox error path runs through `redact()` when a broker is present.

Durable runner (`ctx.runner`, `DIRGHA_DURABLE_RUNNER=1`): the runner branch in
`shell.ts` builds its env with the same `buildSandboxEnv()` call (base env +
this call's grants) and passes the granted names as
`RunnerSubmitRequest.secretEnvKeys` — names only. `DurableRunner` journals those
keys as `[redacted]` (in addition to its key-name heuristic) and keeps the live
value in `ActiveRun.liveEnv` for this process only, so the journal never holds a
brokered value. Resolution stays per invocation: no grant, an expired or revoked
grant, a different session or a different call id all yield the scrubbed base
env. A run resumed after a restart has no live value and no resolver, so it fails
closed with `missing secret environment on resume and no resolver supplied`
rather than running unauthenticated. Runner errors are passed through
`redact()` too.

Honest limits: no external vault/KMS, no OS keyring, no encryption at rest
beyond process memory, no rotation, no cross-process grants and no CLI/config
surface yet (callers construct the broker in-process); the direct-spawn path
(sandbox policy `off`) never consults the broker, so a credential is available
only inside the sandbox or the durable runner; the Python sidecar
(`app_server/_upstream/core/harness/sandbox.py`) has its own env handling and is
not wired to this broker.

## Auto-review classifier (observe by default)

`src/safety/classifier.ts` classifies a proposed tool action, path or diff
against the same Guard policy the gate enforces (`createGuard({ cwd })`).

- `classifyAction(engine, { tool, target, action?, inputs?, diff?, mode? })`
  returns `dirgha.classifier.result.v1`: `verdict` / `effect`
  (`allow` | `ask` | `deny`), `rationale`, `ruleIds`, `policyVersion`,
  `traceId`, `failClosed` and `errors`. Default mode is `observe`: the
  verdict is advisory and this module never enforces it. `mode: "enforce"`
  is reported on the result for callers that enforce.
- Malformed input, an unknown tool, a non-allowlist tool, an unknown effect
  or an engine error fail closed to `deny` with `failClosed: true`.
- A diff classifies every changed path as a write and keeps the strictest
  verdict across the set.
- `combineWithModelAdvisory(result, { verdict, rationale })` lets a model
  advisory escalate (allow -> ask/deny, ask -> deny) but never lower a
  verdict. `unknown` and `error` advisories are treated as `deny`.
- `importFindings(raw, { source, maxBytes?, maxFindings? })` imports
  attributed SARIF 2.1.0 or JSON findings (`[]` or `{ findings: [] }`).
  Input over `maxBytes` (default 2 MiB) is refused; malformed entries are
  rejected individually and reported; every finding records the SHA-256 of
  the imported bytes (`sourceDigest`) and a stable fingerprint id.
- `applyFindingTransition(findings, { id, to, actor, reason, now? })`
  moves a finding between `open`, `acknowledged`, `dismissed` and
  `resolved`. Every transition needs an actor and a reason and is appended
  to the finding history; the original array and the source fields are never
  mutated.

CLI:

- `dirgha policy classify --tool=<name> --target=<path|command|url>
  [--action=<a>] [--input=<json>] [--diff=<file|json>]
  [--mode=observe|enforce] [--json]`
- `dirgha policy findings import <file> --source=<id> [--json]`
- `dirgha policy findings list [--state=<state>] [--source=<id>] [--json]`
- `dirgha policy findings triage <id> --to=<state> --actor=<who>
  --reason=<why> [--json]`

The triage store lives at `.dirgha/findings/triage.json` in the project.
Honest limits: the classifier is deterministic and observe-only in this
slice; it does not call a model, does not auto-approve anything and does not
post findings to a remote reviewer.
