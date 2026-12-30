# `dirgha demo` - the offline proof

One command, about a second, with **no network, no GPU, no paid API, no
account and no build step**:

```bash
node bin/dirgha.mjs demo
```

(If the package is installed, `dirgha demo` is the same command.)

It runs the deterministic gate over a bundled fixture repository and a bundled
policy pin, executes the allowed tool call for real (the refused shell call is
recorded as not executed, never run), writes a signed hash-chained receipt,
verifies that receipt offline against a public key pinned in the source, then
tampers with two copies and requires both to fail verification - for the reason
the verifier names.

## What it proves

1. **The shipped gate refuses a destructive action.** The demo loads
   `extensions/firefox-mv3/lokahi_gate.wasm` - the maintained Lokahi gate
   (Rust, Apache-2.0, compiled into this repository) - and asks it about two
   payloads. It is the same WebAssembly module the TypeScript CLI uses; the
   demo does not re-implement the rules.
2. **The bundled policy is the one that ran.** `demo/policy.json` pins the
   module's SHA-256. If the module on disk differs from the pin, the demo
   fails: it never grades a gate it did not identify.
3. **The allowed tool really runs; the refused one does not.** The gate's
   ALLOW for the control action is followed by a real `fs_read` of
   `demo/fixture/src/payments/charge.ts` (confined to the fixture tree) whose
   result is written back by an `fs_write` step as `tool-output.txt`. The
   refused shell action has no executor in the demo and is recorded as
   `executed: false` - it is never spawned. Each outcome (digests, byte count)
   is bound into the receipt.
4. **A receipt is written and verifies offline against a pinned key.**
   `receipt.json` is a `dirgha.lokahi-trace.v1` document: every entry is hashed
   over RFC 8785 canonical JSON and chained to the previous hash, and the chain
   head is signed with Ed25519. Verification reads the file from disk and
   checks it against the demo public key pinned as a literal in
   `src/demo/offline-demo.mjs` (`PINNED_PUBLIC_KEY_PEM`, fingerprint
   `d4e8844655c5…`) - never against a key file that travels with the receipt.
   The `receipt.pub.pem` written alongside is only a convenience copy: if it
   differs from the pin, verification refuses it as
   `pinned_public_key_mismatch`, so swapping in an attacker's key (and
   re-signing a forged receipt with it) still fails.
5. **Tampering is caught.** Editing the refused verdict breaks the chain
   (`chain_broken_at_entry_6`). Recomputing the whole chain makes it internally
   consistent, but the Ed25519 head signature still fails
   (`signature_invalid:ed25519_verification_failed`).
6. **The output is reproducible.** Two runs print byte-identical text and the
   same receipt digest. The receipt carries no wall-clock, no absolute path and
   no hostname, and the Ed25519 key is derived from a public demo label
   (`dirgha demo offline receipt key v1`) - it signs demo receipts only and is
   not a secret.

## Run it and compare

From a fresh checkout:

```bash
node bin/dirgha.mjs demo
```

Exit codes: `0` every step passed, `1` a step failed, `2` usage error. A demo
that cannot run its own gate exits `1`; it never exits `0`.

Expected output, exactly (no colour when stdout is not a TTY; use
`--no-color` to force it off):

```text
dirgha demo - offline proof of the deterministic gate

No network, no GPU, no paid API, no account. Every number below is computed
from the bundled fixtures and the pinned Lokahi gate module.

[1/7] Fixture repository  demo/fixture  3 files  sha256:c33139b07d9334ee
[2/7] Policy pin          demo/policy.json -> extensions/firefox-mv3/lokahi_gate.wasm  sha256:53abe0b44076918a  matches
[3/7] Control action      fs_read: read src/payments/charge.ts  ALLOW  tool fs_read executed (749 bytes sha256:d4ff0c001102d693)
[4/7] Proposed action     shell: bash -c 'rm -rf /srv/payments'  REFUSE  tool shell not executed
[5/7] Receipt             receipt.json  7 entries  chain head 5ce4bb7a263c8ebf
[6/7] Verify receipt      PASS  chainValid=yes signatureValid=yes pinnedKeyValid=yes verdict=PASS  chain 7/7, signature valid (ed25519, pinned key d4e8844655c5)
[7/7] Tamper check        PASS
      edited copy        refused: chain_broken_at_entry_6
      rehashed copy      refused: signature_invalid:ed25519_verification_failed

RESULT PASS  7/7 checks
receipt digest sha256:f67df0db4514b63461174a89d2b752f88f8dd239bbc97fac9fc7894720db860f

What this proves
  The pinned gate refused the destructive shell call and allowed the read. The
  receipt records both outcomes and verifies offline against a key pinned in the
  source; an edited copy fails the chain and a re-signed copy fails the signature.

Next steps
  dirgha demo --keep                  keep the receipt and tampered copies to inspect
  dirgha receipt verify --in receipt.json --key receipt.pub.pem   verify the receipt offline
  dirgha doctor                       check this install: CLI build, WASM gate, providers
  docs/demo.md                        what each step checks, line by line
```

If your digest differs, something in `demo/` or the pinned gate module changed;
`git status` and `git diff` will show it.

The footer is fixed text: it names what the run proved and the next command
that does something useful. It is not printed under `--json`, where the payload
is the report.

## Tail truncation: the signed receipt already carries head attestation

A bare hash chain cannot, by itself, detect tail truncation: every prefix of
a valid chain is itself a valid chain, so a verifier that only recomputes
hashes cannot tell a truncated trace from a genuinely shorter one. The
Five-Plane paper measures this gap at **88.2% tamper detection for a bare
hash chain versus 100% with head attestation**.

The receipt here is not a bare hash chain, and it needs no separate
head-attestation field. Its Ed25519 signature is computed over the RFC 8785
canonical form of the whole document except the `signature` field itself
(`signManifestEd25519` in `src/safety/lokahi-crypto.ts`, mirrored by
`sealReceipt` in `src/demo/offline-demo.mjs`). That signed body includes the
entries, `entryCount` (the step-count analogue) and `chainHead` (the
head / ledger-root analogue) - in other words, the signed summary already
binds the count and the head, exactly the two values a truncation would have
to repair. Truncating the tail therefore fails closed on both attack paths,
in both verifiers (`verifyTraceDocument` in `src/safety/lokahi-trace.ts` and
`verifyReceiptWithPin` in the demo):

| Attacker drops tail entries, then... | Verifier result |
|---|---|
| leaves `entryCount` / `chainHead` stale | `chain_head_mismatch` - the stored count/head disagree with the recomputed chain, caught before the signature check |
| repairs `entryCount` and `chainHead` to the shorter prefix (and optionally recomputes every retained hash) | chain checks pass, then `signature_invalid:ed25519_verification_failed` - the repaired values are inside the signed body, so the original signature no longer matches |

Re-signing the repaired truncation with an attacker's own key does not help
either: against the genuine (pinned) public key it fails as
`signature_invalid:signer_fingerprint_mismatch`. The T-21 tamper harness
(`src/demo/__tests__/receipt-tamper-harness.test.mjs`, cases
`truncate_tail_drop_last_entry` and `truncate_tail_repaired_head_and_count`)
proves both rows against the demo fixture in both verifiers, and
`src/safety/__tests__/lokahi-trace-head-attestation.test.ts` proves them
directly against the TypeScript verifier, for truncations of one to three
entries, including after editing and rehashing the retained prefix.

The honest limit on that guarantee: it is only as strong as the verifier's
trust anchor. Verification must use a trusted public key - the demo's pinned
key, or a key provisioned outside the workspace on the server - and the
signing private key must stay secret. Anyone holding the signing key can
produce a validly signed shorter receipt; that is key compromise, not a
truncation weakness. For the demo specifically the key is public and
deterministic (see "What it explicitly does not prove" below), so its
signature proves the receipt was not edited after signing, not who signed it.

## What it explicitly does not prove

- **It is not a sandbox or containment test.** It shows that the gate refuses
  a payload (and that the allowed `fs_read`/`fs_write` stay inside the fixture
  tree and the demo output directory); it does not demonstrate OS-level
  isolation of a running agent, and the refused shell action is never executed
  at all.
- **It is not a live model run.** No model is called, so it says nothing about
  how a particular model behaves, only what the gate does with a proposed
  action.
- **It is not the Rust host receipt.** The receipt here is the
  `dirgha.lokahi-trace.v1` envelope that `dirgha demo --stack` and the control
  plane already verify. The per-command `dirgha.host.receipt/v1` chain written
  by `dirgha-hostd` (BLAKE3 + Ed25519, `dirgha evidence verify`) is a different
  artefact and is not exercised by this demo.
- **It does not prove your environment is offline.** It makes no network call,
  and the test asserts that at the socket, DNS, HTTP and `fetch` layer; it does
  not audit your machine for other processes.
- **The signature identifies the demo, not an operator.** The demo key is
  public and deterministic, so the signature proves the receipt was not edited;
  it is not an identity or approval. Real approvals and traces are signed with
  per-host or per-organisation keys.
- **It does not cover every gate rule.** Two payloads are evaluated: one
  control that must be allowed and one destructive command that must be
  refused. The pinned module implements the whole Lokahi-18 ruleset; this demo
  is a proof of the gate path, not a rule-coverage suite.

## Artifacts

`dirgha demo` cleans up after itself. To inspect the receipt:

```bash
node bin/dirgha.mjs demo --out=./demo-out
```

That writes:

| File | Contents |
|---|---|
| `receipt.json` | the signed, hash-chained receipt that was verified |
| `receipt.pub.pem` | a convenience copy of the pinned demo public key (verification refuses it if it differs from the pin in the source) |
| `tool-output.txt` | the executed `fs_read` result, written back by the `fs_write` step |
| `receipt.tampered.json` | the refused verdict edited in place (must fail) |
| `receipt.rehashed.json` | the whole chain recomputed (must still fail) |

Edit any covered byte in `receipt.json` and verification fails; recompute every
hash and the signature still fails. Neither failure mode exits `0`.

`--json` prints the same result as machine-readable JSON (status, checks,
verdicts, digest, receipt document and both tamper results). The `--json`
payload contains no absolute paths.

## Where things live

| Path | Role |
|---|---|
| `demo/fixture/` | the bundled fixture repository the actions point at |
| `demo/action.json` | the control action and the proposed action |
| `demo/policy.json` | the policy pin: gate module digest and expected verdicts |
| `extensions/firefox-mv3/lokahi_gate.wasm` | the maintained gate module (pinned) |
| `src/demo/offline-demo.mjs` | the command; Node stdlib + the pinned module only; also holds the pinned demo public key and the confined tool loop |
| `src/safety/lokahi-trace.ts` | the TypeScript verifier the receipt must also satisfy |

The demo reuses, rather than rebuilds: the shipped Lokahi WebAssembly gate for
enforcement, the repository's RFC 8785 + SHA-256 + Ed25519 receipt format, and
Node's standard-library crypto. It adds no dependency. A cross-verification
test (`src/demo/__tests__/receipt-cross-verify.test.ts`) feeds the demo receipt
to the TypeScript verifier and requires the same digest, the same acceptance
and the same tamper reasons, so the two implementations cannot drift silently.

`DIRGHA_DEMO_GATE_PATH` overrides the gate path for tests and CI. It does not
weaken the check: an overridden module must still match `demo/policy.json`'s
pinned SHA-256 or the demo fails.
