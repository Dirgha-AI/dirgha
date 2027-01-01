# Host execution and offline evidence

The smallest end-to-end slice of Dirgha remote execution: one host, one verb, one receipt chain a
third party can check with the daemon switched off.

This is a **loopback** host. `dirgha-hostd` binds `127.0.0.1` and nothing else, and the kernel
reaches it over plain TCP on that address. There is no remote transport in this slice, and none is
implied by the types.

## Where each piece sits

| File | Sits beside | Role |
|---|---|---|
| `crates/dirgha-core/src/host.rs` | `crates/dirgha-core/src/lib.rs` (`pub mod host`) | Host object, action envelope, observation, receipt, chain verification. No I/O beyond reading a ledger. |
| `crates/dirgha-hostd/` | `crates/dirgha-cluster`, `crates/native-host` | New binary crate: the Action Execution Server for one host. |
| `src/tools/host-exec.ts` | `src/tools/shell.ts`, `src/tools/agent-server.ts`, registered in `src/tools/index.ts` `builtInTools` | The `host_exec` kernel tool. Runs nothing locally. |
| `crates/native-host/src/main.rs` | existing `dirgha-native-host` subcommands | `dirgha evidence verify` — the offline verifier. |
| `bin/dirgha.mjs` | `V2_KERNEL_VERBS` | Routes `dirgha evidence ...` to the native binary. |

Nothing here duplicates `src/daemon`, `src/acp`, or `app_server`: those are the in-process agent
surfaces, and this slice is the out-of-process action target they can eventually drive.

## The contract

Dirgha did not invent this protocol. It is the action/observation shape a prior open-source agent-runtime proved in
production, adapted and attributed:

- **Action** — the runtime's client sends `{"action": "run", "args": {"command": ...}}` to an
  Action Execution Server co-located with the target
  (`openhands/runtime/client/runtime.py`,
  `openhands/runtime/impl/action_execution/action_execution_client.py`).
- **Observation** — the server answers over REST with the command's output, exit status and
  metadata.

Dirgha keeps that split and adds three things that runtime leaves to the transport:

1. **A signature on the envelope.** `ActionEnvelope` covers the action id, target host id, verb,
   command, timeout and issue time with Ed25519. `hostd` refuses to run anything signed by a key
   its manifest did not register.
2. **A receipt per action.** Every executed action appends a `Receipt` to a BLAKE3 hash-chained
   JSONL ledger before the observation is returned.
3. **A declared containment tier.** Every observation and every receipt states the tier the
   command ran at. Today the only value is `none`, and it is written down rather than implied,
   because an unstated tier is indistinguishable from an enforced one.

### Wire shape

| Direction | Message | Transport |
|---|---|---|
| kernel → host | `POST /v1/action` with an `ActionEnvelope` JSON body | HTTP/1.1 over loopback TCP |
| host → kernel | `200` + `Observation` JSON, or `4xx`/`500` + `{"error": ...}` | same connection, `Connection: close` |
| anyone → host | `GET /v1/host` → the registered `Host` object | same |

Status codes are deliberate: `400` unparsable envelope, `403` signature or host-id mismatch,
`409` verb not advertised, `500` execution or receipt-append failure. No error path returns an
observation, so a caller cannot mistake a refusal for a result.

### Two keys, on purpose

| Key | Owner | Where it lives | Signs |
|---|---|---|---|
| **K1** — host identity | the host (`hostd init`) | `host.key.sealed`, DPAPI-wrapped in the current Windows user's scope | receipts |
| **K2** — operator credential | the caller (`hostd init` seeds it, the kernel uses it) | `client.key`, hex, `0600` | action envelopes |

K1 never leaves the host in the clear. `hostd` unseals it only to sign a receipt, and the
manifest publishes only its public half (`host.pub`), which is what
`dirgha-hostd verify-ledger --pubkey` takes. The manifest lists the K2 keys the host will accept
(`authorized_signer_public_keys`); today exactly one.

**What DPAPI gives, and what it does not.** It encrypts K1 to the current Windows user account, so
a copied state directory, another user on the box, or an offline image cannot read it. It does not
protect against code running as the same user — a same-user process can unseal it by design, which
is exactly the boundary this slice's trust model assumes. Off Windows no keystore binding exists
yet: the daemon refuses to create a key unless `DIRGHA_HOSTD_ALLOW_PLAINTEXT_KEY=1` is set, and
the manifest then records `key_sealing: "plaintext-file"` so the weaker posture is declared in the
artifact instead of assumed.

### The `Host` object

```json
{
  "schema": "dirgha.host/v1",
  "id": "host-<16 hex of blake3(public key)>",
  "public_key_hex": "<K1 public key>",
  "capabilities": ["run"],
  "manifest_path": "<state dir>/host.json"
}
```

`capabilities` is the set of verbs the host advertises. This slice advertises exactly one.

### The receipt

```json
{
  "schema": "dirgha.host.receipt/v1",
  "seq": 0,
  "host_id": "host-…",
  "action_id": "<16 random bytes, hex>",
  "verb": "run",
  "containment": "none",
  "command_digest": "<blake3 of the exact command string>",
  "exit_code": 0,
  "stdout_digest": "<blake3>",
  "stderr_digest": "<blake3>",
  "timed_out": false,
  "duration_ms": 12,
  "completed_at_unix": 1764300000,
  "prev_hash": "<previous entry_hash, or 64 zeros at seq 0>",
  "entry_hash": "<blake3 of the canonical field string>",
  "ed25519_pubkey_hex": "…",
  "ed25519_sig_hex": "…"
}
```

The command itself is not stored, only its digest, so a receipt can be handed to a third party
without leaking arguments (tokens, internal paths). The trade-off is that a receipt proves what
happened to output, not which command produced it; an auditor holding the command can confirm the
digest, and one without it can still verify the chain and every signature.

`entry_hash` covers a newline-joined canonical field string, not the JSON, so field order or
whitespace in the file cannot change the meaning of a hash. `containment` is inside that string,
so an edited tier breaks verification like any other tampering.

## Commands

```bash
# 1. Register the host (once). Prints the manifest.
dirgha-hostd init --state <dir> --port 7420

# 2. Run the daemon. Loopback only.
dirgha-hostd serve --state <dir>

# 3. Act on it from the kernel: the `host_exec` tool in any session, or directly:
node -e "import('./dist/tools/host-exec.js').then(async m => console.log(await m.hostExecTool.execute({command:'echo hi'}, {cwd:process.cwd(),env:{},sessionId:'demo',signal:new AbortController().signal,sandbox:null,sandboxMode:'off'})))"

# 4. Verify the evidence with the daemon stopped.
dirgha-hostd verify-ledger --ledger <dir>/ledger.jsonl --pubkey <dir>/host.pub
```

`host_exec` accepts `command`, `timeout_ms` (default 30 000, clamped to 1–600 000) and
`manifest_path` (default `$DIRGHA_HOSTD_MANIFEST`, else `~/.dirgha/hostd/manifest.json`). It
returns the observation, the receipt, the containment tier, and the exact `dirgha-hostd verify-ledger`
line that checks it offline.

`dirgha-hostd verify-ledger` exits `0` only when the sequence is unbroken from `seq 0`, every
`prev_hash` is the previous `entry_hash`, every recomputed hash matches, and every signature was
made by the supplied public key. Any break exits `1` with `dirgha-hostd: ledger verification failed: …` on stderr.
It reads two files and opens no socket.

The same check is available as `dirgha_hostd::verify_ledger_file` and
`dirgha_core::host::verify_receipt_chain` for embedding.

## Invariants and where they are tested

| Invariant | Test |
|---|---|
| A verb whose signature does not verify never executes, and leaves no receipt | `crates/dirgha-hostd`: `a_verb_whose_signature_does_not_verify_never_executes` |
| A receipt names the host it happened on | `observation_names_the_host_and_its_receipt_verifies` |
| Tampering with any entry makes verification fail | `tampering_with_any_entry_breaks_offline_verification`, plus `crates/dirgha-core`: `chain_of_two_verifies_and_one_byte_breaks_it`, `receipts_record_the_containment_tier` |
| A failed append fails the run — no silent success | `a_failed_append_fails_the_run` |
| K1 is sealed and never sits in plaintext | `the_host_identity_key_is_sealed_and_never_left_in_plaintext` |
| The kernel returns a verified observation, not a local execution | `src/tools/__tests__/host-exec.test.ts` |

### SAL-212

`src/audit/writer.ts` swallowed every append failure, so a run could claim an audit trail it never
wrote. This slice does not use that writer: the ledger path is Rust, and `append_receipt`
propagates read, open, write and `fsync` failures, refusing the action with `500
RECEIPT_APPEND_FAILED` instead of answering. A new `appendAuditStrict` export gives the
TypeScript side the same option behind an explicit call, without changing the behaviour of
existing callers.

## Remote SSH adapter (connected devices)

The loopback `dirgha-hostd` path above is unchanged: `hostd` still binds `127.0.0.1` only and
speaks the signed envelope/receipt contract. Remote device execution for the durable runner is a
separate transport adapter in `packages/control-plane/src/runner/transport.ts`:

- **Adapter interface.** `HostTransport.run({ target, command, stdin, timeoutMs, maxOutputChars,
  signal })` returns a bounded `RemoteCommandResult` (`status`, `stdout`, `stderr`, `timedOut`,
  `truncated`, `durationMs`, optional `errorClass`).
- **SSH implementation.** `SshTransport` spawns the local OpenSSH client with `shell: false`,
  bypasses the user's `ssh_config` (`-F /dev/null` or `NUL`), forces `BatchMode=yes`,
  `PasswordAuthentication=no`, `KbdInteractiveAuthentication=no`,
  `PreferredAuthentications=publickey`, `StrictHostKeyChecking=yes` (or explicit `accept-new`),
  `ForwardAgent=no`, `ClearAllForwardings=yes` and `PermitLocalCommand=no`. Optional identity file
  and known-hosts paths are passed as `-i` / `UserKnownHostsFile=` references only; key material
  is never read or stored. Output is bounded, and timeout/abort terminate the child (`SIGTERM`
  then `SIGKILL`).
- **Policy.** `checkRemoteCommand` enforces an optional first-token allowlist, deny patterns and
  a maximum command length before spawning.
- **Honest unavailable state.** A missing `ssh` binary returns `errorClass: "ssh_unavailable"`;
  `RemoteCommandExecutor` maps it to `transport_unavailable` (non-retryable) instead of
  pretending a run happened.
- **Runner dispatch.** `--executor remote` (with `--remote-host`, `--remote-port`,
  `--remote-user`, `--remote-identity-file`, `--remote-proxy-jump`, `--remote-command`,
  `--remote-allow`, `--ssh-binary`) builds `RemoteCommandExecutor`; the prompt is sent on stdin.
  The tests drive a fake `ssh` binary in-repo as a loopback pair.

Remote relay artifact retrieval, remote host-key onboarding UI, and key rotation are not part of
this slice.

## Deliberately absent

- **No mesh.** One host, one loopback address, one connection. No discovery, peer registry, NAT
  traversal or cluster transport; `crates/dirgha-cluster` and `src/cluster` are untouched.
- **No fleet scheduler.** `hostd` serves one action at a time, synchronously. No queue, no retries,
  no placement decision, no concurrency. `src/fleet` is untouched.
- **No key rotation and no revocation.** K1 and K2 have no rotation path and no expiry, and the
  manifest's authorized-signer list has no revocation record. Adding a second K2 today means
  editing the manifest by hand and restarting the daemon.
- **No remote host in `hostd`.** Any address other than `127.0.0.1` would need TLS and real
  remote authentication; `hostd` does not serve remote addresses. Remote runner execution uses
  the separate SSH adapter described above and does not weaken the loopback daemon.
- **No containment.** `containment: "none"` is the truth: the command runs as the daemon's user,
  with the daemon's privileges, no sandbox, no cgroup, no allowlist. The field exists so that a
  buyer can see that, and so a future tier cannot appear silently.
- **No output caps.** stdout and stderr are read whole.
- **No process-tree teardown.** On timeout the direct child is killed; grandchildren it started may
  survive (`taskkill /T` and process groups are not used).
- **No UI.** No cockpit surface, no receipt viewer, no deploy path.

## Per-host segments and anchors

One host's receipts form a chain. A **segment head** summarises that chain for one host and one
sequence number as `(host_id, segment_seq, entry_count, head_hash)`, signed by K1 — with the host id
inside the signed bytes, so a head cannot be relabelled as another host's without that host's key.
`dirgha-hostd head --state <dir> --segment 0` seals one offline.

An **anchor** is the ordered list of heads an orchestrator accepted plus a root digest over them
(`crates/dirgha-core/src/segment.rs`). A run verifies only when the anchor's root covers its heads,
every head verifies under the key registered for the host it names, every anchored segment is
present and names that host, each segment's entry count equals the anchored count, each segment
reproduces its anchored head hash, and every receipt chain verifies. Nothing is signed on a host's
behalf: a head is sealed only with that host's own key.

```bash
dirgha-hostd head --state <dir-a> --segment 0 > head-a.json
dirgha-hostd anchor --head head-a.json --head head-b.json > anchor.json

dirgha evidence verify --anchor anchor.json \
  --segment host-a:0:<dir-a>/ledger.jsonl \
  --segment host-b:0:<dir-b>/ledger.jsonl \
  --pubkey host-a:<dir-a>/host.pub \
  --pubkey host-b:<dir-b>/host.pub
```

Exit `0` only on a complete, anchored run. A missing segment exits `2` with
`"missing_host": "<host id>"`; a reordered anchor fails on the root before any segment is read; a
segment whose entry count disagrees with its anchor fails with `ANCHOR_COUNT_MISMATCH` even when the
head hash matches a truncated prefix.

What a compromised host still cannot do: it cannot produce a segment that verifies under another
host's identity, because the head signature covers the host id and the receipt hashes cover the
receipt's own host id; and it cannot drop its own honest entries without the loss being visible,
because the anchor pins the entry count and head hash of every segment it committed to, so the run
verifies as incomplete and names the host rather than passing quietly.
