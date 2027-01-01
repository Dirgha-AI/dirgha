# Dial-out transport and the opaque relay

<!-- evidence: crates/dirgha-relay/tests/opaque.rs crates/dirgha-channel/tests/session.rs -->

Increment 2 of Dirgha host execution. [host-exec.md](host-exec.md) covered one host reached over
loopback. This document covers the transport that makes a host reachable across a network without
opening a port on it: the host dials out, one encrypted channel carries actions and observations,
and the relay in the middle holds no key and copies bytes.

Nothing here changes the action contract, the receipt format or the gate. The transport is a new
layer underneath an unchanged verb.

## The problem this closes

The loopback slice proves the receipt chain but cannot leave the machine: a host behind a home
router, a factory VLAN or a customer's NAT has no address the orchestrator can dial, and asking
the customer to forward a port is both a firewall change and a permanent inbound attack surface on
the machine Dirgha is meant to protect.

The transport inverts that. The host holds one outbound TCP connection open; there is no listener,
so there is nothing to scan, nothing to expose, and no inbound rule to write. The relay is the only
public endpoint, and it is a splicer with no key material, so compromising it yields ciphertext.

## Component and licence check

Checked 28 November 2026, from each project's own repository.

| Component | Version | Licence | Verified at |
|---|---|---|---|
| `snow` — Noise Protocol Framework in Rust | 0.10.3, vendored minimal fork at `vendor/snow` (upstream commit `5916408bb44b1039dcaeb40cea08fd56fc0265b7`) | Apache-2.0 OR MIT (`LICENSE-APACHE` and `LICENSE-MIT` both present) | <https://github.com/mcginty/snow> — `Cargo.toml` `license = "Apache-2.0 OR MIT"`; fork diff and rebase policy in `vendor/snow/FORK.md` |
| `ml-kem` — RustCrypto ML-KEM (FIPS 203) | `=0.2.3`, resolved by the snow fork | Apache-2.0 OR MIT | crates.io, pinned in `Cargo.lock`; used only through the fork's `KemChoice::MlKem768` |
| `curve25519-dalek`, `chacha20poly1305`, `blake2` (via snow) | resolved by `Cargo.lock` | BSD-3-Clause / Apache-2.0 / MIT respectively | crates.io metadata through `Cargo.lock`; not vendored, not modified |

Sourcing decision: **build** the channel, **refer to** the Noise specification for the pattern, and
**integrate** `snow` for the protocol rather than hand-writing it. Only the entropy provider is
ours (`dirgha-core::fill_os_random_bytes` through a `CryptoResolver`), because snow's default RNG
backend needs a C toolchain on windows-gnu and this project does not require one.

Two snow features are deliberately off, and this is the kind of thing that deserves a paragraph
rather than a footnote: `std` because it enables the optional `ring` dependency implicitly through
`ring/std`, and `use-getrandom` because its windows-gnu backend shells out to `dlltool`. Both make
a Rust build depend on C tooling that a Dirgha build machine does not otherwise need.

## Why Noise and not TLS

Both were allowed. Noise wins on the thing this channel actually needs: an identity a human can
compare.

- **The compared value is the authenticated value.** Under `XX` each side transmits a static
  X25519 public key inside the handshake plus a post-quantum ML-DSA-65 static key proven by an
  authentication leg, and the fingerprint is a BLAKE3 hash over both halves. The digits on the
  host operator's screen and the digits on the orchestrator's screen are the same object the
  handshake proves possession of. With TLS the comparable value is a certificate
  fingerprint, and the chain of trust is a certificate that has to be generated, named, dated and
  verified — machinery that adds risk without adding assurance when the trust decision is a human
  reading a fingerprint out loud.
- **No CA, no hostname, no expiry.** A self-issued certificate has none of those properties
  either, at which point the only remaining work rustls does for us is record framing.
- **Both directions are authenticated.** `XX` hides each static key from a passive observer and
  reveals it only to the peer, and the handshake hash binds both keys plus every prior message, so
  a spliced or substituted connection fails rather than silently succeeding.
- **Forward secrecy by default.** Every session generates fresh ephemeral keys; recording the
  ciphertext today and stealing a static key later does not decrypt it.

TLS via `rustls` would also have pulled `ring` or `aws-lc-rs`, both of which need a C compiler.

## Wire

```
host ──TCP connect──▶ relay ──TCP connect──◀ orchestrator
      DIRGHA-RELAY/2 <slot> host        DIRGHA-RELAY/2 <slot> orchestrator
      └───── Noise XXhfs (3 messages) + ML-DSA auth (1 each) ─────┘
      └────────────── Noise transport messages ───────────┘
```

1. **Rendezvous.** Each side sends one line in the clear: `DIRGHA-RELAY/2 <slot> <host|orchestrator>`.
   The slot is a 32-byte routing token agreed at provisioning. The relay pairs the two connections
   with the same slot and splices them. This line is the only thing the relay parses. A version-1
   (`DIRGHA-RELAY/1`) peer is refused at the preamble, never offered a classical fallback.
2. **Handshake.** `Noise_XXhfs_25519+MlKem768_ChaChaPoly_BLAKE2s`, the host as initiator (it
   dialled, so it speaks first). Three messages, no payloads; on completion each side holds the
   peer's static X25519 public key and a shared secret that depends on both X25519 and ML-KEM-768,
   mixed into the Noise chaining key through `mix_key` (BLAKE2s). Then one ML-DSA-65 authentication
   message per side, inside the Noise transport, proves possession of the static ML-DSA key over
   the handshake transcript (see *Post-quantum handshake* below).
3. **Pairing gate.** The host compares the peer fingerprint before it reads a single frame. See
   below.
4. **Frames.** `Hello` from the host, then `Action` in and `Observation` or `Error` out. A frame is
   one byte of kind plus a body, carried inside Noise transport messages and chunked to fit them,
   so a 300 KiB observation crosses on many messages and reassembles identically. The loopback
   server's action path is the same function (`dirgha_hostd::run_action`), so both transports accept
   exactly the same envelopes and refuse in the same words.

Refusals are frames, never silence: `UNPAIRED`, `PAIRING_MISMATCH`, and the action codes the
loopback server already returns (`ACTION_INVALID`, `SIGNATURE_MISMATCH`, `VERB_NOT_SUPPORTED`,
`RECEIPT_APPEND_FAILED`).

## Pairing

The fingerprint is `BLAKE3(label || x25519_static_public_key || ml-dsa-65_static_public_key)`
truncated to 32 hex characters, shown in four groups of eight, e.g.
`9f3a1c42-77b0d9e5-1a4c8b20-5e6f7a01`. Both halves of the hybrid identity are covered, so a
paired fingerprint pins the classical and the post-quantum static key together.

Two flows, deliberately separate:

```bash
# 1. The host prints the value its operator reads out loud. No connection needed.
dirgha-hostd fingerprint --state <dir>

# 2. The orchestrator's operator reads its own value back. The host records it.
dirgha-hostd pair --state <dir> --fingerprint 9f3a1c42-77b0d9e5-1a4c8b20-5e6f7a01

# 3. Or accept an unknown orchestrator on first contact, knowing the record is now pinned.
dirgha-hostd connect --state <dir> --relay <host:port> --slot <hex> --pair
```

A connection is refused when **no** record exists and `--pair` was not given (`UNPAIRED`), and
refused when a record exists but the peer presents a different key (`PAIRING_MISMATCH`). A mismatch
prints both fingerprints and closes; it never asks whether to continue, because a prompt in the
path of a key mismatch is a prompt that gets answered yes. `--expect <fingerprint>` adds a third
check for operators who would rather not persist the record at all.

One orchestrator per host in this slice. A second pairing overwrites the record explicitly; a
different peer is never a silent replacement.

## Keys: three, and they are not interchangeable

| Key | Owner | Signs or proves | Never leaves |
|---|---|---|---|
| **Channel key** (X25519 + ML-DSA-65) | the host and the orchestrator, one each | that this is the host/orchestrator the human paired | the process; sealed at rest with the same DPAPI wrapper as K1 |
| **K1** (Ed25519) — host identity | the host | receipts | the host; DPAPI-sealed, only the public half is published |
| **K2** (Ed25519) — operator credential | the orchestrator | action envelopes | the orchestrator's state directory |

The channel authenticates the *transport*; the gate's grant authorises the *action*; K2 signs the
envelope that the host verifies. None substitutes for another: a relay that completes a handshake
with the host still cannot produce a signed envelope, and a stolen envelope signature still has to
pass a `HostPolicy` rule and a single-use grant before anything is dispatched. The tests assert the
three values are distinct, not merely that three fields exist.

## Post-quantum handshake

One compiled-in suite, no dual-suite window, no fallback:

```
Noise_XXhfs_25519+MlKem768_ChaChaPoly_BLAKE2s
```

- **Confidentiality (hybrid):** the initiator adds an ephemeral ML-KEM-768 encapsulation key to
  message 1 and the responder returns an ML-KEM-768 ciphertext in message 2. Both the X25519 and
  the ML-KEM-768 shared secrets enter the Noise chaining key through snow's `mix_key`, so breaking
  a session needs both X25519 and ML-KEM-768 broken. Ephemeral KEM state is never persisted.
- **Authentication (hybrid):** each side's static channel key is an X25519 keypair **and** an
  ML-DSA-65 keypair. After the Noise handshake, each side sends its ML-DSA-65 public key and a
  signature over `auth-label || role || handshake_hash || initiator_static || responder_static ||
  signer_pq_public` as the first Noise transport message. Verification is fail-closed: a bad or
  missing signature closes the connection before any frame is read.
- **Wire sizes (measured in `crates/dirgha-channel/tests/hybrid.rs`):** msg1 1216 B (`e` 32 +
  `e1` 1184), msg2 1200 B, msg3 64 B, then 5277 B per side for the ML-DSA-65 public key (1952 B) +
  signature (3309 B) + AEAD tag. The relay's 8 KiB pump carries these without a size assumption.
- **Hard cutover:** the relay preamble is `DIRGHA-RELAY/2`, a classical-only peer is refused at
  the handshake, and a classical (32-byte) channel key file is refused at load — a host must issue
  and re-pair a hybrid channel key.
- **Open:** no third-party cryptographic review of the `ml-kem` / `fips204` paths yet, and the
  channel's own implementation has only the unit and end-to-end tests listed below.

## Threat model

**What the channel protects, and from whom.**

| Adversary | Capability | Result |
|---|---|---|
| Passive observer on the relay, or on any hop | sees the slot line and the Noise ciphertext | learns the *sizes* of frames and their *timing*, and which slots are active. No verb, no command, no output, no host id, no fingerprints. |
| The relay operator, fully compromised | can splice the wrong peers, drop, delay or replay within a connection | cannot read or forge: `XXhfs` authenticates both X25519 statics and the ML-DSA-65 signatures authenticate both post-quantum statics against fingerprints the humans compared, and every transport message is AEAD-sealed under keys only the two ends derived. A splice produces a handshake or signature failure or a mismatched fingerprint, not a silent success. Replay across connections fails because every session has fresh keys. |
| Host-side disk thief, offline | copies the state directory | reads the sealed channel key and sealed K1 only as DPAPI blobs scoped to that Windows user. |
| Same-user process on the host | runs as the host's user | can unseal K1 and the channel key. This is the boundary the whole slice assumes and states, not a gap. |

Sizes and timing are real metadata and are not hidden: a relay sees that a 4 KiB action went out
and a 40 KiB observation came back. Padding is not implemented.

**What the relay is, structurally.** `dirgha-relay` has no key parameter, no handshake code, no
frame parser, and no dependency on `dirgha-channel`. It reads one preamble line per connection,
pairs by slot, and copies bytes between two sockets with an 8 KiB buffer. Its counters are counts.
Its log lines name the slot prefix and the peer addresses and nothing else. That is the whole
interface, which is why "the relay cannot read a payload" is a property of its shape rather than a
claim about its discipline.

## Invariants and where they are tested

| Invariant | Test | Where |
|---|---|---|
| The host opens no inbound listener in dial-out mode | `hostd_opens_no_inbound_listener` | `crates/dirgha-hostd/tests/dialout.rs` |
| An action crosses gate → relay → host and its receipt verifies offline afterwards | `action_over_dialout_channel_verifies_offline` | same |
| The relay cannot read a payload | `relay_cannot_read_a_payload` | `crates/dirgha-relay/tests/opaque.rs` |
| An unpaired host refuses at the channel, before any parsing | `unpaired_host_cannot_submit_an_action` | `crates/dirgha-hostd/tests/dialout.rs` |
| A fingerprint mismatch prints both values and fails rather than prompting | `pairing_mismatch_prints_both_fingerprints_and_fails` | same |

The listener test proves its own instrument first: it binds a listener it owns and asserts the
enumeration sees it (netstat on Windows, lsof elsewhere), then asserts the daemon's set is empty
across three samples. An empty result from a blind enumerator would otherwise pass silently.

## Commands

```bash
# Relay (loopback for the demo; a deployed relay is a later increment)
dirgha-relay --listen 127.0.0.1:7430

# Host, once: identity, channel key, then the pairing record
dirgha-hostd init --state <dir>
dirgha-hostd fingerprint --state <dir>
dirgha-hostd pair --state <dir> --fingerprint <orchestrator fingerprint>

# Host, dial-out. Opens no listening socket.
dirgha-hostd connect --state <dir> --relay 127.0.0.1:7430 --slot <64 hex>

# Verify the receipt after both processes stop
dirgha-hostd verify-ledger --ledger <dir>/ledger.jsonl --pubkey <dir>/host.pub
```

## What a remote host still cannot do

- **No relay deployment.** The relay is a process on loopback for the demo. TLS termination at the
  edge, relay authentication, multi-tenant slots and a hosted deployment are the next increment.
- **No reconnect or queueing.** If the connection drops, the daemon exits; the operator restarts
  it. There is no backoff, no session resumption, no action queue and no at-least-once delivery.
  An orchestrator that sends an action into a dead connection learns nothing was executed only
  because no observation arrives.
- **No key rotation or revocation.** Channel keys, K1 and K2 have no rotation path. Revoking a host
  means deleting its pairing record and its manifest entry by hand.
- **No concurrency.** One action at a time on one connection, as in the loopback slice.
- **No padding.** Frame sizes are visible to the relay.
- **No containment, no output caps, no process-tree teardown.** Unchanged from
  [host-exec.md](host-exec.md#deliberately-absent); the transport did not touch the execution
  boundary.
- **No mesh, no discovery, no NAT hole-punching, no UI.** Out of scope for this increment, and no
  type here implies them.
- **No proof of the orchestrator to the host beyond the fingerprint.** A host accepts any peer that
  holds the paired key and presents a validly signed action; it does not evaluate policy. The gate
  remains the only policy point.
