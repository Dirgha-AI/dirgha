# PQC key-exchange assessment: ML-KEM / hybrid for `dirgha-channel` and the cluster transport (T-292)

**Status:** assessment; superseded where it describes the channel's current state by
`docs/PQC-HYBRID-KEM-PLAN.md` §7 — on 2026-12-30 the channel shipped option B: the minimal
snow fork with `KemChoice::MlKem768`, the `Noise_XXhfs_25519+MlKem768_ChaChaPoly_BLAKE2s`
suite, `DIRGHA-RELAY/2`, and an ML-DSA-65 authentication leg on the hybrid static channel
keys. The assessment's reasoning and the cluster-transport gap (§6) remain as written.
**Scope:** PQC 4/4, following T-290 (explicit signed `alg` dispatch) and T-291 (ML-DSA
signatures via `fips204` 0.5.0, decision record in `crates/dirgha-core/src/ml_dsa.rs`).
**Written against:** worktree `integ-dirgha`, branch `integ/ef-2026-12-07`, HEAD `ca37685`;
`snow` 0.10.2 as resolved in `Cargo.lock`. Line references are to that tree unless marked
"snow 0.10.2 source".

## TL;DR recommendation

Add ML-KEM as a **hybrid, ephemeral** key exchange inside Noise `XX` (the snow "HFS"
construction: X25519 **and** ML-KEM-768 both feed the session keys), keeping the X25519
static keys, fingerprints, pairing files and trust files exactly as they are. Do **not**
force this in one round: snow 0.10.2 has the HFS machinery but only a Kyber1024 choice
backed by unmaintained crates, so shipping ML-KEM-768 today means either a minimal snow
fork or waiting for upstream to add an ML-KEM `KemChoice`. That choice — fork now vs wait,
plus accepting that hybrid KEM gives post-quantum *confidentiality* but not post-quantum
*authentication* — is a decision gate for Salik (§10), not an implementation detail.

The cluster transport is a different problem: it has **no encryption at all today**, so
there is no key exchange to hybridize. ML-KEM work there is blocked on an encrypted
transport existing first (§6).

---

## 1. What exists today

### 1.1 `dirgha-channel` — Noise XX, X25519 only

| Fact | Evidence |
|---|---|
| One compiled-in suite: `Noise_XX_25519_ChaChaPoly_BLAKE2s` ("The one handshake suite this channel speaks") | `crates/dirgha-channel/src/noise.rs:10-11`, parsed at `noise.rs:391-395` |
| Pattern is **XX**: initiator sends `e`; responder sends `e, ee, s, es`; initiator sends `s, se`. Both statics are transmitted inside the handshake, hidden from passive observers | `noise.rs:107-176` (`HostHandshake::perform` write/read/write; `OrchestratorHandshake::perform` read/write/read); rationale in `src/lib.rs:7-11` |
| DH is **25519 (X25519)** for every `ee`/`es`/`se` operation; hash BLAKE2s, cipher ChaChaPoly (AEAD) | `Cargo.toml:26-31` (`snow` 0.10, `default-features = false`, features `default-resolver`, `use-curve25519`, `use-chacha20poly1305`, `use-blake2`) |
| Handshake payloads are empty; no prologue is set and no PSK is used | `noise.rs:119,125,162` (`write_message(&[], …)`); no `.prologue()`/`.psk()` call in the crate |
| Static keypair is 32-byte X25519 halves (`from_parts` refuses any other length); fingerprint is BLAKE3 of the static public key, first 32 hex chars in four dashed groups of eight | `noise.rs:45-49, 65-70` |
| Entropy comes from `dirgha-core::fill_os_random_bytes` via a custom `CryptoResolver`/`FallbackResolver`; `std` and `use-getrandom` snow features are deliberately off (C toolchain / `dlltool` on windows-gnu) | `noise.rs:355-389`; `Cargo.toml:19-25` |
| After the handshake, frames travel as Noise transport messages with a 2-byte chunk header, reassembled under an 8 MiB cap; wire messages are u32-BE length-prefixed, max 65 535 bytes | `noise.rs:12-15, 224-252, 310-422`; `src/frame.rs:4` |
| Session layer on top: one `SessionHello` frame each way inside the Noise session, 16-byte random session ids, in-memory `ReplayGuard` (bounded 64 sessions / 1024 actions per session) | `src/session.rs:22-30, 96-167, 200-246` |
| Locked dependency resolves to **snow 0.10.2** with `blake2`, `chacha20poly1305`, `curve25519-dalek`, `subtle` | `Cargo.lock:831-841` |

Consequences that matter for PQC planning:

- **Forward secrecy is classical only.** Fresh ephemeral X25519 keys per handshake means a
  stolen static key later does not decrypt recordings — but a future cryptographically
  relevant quantum computer (CRQC) breaks the X25519 ephemeral exchanges themselves, so
  *recorded ciphertext becomes decryptable*. That is the harvest-now-decrypt-later (HNDL)
  exposure on every host↔orchestrator connection, including through the relay.
- **Authentication is classical too.** `XX` proves possession of the static X25519 key.
  Fingerprint pinning (`pairing.rs`, `trust.rs`) compares that key's fingerprint out of
  band, which authenticates *which* key was pinned — but a CRQC adversary present *at
  handshake time* can derive the static private key from the public key and impersonate.
  Hybrid KEM alone does not fix this (§3.3); it must be named, not papered over.

### 1.2 The relay is not part of the handshake (good)

Each side first sends one cleartext line, `DIRGHA-RELAY/1 <slot> <host|orchestrator>`
(`crates/dirgha-channel/src/lib.rs:35-41`); the relay splices the two TCP connections and
copies bytes opaquely, holding no key (`crates/dirgha-relay/src/lib.rs:14-20`). Its preamble
parser is exact: three space-separated tokens, magic string must match `DIRGHA-RELAY/1`
verbatim (`crates/dirgha-relay/src/lib.rs:225-238`), and that constant is duplicated in
both crates. Anything after the preamble is Noise ciphertext; a hybrid handshake costs
the relay nothing — it copies larger handshake messages the same way.

### 1.3 Cluster transport — plaintext, signed handshake only, no key exchange

`crates/dirgha-cluster` is explicitly a prototype: "pipeline-parallel inference is not
implemented", "experimental and is not production-supported" (`Cargo.toml:10`;
`src/lib.rs:3-4`). Its crypto posture today:

- **No encryption, no MAC.** `TensorFrame` is a 70-byte header plus plaintext payload over
  raw TCP; integrity is a BLAKE3 *checksum* over header+payload (`src/transport.rs:72-99`)
  — anyone can recompute it. `PROTOCOL_VERSION` is 1 and `decode` refuses anything else
  (`transport.rs:8, 115-118`). Payloads up to 64 MiB (`transport.rs:14`).
- **Handshake is a signature, not a key exchange.** `PacketType::Handshake` carries
  `node_id:pubkey_hex:sig_hex` where the Ed25519 signature covers **only the node_id**
  (`src/ring.rs:14-19`); verification checks the key is in a trusted set and the signature
  is valid (`ring.rs:22-44`). It binds no ephemeral key (there is none), no session id,
  no nonce, no transcript — the same signed node_id replays in any later session.
- **Discovery is signed plaintext UDP.** Announcements are Ed25519-signed over
  `node_id:addr:cluster_id:expiry` (`src/discovery.rs:198-215`) — authentication of the
  announcement, still no confidentiality.

So for the cluster, "add ML-KEM" is really two tasks: (1) give it an authenticated,
encrypted transport with forward secrecy, then (2) hybridize that transport's key
exchange. Task (1) does not exist yet (§6).

### 1.4 Out of scope, noted for completeness

The `dirgha-hostd` loopback listener binds the loopback address only
(`crates/dirgha-hostd/src/lib.rs:617-619`). A loopback attacker is already a same-host
attacker; there is no network position to harvest from. No ML-KEM work is proposed there.

---

## 2. Threat being addressed — and the one it is not

| Threat | Hybrid X25519 + ML-KEM-768 in the handshake |
|---|---|
| **HNDL:** adversary records channel ciphertext now, decrypts with a CRQC later | **Closed** for session confidentiality: the ML-KEM shared secret is mixed into the session keys, and breaking it needs a quantum attack on ML-KEM, not just on X25519 |
| Future active CRQC impersonating a host/orchestrator at handshake time (static X25519 key is public) | **Not closed.** Static authentication remains X25519-DH-based. Closing it needs PQ/hybrid *signatures* over the handshake (a separate phase, conceptually adjacent to the T-291 ML-DSA work but applied to channel statics, which today are not signatures at all) |
| Relay compromise reading payloads | Unchanged (already closed by Noise AEAD; relay holds no key) |
| Downgrade to classical-only handshake by an active attacker | Closed **iff** there is exactly one compiled-in suite and no fallback — the current design (`noise.rs:10`). Any dual-suite transition window reopens it and must be a conscious, time-boxed exception |

The decision gate (§10) asks Salik to accept the first row as the deliverable and to
record the second row as accepted residual risk or as a follow-on phase. Marketing or
security-page language must never claim a "post-quantum channel" for the hybrid-KEM-only
state; the accurate claim is "post-quantum confidentiality (hybrid key exchange);
authentication remains classical X25519 pending PQ channel authentication".

---

## 3. Where ML-KEM-768 would slot in

### 3.1 Design: ephemeral hybrid inside `XX` (snow HFS shape)

The slot-in point is not the static keys and not a new outer protocol. It is an extra
ephemeral key exchange **inside** the existing XX handshake, beside the `ee` DH:

```
msg1  host → orchestrator:   e (X25519 ephemeral pub, 32 B)
                             e1 (ML-KEM-768 encapsulation key, 1184 B, plaintext, hash-mixed)
msg2  orchestrator → host:   e (32 B)
                             ee → mix_key(X25519 shared secret)
                             ekem1 (ML-KEM ciphertext, 1088 B, AEAD-encrypted under the
                                    post-ee key, then hash-mixed)
                             mix_key(ML-KEM shared secret, 32 B)
                             s, es (static, as today — already protected by the hybrid secret)
msg3  host → orchestrator:   s, se (as today)
→ transport keys split from a chaining key that has absorbed BOTH secrets
```

Mechanics, all inside the parties that already exist:

- The **host** (initiator) generates a fresh ML-KEM keypair per handshake, sends the
  encapsulation key in msg1, and decapsulates the msg2 ciphertext with the ephemeral
  decapsulation key. Ephemeral keys are never persisted (§7).
- The **orchestrator** (responder) encapsulates to the host's ephemeral encapsulation key
  in msg2. It needs no ML-KEM keypair of its own in this shape.
- Both sides `mix_key` the 32-byte ML-KEM shared secret into the Noise chaining key
  (after `ee`, before the static in msg2 is encrypted). Session-key security then
  requires breaking **both** X25519 and ML-KEM-768 — the standard hybrid combiner
  property, inherited from the Noise HFS construction rather than invented here.
- Static X25519 keys, fingerprints, pairing (`paired.json`), pins and revocations
  (`host-pins.json`, `channel-trust.json`) are **bit-for-bit unchanged**. The human
  fingerprint a host operator compares stays BLAKE3 of the same 32-byte static key.

This is exactly the construction snow already implements as its HFS extension (§4) —
which is why the remaining work is "give HFS an honest ML-KEM-768 choice", not "design a
PQ Noise variant".

### 3.2 Sizes and cost (FIPS 203 parameters)

| Parameter set | Encapsulation key | Decapsulation key | Ciphertext | Shared secret |
|---|---|---|---|---|
| ML-KEM-512 | 800 B | 1 632 B | 768 B | 32 B |
| **ML-KEM-768 (proposed)** | **1 184 B** | **2 400 B** | **1 088 B** | 32 B |
| ML-KEM-1024 | 1 568 B | 3 168 B | 1 568 B | 32 B |

Wire impact on today's handshake (empty payloads): msg1 grows 32 B → 1 216 B;
msg2 grows ~96 B → ~1 200 B; msg3 unchanged. Both fit trivially inside the existing
65 535-byte message cap (`noise.rs:13`) and the relay's opaque 8 KiB pump buffer.
Encapsulate/decapsulate cost is tens of microseconds — noise next to a TCP handshake on
the 8 GB host; measure in the PoC (§9), do not assume a problem. Decapsulation keys are
ephemeral and exist only for the life of one handshake attempt.

Why 768: it is the parameter set deployed as X25519MLKEM768 in TLS hybrid groups,
category-3 security (~AES-192 class), and the size/perf sweet spot. Accepting 1024 only
makes sense if upstream snow ships nothing else (§5).

### 3.3 What this design deliberately does not do

- **No static ML-KEM keys.** A static encapsulation key per peer (1184 B ek / 2400 B dk
  persisted per identity) would change fingerprint semantics, pairing UX and every trust
  file schema, and a stolen static dk would decrypt recordings (no forward secrecy).
  Ephemeral-only is both cheaper and cryptographically better.
- **No PQ authentication.** See §2. The static leg stays X25519; its fingerprint pinning
  is untouched. PQ channel authentication is a named follow-on decision, not smuggled in.
- **No negotiation or fallback.** One suite constant, compiled in — same as today. The
  suite *name* is the identifier (pattern names are hashed into the handshake), following
  the T-290/T-291 precedent of explicit identifiers and fail-closed unknown values.

---

## 4. snow 0.10 reality check (corrects the brief's premise)

The task premise "snow 0.10 has no ML-KEM" is half right and the other half changes the
plan. Verified in the snow 0.10.2 source resolved by `Cargo.lock` (registry copy of
`snow-0.10.2`):

- **There is an `hfs` feature** implementing the Noise HFS (hybrid forward secrecy)
  modifier: `Noise_XXhfs_25519+Kyber1024_ChaChaPoly_BLAKE2s` parses, inserts an `e1`
  token (KEM encapsulation key) after the first `e` and an `ekem1` token (KEM ciphertext,
  shared secret `mix_key`ed in) after the first `ee`. Handshake code handles both tokens
  on write and read; buffers are sized to 4096 B; there are HFS sanity/checkpoint tests.
- **But the only KEM choice is `Kyber1024`** (`KemChoice::Kyber1024`, described in snow's
  own source as "one of the supported Kems provided for unstable HFS extension"), backed
  by `pqcrypto-kyber` 0.8 behind feature `use-pqcrypto-kyber1024`, whose `generate()`
  ignores the snow RNG entirely ("PQClean uses their own random generator").
- **That backend is unmaintained.** Snow's own `deny.toml` carries three RUSTSEC ignores
  for the pqcrypto family (`RUSTSEC-2024-0381`, `RUSTSEC-2026-0162`, `RUSTSEC-2026-0163`)
  with the note "pending ML-KEM migration". Dirgha's `cargo-deny` policy would need the
  same ugly exceptions, and the crates are not in this tree's lockfile at all. Kyber1024
  is also the *pre-standard* round-3 algorithm, not FIPS 203 ML-KEM — same sizes as
  ML-KEM-1024, different standard, no compliant interop claim.
- **There is a clean extension seam.** `CryptoResolver::resolve_kem()` (under `hfs`)
  returns `Option<Box<dyn Kem>>`; the `Kem` trait is length-dynamic (`pub_len`,
  `ciphertext_len`, `shared_secret_len`, `generate(rng)`, `encapsulate`, `decapsulate`).
  Dirgha already uses this resolver pattern for OS entropy (`noise.rs:387-389`), so a
  custom ML-KEM-768 `Kem` impl fits the existing architecture — with one trap: the
  resolver is handed a `KemChoice`, and the enum has only `Kyber1024`. Returning an
  ML-KEM-768 impl for that choice makes the handshake **work** between Dirgha peers while
  the pattern name **lies** (it would say `+Kyber1024`), breaking interop with any real
  Kyber1024 peer and misdescribing the cryptography to every future auditor. Acceptable
  for a throwaway measurement prototype on a branch; not shippable.

Net: the HFS *machinery* exists and is tested; the missing piece is an honest, maintained
ML-KEM choice. That is a small upstream-shaped diff, not a protocol redesign — but it is
still a dependency + fork/upstream decision, which is why this is a scoped phase and not
a one-round patch like the T-291 signature swap.

---

## 5. Options for the channel

| # | Option | What it takes | Effort (§8) | Verdict |
|---|---|---|---|---|
| A | **Wait for upstream snow ML-KEM** HFS choice (`KemChoice::MlKem768` + maintained backend) | Re-check upstream at a named date; then adopt like any snow bump | 3–5 d once it exists; timeline not ours to control | **Preferred if it lands soon** — zero fork debt. Set a review date, don't wait indefinitely |
| B | **Minimal snow fork**: add `KemChoice::MlKem768`, parse `25519+MlKem768`, default resolver wrapping a RustCrypto `ml-kem` crate; carry the fork as a `[patch]` with the diff kept to those seams | Fork diff is small *because HFS machinery exists*, but we own it: KATs, vectors, windows-gnu build, advisories, rebase duty | 5–10 d initial + ongoing fork tax | **Preferred if A stalls** and Salik approves a fork (§10, G2) |
| C | **Custom `Kem` resolver, no fork** (ML-KEM-768 impl returned for `Kyber1024` choice) | Days. Compiles against stock snow 0.10.2 + `hfs` feature + new `ml-kem` dep | 1–2 d | **Prototype only.** Measures sizes/timing/build impact; mislabelled pattern name must never ship |
| D | Bespoke handshake: replace snow, hand-roll hybrid KEM + authentication | Reimplementing what HFS already specifies, plus fresh audit burden | 15–30 d + external review | **Reject.** Strictly worse than B; discards tested Noise implementation |
| E | **Migrate channel to TLS 1.3** with hybrid PQ groups (e.g. X25519MLKEM768) | Reverses the settled Noise-over-TLS decision (`docs/host-transport.md:41-61`): cert identity instead of human fingerprint, CA/naming/expiry machinery, `ring`/`aws-lc-rs` C toolchain this crate deliberately avoids, pairing-file schema change | 15–30 d + cert-lifecycle operations | **Reject for this channel.** Revisit only if the orchestrator side becomes an HTTPS service for independent reasons. (TLS PQ group support in rustls/aws-lc is moving fast; verify versions at decision time — not verified in this round, no deps changed) |

Also considered and rejected: enabling snow's stock `use-pqcrypto-kyber1024` as-is — gains
PQ confidentiality against Dirgha peers but ships an unmaintained, pre-standard KEM behind
three RUSTSEC ignores, with its own RNG bypassing Dirgha's OS-entropy resolver. The
"pending ML-KEM migration" note in snow's own policy file is the correct steer.

**Recommended sequencing:** C as a time-boxed branch prototype (answers "does it fit, what
does it cost on the target host, does windows-gnu still build with no C toolchain?") →
then A-or-B as the shippable step, gated by §10. Never merge C.

---

## 6. Cluster transport: sequenced separately

There is nothing to hybridize yet (§1.3). Honest sequence, each step independently
useful:

1. **Encrypted, transcript-bound transport for the cluster.** Cheapest credible path is
   reusing `dirgha-channel`'s Noise XX (already in-tree, already reviewed) under the
   cluster's frames — but note the impedance mismatch the design must answer first:
   cluster frames run to 64 MiB and advertise "zero-copy" (`transport.rs:1`), while
   Noise transport caps messages at 65 535 B and the channel chunks/copies
   (`noise.rs:224-252`). Audio-rate tensor traffic may want a record layer with larger
   records; that is a design question, not a detail. Identity mapping also needs design:
   cluster peers hold Ed25519 keys + a trusted-key set (`ring.rs:22`), channel identity
   is an X25519 fingerprint — one identity must win or they must be explicitly bound.
2. **Then** hybridize step 1's handshake by inheriting whatever the channel decided
   (options A/B above) — marginal cost once step 1 exists.
3. Independently, cluster *signatures* (handshake payload, join tokens, discovery
   announcements) are the cluster's ML-DSA surface (T-291 lineage), not its KEM surface.

**Recommendation:** no ML-KEM effort on the cluster in this phase. Record the plaintext
Blake3-checksum transport as accepted prototype risk (trusted-LAN assumption), and let
"encrypted cluster transport" enter the queue as its own task if the cluster moves past
prototype. Spending KEM effort before step 1 would encrypt nothing.

---

## 7. What breaks

### 7.1 Wire compatibility — hard break, fail-closed (by design)

- New pattern name (`…XXhfs_25519+MlKem768…` in the honest-options A/B) is hashed into
  the handshake; an old peer and a new peer cannot interoperate. Failure mode is a
  handshake error, never a silent classical fallback — preserve this.
- **No in-band negotiation exists.** The suite is a compiled-in constant on both sides.
  The relay preamble (`DIRGHA-RELAY/1`, exact-match in two crates, §1.2) is the natural
  version seam: bump to `DIRGHA-RELAY/2` in lockstep in `dirgha-channel` and
  `dirgha-relay` (plus `dirgha-hostd` dial-out), so a mixed deployment refuses at the
  preamble rather than mid-handshake. Renegotiating the constant in three places is the
  kind of duplication worth one test that pins all three to the same string.
- Handshake messages grow (§3.2): msg1 32 B → 1 216 B, msg2 ~96 B → ~1 200 B (ML-KEM-768).
  Relay pump buffer (8 KiB) and TCP handle this unchanged; anything that assumed
  handshake messages are tiny (logging sizes, MTU-sensitive paths) should be grepped
  during implementation.
- Deployment shape makes a hard cutover feasible: hosts dial out and reconnect with
  backoff + a persistent outbox (`crates/dirgha-hostd/src/dialout.rs:78-122`), and both
  ends are operated by the same side. There is no third-party peer population to strand.

### 7.2 Persisted state — deliberately almost nothing breaks

- **Unchanged:** static X25519 channel keys (32 B halves, hex JSON inside
  `ChannelTrust.channel_key`, DPAPI-sealed at rest — `crates/dirgha-hostd/src/lib.rs:391-437`),
  fingerprints, `paired.json`, `host-pins.json`, revocations and retired-key history.
  No schema version bumps; existing state directories keep working across the upgrade.
  This is the payoff of the ephemeral-only design in §3.1.
- **Never persisted:** ephemeral ML-KEM keypairs and shared secrets (handshake-lifetime
  only, exactly like today's ephemeral X25519 keys). No new files, no new sealed blobs.
- **Live sessions drop once,** at upgrade: there is no session resumption or ticket in
  `dirgha-channel` (grep: only a framing comment matches "resume"), and `ReplayGuard`
  state is in-memory per process (`crates/dirgha-hostd/src/dialout.rs:236`). Expected
  behaviour: connections reset, hosts reconnect per policy, queued observations deliver
  to the next session, an action in flight at the cutover is cancelled and reported
  (existing at-most-once semantics, `dialout.rs:16-19`) — never silently re-executed.
  Session ids are single-use per peer and `SessionHello` schema stays `…/v1`; a replayed
  recording from before the upgrade cannot be admitted into a post-upgrade session
  because the handshake keys differ.

### 7.3 Build and supply chain

- New direct dependency (RustCrypto `ml-kem`, or snow's future ML-KEM backend): must pass
  the same scrutiny as `fips204` in T-291 — pure Rust, `no_std`-friendly, features pinned
  (no default `getrandom`: randomness must come through snow's `Kem::generate(rng)` seam
  into Dirgha's existing OS-entropy resolver, mirroring `noise.rs:355-389`), licence and
  advisory check via `deny.toml`, windows-gnu build with **no C toolchain** (the
  constraint that already excludes snow's `std`/`use-getrandom` features and TLS stacks).
- Binary size grows by the ML-KEM implementation; measure against the release profile.
  No GPU/RAM concern at ML-KEM-768 sizes on this host class.

---

## 8. Effort estimate

Single engineer already familiar with this codebase; includes tests and docs, excludes
external cryptographic review (recommended before any production claim — schedule it
separately). Ranges are deliberately wide where upstream/fork posture dominates.

| Work item | Option C prototype | Option A (upstream lands) | Option B (minimal fork) |
|---|---|---|---|
| ML-KEM crate evaluation + pin (features, RNG seam, advisories) | 0.5 d | 0.5 d | 1–2 d |
| snow `KemChoice`/resolver wiring (or fork diff + `[patch]` hygiene) | 0.5 d (mislabelled) | 0.5 d | 2–3 d |
| Pattern/preamble cutover (`NOISE_PATTERN`, `DIRGHA-RELAY/2` ×3 crates) + refusal-path tests | — (branch only) | 1 d | 1 d |
| Tests: FIPS 203 KATs, HFS-pattern handshake vectors (host↔orchestrator over TCP, wrong-KEM-key and tampered-ciphertext failures), existing channel/hostd suites green, windows-gnu + Linux builds | 0.5 d | 1–2 d | 2–3 d |
| Docs: update `docs/host-transport.md`, threat-model wording (§2 honesty), changelog | — | 0.5 d | 0.5 d |
| **Total** | **1–2 d, throwaway** | **3–5 d** | **5–10 d + fork maintenance** (~0.5 d/month rebase/review if upstream moves) |

Cluster encrypted transport (prerequisite §6 step 1) is a separate 5–15 d design+build
task before any cluster KEM work; not included above.

Risks to the estimate: snow's HFS feature is explicitly "unstable" — upstream may rename
tokens or drop the extension, which is precisely why option B's fork must be kept to the
enum/parser/resolver seam and re-examined at each snow bump.

---

## 9. Proof of concept — not included in this round, specified for the next

No PoC code is in this change, by the task's own constraints: there is **no ML-KEM crate
available to build against here** (no `ml-kem`/`pqcrypto-*` crate in `Cargo.lock`, the
workspace `Cargo.toml`, or the local registry cache — greps return nothing), and adding a
dependency was forbidden for T-292. Documenting the exact PoC is the safe substitute:

1. On a throwaway branch (option C shape): enable snow `hfs`, add the candidate `ml-kem`
   crate with default features **off**, implement `snow::types::Kem` for ML-KEM-768 fed by
   Dirgha's OS-entropy resolver, return it from Dirgha's existing `CryptoResolver`.
2. Assertions: keygen→encapsulate→decapsulate shared secrets equal; tampered ciphertext
   decapsulates to a *different* secret (implicit rejection) and the handshake then fails;
   FIPS 203 known-answer vectors pass; full XXhfs handshake over loopback TCP succeeds
   and a classical-only peer fails closed; msg1/msg2 sizes match §3.2; handshake wall-time
   and binary size recorded on this host class.
3. Build gates: `cargo test -p dirgha-channel -p dirgha-hostd` green on Windows, plus a
   Linux run on `dirgha-server` per standing practice; confirm zero C-tool dependencies
   entered the graph.
4. **Do not merge.** The PoC's pattern name says Kyber1024 (§4). Its output is evidence
   for the §10 gate, nothing else.

---

## 10. Recommendation and decision gate

**Recommendation.** Approve a scoped phase, not a one-round patch:

1. Run the §9 prototype (1–2 d, branch-only) to price sizes/perf/build impact with real
   numbers.
2. In parallel, set a near-term re-check date for upstream snow ML-KEM HFS (option A).
3. Decide A vs B at the gate below; implement ephemeral ML-KEM-768 hybrid inside `XXhfs`
   with statics/pins/pairing untouched, `DIRGHA-RELAY/2` hard cutover, no fallback.
4. Leave the cluster transport alone beyond recording its prototype risk; queue
   "encrypted cluster transport" as its own task if the cluster graduates.
5. Record the residual PQ-authentication risk (§2) wherever the capability is described.

**Decision gate — Salik to confirm (defaults in brackets):**

- **G1 Threat acceptance:** hybrid KEM ships PQ *confidentiality* only; channel
  authentication stays classical X25519. Accept as a named residual risk [+ PQ-auth
  follow-on phase later], or require PQ/hybrid channel authentication in the same phase
  (adds a signature-over-handshake design; +2–4 weeks, different task)?
- **G2 Dependency posture:** approve adding RustCrypto `ml-kem` (T-291-style pin), and
  either wait for upstream snow ML-KEM HFS by a named date [recommended] or carry a
  minimal snow fork (option B) with its maintenance tax?
- **G3 Transition policy:** hard cutover via `DIRGHA-RELAY/2`, no dual-suite window
  [recommended — preserves the no-downgrade property], or a time-boxed dual-suite window
  accepting downgrade risk during it?
- **G4 Parameter set:** ML-KEM-768 [recommended], or 1024 if upstream ships only that
  size?

Until G1–G4 are answered, the correct engineering state is exactly this document: the
classical channel is sound against today's adversaries, its HNDL exposure is understood
and bounded to recorded ciphertext, and no code pretends otherwise.

---

## Appendix: evidence index

Channel: `crates/dirgha-channel/Cargo.toml:19-31`; `src/noise.rs:10-15, 45-49, 65-70,
102-176, 355-395`; `src/lib.rs:1-15, 35-41`; `src/session.rs:22-30, 96-167`;
`src/pairing.rs:6-15`; `src/trust.rs:211-222, 300-331`; `src/frame.rs:4`.
Callers/state: `crates/dirgha-hostd/src/dialout.rs:78-122, 143-152, 236`;
`crates/dirgha-hostd/src/lib.rs:383-437, 617-619`.
Relay: `crates/dirgha-relay/src/lib.rs:14-20, 225-238`.
Cluster: `crates/dirgha-cluster/Cargo.toml:10`; `src/lib.rs:3-4`; `src/transport.rs:1, 8,
14, 72-99, 115-118`; `src/ring.rs:14-44`; `src/discovery.rs:198-215`.
snow 0.10.2 (locked, `Cargo.lock:831-841`): `Cargo.toml.orig` features
(`hfs`, `use-pqcrypto-kyber1024`); `src/params/mod.rs:130-149` (`KemChoice`, "unstable HFS
extension"); `src/params/patterns.rs:547-593` (HFS token insertion);
`src/handshakestate.rs:285-321, 420-450` (`e1`/`ekem1` handling);
`src/types.rs:180-219` (`Kem` trait); `src/resolvers/mod.rs:44-48, 84-87`
(`resolve_kem` seam); `src/resolvers/default.rs:656-705` (Kyber1024 impl, own RNG);
`deny.toml:8-14` (unmaintained pqcrypto, "pending ML-KEM migration");
`tests/general.rs:202-207` (`Noise_NNhfs_25519+Kyber1024_ChaChaPoly_SHA256`).
Prior PQC decisions: `crates/dirgha-core/src/ml_dsa.rs:1-36` (T-291 crate choice record);
`docs/host-transport.md:41-61` (Noise-over-TLS decision).
