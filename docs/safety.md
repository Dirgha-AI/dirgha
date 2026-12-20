# Safety model

Dirgha assumes an agent will sometimes try to do the wrong thing, by mistake or because something it read told it to. Instrumented Dirgha action paths evaluate the safety gate before execution and fail closed when that check is unavailable, throws, or returns an invalid or unsupported result. Direct tool use, third-party dependencies, operating-system activity, and other out-of-band actions are not covered by that guarantee.

## The gate

The gate is built from `crates/lokahi-gate` into a WebAssembly module (`extensions/firefox-mv3/lokahi_gate.wasm`). The TypeScript agent loads it in `src/safety/policy.ts`, the Rust kernel calls it directly, and the browser extension runs it in the browser.

It screens each proposed action for:

- dangerous shell commands, including reordered flags and base64-wrapped commands;
- file paths outside what the task should touch;
- secrets and tokens in arguments;
- requests to cloud metadata addresses and other risky network targets;
- robot joint speeds above the configured limit.

### Fail closed

If the gate file is missing, fails to load, throws, or returns anything other than a clear answer, the call is refused with `lokahi_gate_unavailable`. There is no environment-variable bypass; `DIRGHA_ALLOW_UNGATED` is ignored.

## Safety classes

| Class | Meaning | Rule |
|---|---|---|
| `S0ReadOnly` | Reads and observation | Checked by the gate |
| `S1Simulation` | Changes inside a simulation or sandbox | Checked by the gate |
| `S2HardwareOrCritical` | Irreversible or physical actions | Refused unless it carries a valid approver signature |

### S2 approvals

An S2 action is allowed only with an Ed25519 signature over the exact tool and canonical input, including its timestamp and nonce, from one configured trusted approver listed in `DIRGHA_APPROVER_PUBLIC_KEYS`. The request's own `human_signature_verified` flag is ignored. When an agent fingerprint is supplied, the approver must be a different key; the default approval expiry is 45 seconds. Multi-steward routing and k-of-n approvals are not implemented in this runtime.

The TypeScript `lokahi.s2.v1` ticket and the native Rust approval are separate wire contracts, not interchangeable formats. TypeScript signs an RFC-8785 ticket containing a SHA-256 action hash. Rust signs a BLAKE3 action digest containing the tool, payload, safety class, kinematics, issuance timestamp, nonce, and stable audit workspace identity. Rust approval tooling must obtain that identity from the target ledger before signing. Neither contract is a cross-language approval adapter.

The agent loop combines ordinary ApprovalBus prompts with runtime permission decisions. The tool executor refuses an `allowed` decision that still has `requiresApproval: true` unless auto-approval is enabled or the loop supplies a one-shot grant after approval. Stateless Gateway streams withhold approval-required calls because no human approval channel is available there.

The Firefox approval ribbon records a browser-only demo decision and does not sign or authorize an S2 action. Firefox non-GET session fetches require a complete native Rust approval object and remain denied when native verification is unavailable. The checked-in npm package does not configure a Firefox native-messaging host.

## The ledger

The TypeScript Gateway appends decisions to `data/gateway_audit.jsonl` as a canonical, LF-terminated JSONL chain. Each record carries its index, previous hash, SHA-256 content hash, and an Ed25519 signature. The Rust host uses `data/audit-chain.jsonl` with BLAKE3 content hashes and canonical `hash_version: 3` records. Each Rust record binds the tool name, canonical action digest, safety class, approval nonce, and verdict alongside the sequence, previous hash, content hash, public key, and signature. The action digest binds the canonical payload, joint velocities and configured velocity limit, approval issuance timestamp, and approval nonce where applicable. Before every append, each implementation re-verifies the complete chain and every signature rather than trusting cached process state. Blank lines, duplicate or extra fields, reordered properties, invalid UTF-8, noncanonical records, missing trailing newlines, and older ledger formats fail closed; old records are not migrated.

In the Rust host, a valid S2 approval nonce is recorded only when the action-bound evaluation allows the S2 action. A previously recorded nonce is denied as a replay and is not consumed again; failed or replayed decisions do not reserve a new nonce. Ledger persistence failure fails the action closed. Reopen verification reconstructs consumed nonces from the signed ledger instead of trusting cached process state. Evaluation runs after the Rust audit lock is acquired and the persisted chain and exact-head tip are verified, so an approval that expires while waiting to persist is not returned as allowed. Non-finite joint velocities and non-positive or non-finite safety limits fail closed before hashing.

Signing keys are random and never derived from paths. The private signing key is stored outside the workspace at `~/.dirgha/audit-keys/<workspace-id>.key`; the workspace contains `data/keys/lokahi_ed25519.pub` and a stable `data/keys/audit_workspace_id`. An external registry binds that identity to the workspace's canonical path. Relocation is allowed only when the previous path no longer exists and the external signing key and workspace public key are present and match; the registry update is locked. Copying a workspace to a new path while the original still exists is rejected. Audit keys and trust metadata must remain outside the workspace in both containment directions.

TypeScript and Rust share external key-store conventions but use distinct ledgers and lock files; a legacy workspace private key is migrated only after its seed and public key match, then removed. On Windows, the current user is set as owner before the DACL is restricted to that user and SYSTEM. A malicious process running as the same OS user remains inside this trust boundary, and this build does not provide a remote or external signer. If an attacker deletes the workspace identity, external key, registry entry, and checkpoints, a later default-TOFU open can establish a new identity; the stable ID is not an immutable hardware identity.

Set `DIRGHA_AUDIT_TRUSTED_PUBLIC_KEY` to a public key provisioned outside the workspace when independent verification is required, with its matching private key installed in the external key location. Without it, Dirgha creates a per-workspace public-key anchor and signed tip checkpoint under `~/.dirgha/audit-trust/`. Gateway files are `<workspace-id>.pub` and `<workspace-id>.tip`; Rust files are `<workspace-id>.rust.pub` and `<workspace-id>.rust.tip`. This default is trust on first use: it detects later ledger deletion, truncation, rollback, or tampering while the external checkpoint remains intact, but it does not protect against an attacker who controls or rolls back both the workspace and that external metadata. Rust workspace opens require the external anchor and verify the committed Rust tip; explicit-key standalone verification checks the tip for canonical workspace paths. Enterprise deployments should provision the trusted key independently and retain checkpoints in separately controlled, append-only evidence storage.

A workspace lock serializes each implementation's ledger, public-key, external signing-key, and canonical verification operations across processes. Both implementations require the signed checkpoint to match the ledger's exact head. Rust production appends verify the current on-disk chain, write an fsynced temporary ledger, atomically rename it, and only then advance the signed tip. Rust uses an operating-system-held lock at `data/audit_chain.lock`, which the OS releases after a crash; the file may remain without blocking recovery. TypeScript uses `data/gateway_audit.lock`; synchronous writes fail immediately on contention, while asynchronous writers wait up to 120 seconds. A TypeScript process crash can leave a stale lock that fails closed until an operator confirms no writer is active and removes it. A signed ledger extension without its matching committed tip is rejected, not silently accepted or advanced; recovery requires an operator to reconcile the ledger and checkpoint under the lock.

## Native robotics and acceptance

Native simulation, evaluation, acceptance, live outbound LLM requests, and the experimental native Gateway request handler persist a gate decision before the corresponding effect. Robotics operations use the sidecar packaged under the installation root, not a caller-selected script. Missing or malformed session state, traces, replay artifacts, measured telemetry, or trust keys return errors rather than fabricated success data. Gate decisions bind the trace hash, policy profile, measured values, thresholds, and final result; generated artifacts use unique names and do not overwrite earlier evidence. Both the native host and sidecar cap the configured safety limit at 4.0 rad/s; the sidecar rejects non-finite simulated state before committing state or creating replay evidence. Direct sidecar execution remains outside the native audit path.

For `dirgha_gate_check`, only the case-insensitive profiles `sim-release` and `simulation` use S1; every other profile, including empty or unknown values, requires S2 approval. Site acceptance requires an externally provisioned trusted public key and the configured 20-scenario matrix. Sidecar execution success is separate from the acceptance verdict, and `ok: true` is returned only for `PASS_GO_LIVE_APPROVED`. Native episode traces are held in memory, so a restart can make a trace unavailable until it is exported and reloaded by supported tooling. Actual robotics execution also requires a compatible MuJoCo sidecar environment; syntax checks alone do not validate simulation or physical safety. The experimental native Gateway audits request handling but does not proxy upstream LLM traffic.

## The cockpit

`dirgha cockpit` serves a local web page and an API on `127.0.0.1`. Every `/api/*` route needs a bearer token, printed once when the cockpit starts (or set with `--cockpit-token` / `DIRGHA_COCKPIT_TOKEN`). It sends no cross-origin headers, so other websites cannot call it. It refuses to listen on a non-local address unless you set a token yourself.

## Privacy

- Telemetry is off unless you run `dirgha telemetry enable`. See [privacy/CLI-TELEMETRY.md](privacy/CLI-TELEMETRY.md).
- `privacy_mask_text` replaces keys and personal data with placeholders before text goes to a hosted model.
- User-level memory, sessions, credentials, signing keys, and trust checkpoints stay under `~/.dirgha/`; workspace audit entries and the public key stay under the workspace's `data/` directory.

## Limits

- The gate is a first-pass filter built on patterns. It will miss some harmful actions and block some harmless ones.
- It checks what an agent asks to do, not what tools send back.
- Audit coverage is limited to instrumented Dirgha paths; direct operating-system actions and third-party behavior are not recorded by this ledger.
- Permission ACLs are checked when audit files are first opened in a process; later in-place writes do not re-read Windows ACLs, so out-of-band ACL drift requires operator monitoring.
- Native cockpit and Gateway HTTP listeners process connections sequentially. Per-read deadlines bound one stalled connection, but repeated slow clients can still delay other clients; these listeners are not hardened for untrusted public exposure.
- Canonical-path and reparse-point checks reduce traversal and substitution risk but do not eliminate same-user parent-directory replacement races. Audit workspaces must not be writable by untrusted local users.
- Default local trust can be defeated by an attacker who controls the OS account and deletes or rolls back both workspace and external identity metadata. Independently provisioned keys and separately controlled checkpoint retention are required for stronger rollback guarantees.
- Full-ledger verification on every append is O(n) in the number of records.
- An internal independent review has been performed; no third-party penetration test or security certification is claimed.

## Going further: Lokahi

For additional team-authored policy and external evidence tooling, see [Lokahi](https://github.com/Dirgha-AI/lokahi). That project's deployment and approval controls are separate from the built-in runtime described here.

Report vulnerabilities to hello@dirgha.ai ([SECURITY.md](../SECURITY.md)).

## Permission rules, modes, and decision audit

Permission evaluation uses a canonical `action` / `resource` / `effect` rule
model (`allow` | `ask` | `deny`) with **deny-wins** precedence: every matching
rule from every source is collected, and any deny wins over ask, ask wins over
allow, and no match defaults to deny. Rule order only affects which reason is
displayed (higher priority, then built-in > project > user > session); it can
never turn a deny into an allow or an ask.

Resources are matched by action: canonicalised cwd-relative path globs for
filesystem actions (`**`, `*`, `?`, `{a,b}`, resolving `..` and symlinks before
matching), command globs or `/regex/flags` for `exec`, URL/domain globs for
`network`, and tool-name/target globs otherwise. Built-in rules protect Gateway
signing keys and deny writes outside the working directory; user rules
(`~/.dirgha/permissions.json`) and project rules (`.dirgha/permissions.json`)
are additive and cannot weaken built-in denies. Invalid rules or malformed
rule files fail closed with `invalid_permission_rule`.

Plan, verify, and ask modes hard-deny mutating tools (`fs_write`, `fs_edit`,
`transactional_write`, `shell`, `git`, `checkpoint`, `cron`, mutating browser/
GitHub/GPU actions, and similar) inside the permission/executor path as well
as in agent-loop hooks, so direct executor callers cannot bypass read-only
modes. Reads remain allowed per policy.

Every executor permission decision appends one redacted, length-capped JSONL
entry (`kind: "permission_decision"`) to `~/.dirgha/audit/events.jsonl` via the
strict audit writer, including tool, action, resource, decision, resolution
(`policy`, `plan_mode`, `hard_deny`, `prompt`, `auto_accept`, `yolo`), matching
rule ids, mode, approval mode, sandbox policy, and writable roots. If the audit
append fails on an allow/ask decision the executor fails closed
(`audit_unavailable`); a deny stays deny.

Approval prompts unify on `approve_once` / `approve_session` / `deny_once` /
`deny_always`. `approve_once` is never cached, `approve_session` is in-memory
session-only, deny wins over any later session allow, and timeout, abort, EOF,
or unrecognised input resolves deny. The Ink prompt defaults to deny (Enter and
Escape deny) and the Ink bus bounds pending prompts with a timeout.
