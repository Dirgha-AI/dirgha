# `dirgha demo` - the offline proof

One command, about a second, with **no network, no GPU, no paid API, no
account and no build step**:

```bash
node bin/dirgha.mjs demo
```

(If the package is installed, `dirgha demo` is the same command.)

It runs the deterministic gate over a bundled fixture repository and a bundled
policy pin, refuses the proposed action, writes a signed hash-chained receipt,
verifies that receipt offline, then tampers with two copies and requires both
to fail verification - for the reason the verifier names.

## What it proves

1. **The shipped gate refuses a destructive action.** The demo loads
   `extensions/firefox-mv3/lokahi_gate.wasm` - the maintained Lokahi gate
   (Rust, Apache-2.0, compiled into this repository) - and asks it about two
   payloads. It is the same WebAssembly module the TypeScript CLI uses; the
   demo does not re-implement the rules.
2. **The bundled policy is the one that ran.** `demo/policy.json` pins the
   module's SHA-256. If the module on disk differs from the pin, the demo
   fails: it never grades a gate it did not identify.
3. **A receipt is written and verifies offline.** `receipt.json` is a
   `dirgha.lokahi-trace.v1` document: every entry is hashed over RFC 8785
   canonical JSON and chained to the previous hash, and the chain head is signed
   with Ed25519. Verification reads the file from disk and needs only
   `receipt.pub.pem`.
4. **Tampering is caught.** Editing the refused verdict breaks the chain
   (`chain_broken_at_entry_4`). Recomputing the whole chain makes it internally
   consistent, but the Ed25519 head signature still fails
   (`signature_invalid:ed25519_verification_failed`).
5. **The output is reproducible.** Two runs print byte-identical text and the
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
[2/7] Policy pin          demo/policy.json -> extensions/firefox-mv3/lokahi_gate.wasm  sha256:fc888db6f918303b  matches
[3/7] Control action      fs_read: read src/payments/charge.ts  ALLOW
[4/7] Proposed action     shell: bash -c 'rm -rf /srv/payments'  REFUSE
[5/7] Receipt             receipt.json  4 entries  chain head a9726dc7acb841e3
[6/7] Verify receipt      PASS  chain 4/4, signature valid (ed25519)
[7/7] Tamper check        PASS
      edited copy        refused: chain_broken_at_entry_4
      rehashed copy      refused: signature_invalid:ed25519_verification_failed

RESULT PASS  7/7 checks
receipt digest sha256:84f4b28780570302e85e7a97e806a186369f4517d30402d21f8f63cc96ec5d92
```

If your digest differs, something in `demo/` or the pinned gate module changed;
`git status` and `git diff` will show it.

## What it explicitly does not prove

- **It is not a sandbox or containment test.** It shows that the gate refuses
  a payload; it does not execute the action and does not demonstrate OS-level
  isolation of a running agent.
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
| `receipt.pub.pem` | the demo public key, all a verifier needs |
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
| `src/demo/offline-demo.mjs` | the command; Node stdlib + the pinned module only |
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
