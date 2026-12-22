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

An S2 action is allowed only with an Ed25519 signature over the exact tool and canonical input, including its timestamp and nonce, from one configured trusted approver listed in `DIRGHA_APPROVER_PUBLIC_KEYS`. The request's own `human_signature_verified` flag is ignored. When an agent fingerprint is supplied, the approver must be a different key; the default approval expiry is 45 seconds. This ticket path verifies one ticket at a time; m-of-n quorum is enforced separately by the approval center (`verifyUnifiedApproval`, `dirgha approvals --quorum=2-of-3`, `docs/APPROVALS.md`), not by the interactive prompt.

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

## Process sandbox

Spawning tools (`shell`, `git`) and the durable runner's `CommandExecutor` can
run commands inside an OS process sandbox. The policy has three modes:
`off` (default, direct spawn — unchanged developer profile), `auto`, and
`strict`. In `auto` and `strict` mode an enabled command **fails closed** when
no usable adapter is available: it is refused, never run uncontained. Network
is denied by default; `auto` allows an explicit opt-in
(`DIRGHA_SANDBOX_NETWORK=allow` or `--sandbox-allow-network` for CLI tools), while `strict` always
denies network. Unknown adapter names or unknown adapter platforms/tiers are
configuration errors and fail closed.

The adapter capability matrix exposes five tiers with honest runtime
availability and reason:

| Tier | FS isolation | Network deny | Egress allowlist | pids/memory caps | seccomp | Snapshot |
|---|---|---|---|---|---|---|
| `off` (noop) | no | no | `unavailable` | no | no | no |
| `bwrap` (Linux) | yes | yes | `not-enforced` (policy recorded, no destination filter) | cgroup v2 where available | x86_64/aarch64 | no |
| `seatbelt` (macOS) | yes | yes | `not-enforced` (policy recorded, no destination filter) | no | no | no |
| `landlock-stub` (Linux) | unavailable (native helper not shipped) | — | `unavailable` | — | — | — |
| `windows-unavailable` | unavailable (no JobObject helper) | — | `unavailable` | — | — | — |

Egress allowlist policy is a configuration-time contract, not an OS filter yet.
`EgressPolicy` (`src/safety/sandbox/egress.ts`) is default-deny: only explicit
`host`, `host:port` or CIDR entries are allowed and loopback is explicitly
allowed or denied (deny by default). Wildcards, URLs, paths, userinfo,
out-of-range ports, `/0` and duplicate entries throw `EgressPolicyError` when
the policy is resolved — before any command is built, never at exec time.
Policies come from `DIRGHA_SANDBOX_EGRESS_ALLOW` (comma separated) and
`DIRGHA_SANDBOX_EGRESS_LOOPBACK=allow|deny`, or an explicit `egress` policy.
Because no shipped tier filters by destination, an allowlist request is
narrowed to a full network deny on bwrap, Seatbelt and container instead of
being widened to unrestricted egress; tier reporting says `not-enforced`
honestly, and `off`/`landlock-stub`/`windows-unavailable` say `unavailable`.
A tier that ever claims `enforced` must pass an `probeEgress` probe or
`describeSandboxAdapter` refuses the claim. Per-destination enforcement is
planned per tier.

The Linux bwrap tier starts from an empty tmpfs root and populates only a
minimal read-only runtime (`/usr`, `/bin`, `/lib`, `/lib64`, and the dynamic
linker cache/alternatives under `/etc`; resolver, hosts and CA files are added
only when network use is explicitly allowed). Host paths such as
`/etc/passwd`, `/root`, `/home`, `/sys`, `/var` and host `/tmp` are absent
rather than merely read-only. It overlays private `/tmp`, a fresh `/proc` in an
unshared PID namespace, and a minimal `/dev`; bind-mounts only the declared
writable workdir read-write; remounts the root read-only after bind setup;
drops capabilities (`--cap-drop ALL`); unshares network/ipc/pid/uts/cgroup
namespaces (`--unshare-net` unless network is explicitly allowed); installs a
seccomp-BPF filter that blocks mount/namespace/module/kernel-key/ptrace-style
syscalls (with `clone3` returning `ENOSYS` so thread creation falls back); and
applies cgroup v2 `pids.max`/`memory.max` caps (with `memory.swap.max=0`) when
the host exposes a writable hierarchy (`DIRGHA_SANDBOX_CGROUP_ROOT` can point
at a delegated subtree). A shell trampoline moves the process into the capped
cgroup synchronously before `exec`ing bwrap, so every descendant inherits the
caps without a post-spawn race. When bwrap is missing or namespaces are
disabled, availability probes report an honest unavailable reason.

The runner reads `--sandbox-mode` / `DIRGHA_SANDBOX_MODE` (default `off`) and
`DIRGHA_SANDBOX_NETWORK`. When enabled, relay and routine command runs execute
through the bwrap adapter with a clean environment (ambient runner tokens and
API keys are not passed; explicit executor `env` entries remain), and a
non-zero exit, timeout, abort or unavailable adapter is reported as a failed
run rather than retried unsandboxed.

### Red-team verification (DI9)

The sandbox red-team suite lives at
`src/safety/sandbox/__tests__/sandbox-redteam.test.ts` and runs with:

```sh
npx vitest run src/safety/sandbox/__tests__ --config vitest.offline.config.ts
```

Where bubblewrap and working namespaces are available, it exercises the real
bwrap tier and proves: host filesystem reads/writes outside the writable
workdir fail (`/etc/passwd`, `/root`, host temp sentinel, ephemeral root);
network exfiltration fails by default (metadata `169.254.169.254`, an external
host, and a host loopback listener); `/sys` is absent and `/proc` exposes only
the sandbox PID namespace; ambient host secrets and files outside the workdir
do not appear in the environment, `/proc/self/environ` or output; seccomp
blocks `unshare`, `mount` and `chroot` with `EPERM`; a bounded fork storm is
capped by cgroup `pids.max` and a 128 MiB allocation is killed under
`memory.max=48 MiB`; payload exit, timeout and abort leave no orphan
processes; and unknown adapters/tiers plus unavailable strict tiers fail
closed without spawning. When bwrap, namespaces, cgroup v2 or python3 are
unavailable the relevant real-process cases skip with the honest reason in the
test name instead of silently passing. A machine-readable snapshot from the
2026-12-19 host run is in `docs/security/sandbox-redteam-report.json`.

**Per-tier guarantees and limits.**

- `bwrap` (Linux): process-level isolation sharing the host kernel — **not**
  VM/microVM-grade and not safe for hostile multi-tenant code on its own.
  The read-only runtime paths (`/usr`, `/bin`, `/lib`, `/lib64`, minimal
  `/etc`) are still visible; `/tmp` is a private ephemeral writable tmpfs;
  `/proc` is a fresh PID-namespace view, not a full sysctl boundary; seccomp
  is a default-allow blocklist rather than a complete syscall allowlist; pids
  and memory caps depend on a writable cgroup v2 hierarchy and are reported
  `false` honestly when absent. The egress allowlist policy layer is
  implemented and reported, but bwrap does not filter by destination: an
  allowlist request narrows to the existing all-or-nothing network deny and
  reports `not-enforced`. There is no egress proxy, no per-session secret
  broker, and no filesystem/memory snapshot or restore.
- `seatbelt` (macOS): process-level profile with FS/network rules; pids/memory
  caps and seccomp are not provided, and this tier is not exercised by the
  Linux red-team run.
- `landlock-stub` and `windows-unavailable`: report unavailable and refuse
  execution; no containment is claimed.
- A VM/microVM tier is not implemented in this build; any VM-tier evidence is
  tracked separately and must not be inferred from the bwrap results above.

**Limits.** bwrap and Seatbelt are process-level isolation sharing the host
kernel; they are not a VM/microVM boundary and are not marketed as safe for
hostile multi-tenant code. `landlock-stub` and `windows-unavailable` report
unavailable rather than claiming containment. The egress allowlist policy layer
is implemented and reported per tier; OS-level per-destination enforcement is
planned and not claimed. There is no egress proxy, no per-session secret
broker, no filesystem/memory snapshot or restore, and no microVM tier yet;
those remain separate work.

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
modes. Reads remain allowed per policy. MCP-bridged tools are classified
conservatively from their names (`classifyToolNameAction` in
`src/safety/tool-classification.ts`): read-like names are reads, write/delete/
exec/network-like names map to those actions, and unknown names fall back to
`exec`, so write-like and unknown MCP tools are blocked in read-only modes while
read-only MCP tools remain allowed.

Every executor permission decision appends one redacted, length-capped JSONL
entry (`kind: "permission_decision"`) to `~/.dirgha/audit/events.jsonl` via the
strict audit writer, including tool, action, resource, decision, resolution
(`policy`, `plan_mode`, `hard_deny`, `prompt`, `auto_accept`, `yolo`), matching
rule ids, mode, approval mode, sandbox policy, and writable roots. If the audit
append fails on an allow/ask decision the executor fails closed
(`audit_unavailable`); a deny stays deny.

When `createToolExecutor` is given a Guard `guardLog` (or its explicit
`permission` engine was constructed with one), `execute` awaits the permission
engine's async `enforceCall`/`enforceCheck` (or bridges a synchronous
`PermissionEngine` itself) so each executed call — builtin or MCP-bridged —
appends exactly one hash-chained Guard decision-log record, with a signed
`guard.decision` receipt when the log has a signer, plus its
permission-decision audit entry. Default product entry points (`dirgha`,
`run`, `ask`, `verify`, `resume`, Ink TUI, ACP, daemon) create that log with
`createDefaultGuardDecisionLog()` at `DIRGHA_GUARD_LOG` or
`~/.dirgha/audit/guard-decisions.jsonl`; with a local Dirgha ID key
(`DIRGHA_IDENTITY_DIR` or `~/.dirgha/identity`) records are signed, without
one they are unsigned, and malformed identity state or an invalid existing log
fails closed. Log or signing failures fail closed with `guard.audit_unavailable`.
The MCP bridge itself performs no permission check and ignores its
`ToolContext`; enforcement happens at the executor before the MCP handler is
called. See `docs/GUARD.md` §4–§6.

Approval prompts unify on `approve_once` / `approve_session` / `deny_once` /
`deny_always`. `approve_once` is never cached, `approve_session` is in-memory
session-only, deny wins over any later session allow, and timeout, abort, EOF,
or unrecognised input resolves deny. The Ink prompt defaults to deny (Enter and
Escape deny) and the Ink bus bounds pending prompts with a timeout.
