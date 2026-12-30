# Pilot acceptance checklist

<!-- evidence: packages/control-plane/test/pilot.test.ts -->

Pilot acceptance is defined in advance so both sides can say "pass" or
"fail" against the same list. [proof:G16.C8] The checklist is exercised by
one command: `dirgha demo --offline` (no network, no account, no API key)
[proof:G16.C6], followed by `dirgha demo --check`.

## Scope

- Single host, single operator setup, using a repo-local or installed
  Dirgha build whose version is recorded in the transcript.
- Governed actions only: workspace reads/writes, shell commands and
  approval-gated state-changing actions, decided by the shipped policy
  engine before execution.
- Evidence is the canonical receipt layer: signed decision receipts,
  exported as one bundle with a signed checkpoint. [proof:G16.C3]
- Out of scope: desktop RPC breadth, certified SCITT profile, HA /
  multi-tenancy, robot hardware, production funds. See
  `docs/KNOWN-LIMITS.md`. [proof:G16.C7]

## Success criteria

1. `dirgha demo --offline` exits 0: all five beats behave — allow, deny,
   escalate (approval resolves, single-use), timeout (expired approval
   rejected and recorded), tamper (edited field fails by name).
   [proof:G16.C1] [proof:G16.C2] [proof:G16.C4]
2. The exported bundle verifies offline: every receipt checks against the
   pack public key, with no server call. [proof:G16.C3]
3. The tampered copy fails: `dirgha evidence verify` on
   `evidence-bundle.tampered.json` exits non-zero and names the tampered
   field (`tampered field: decision`). [proof:G16.C4]
4. The DSSE envelope verifies offline (envelope slice only, not a
   certified profile). [proof:G16.C5]
5. `dirgha demo --check` exits 0: every on-screen and pilot-doc claim maps
   to a proof ID, and every mapped claim still appears.
6. A fresh operator reaches the first verified receipt from a clean HOME
   by following the printed commands; elapsed time is recorded in the
   transcript (see `demo/pilot-pack/sample/stranger-run.md`).

## Evidence the customer keeps

The pilot pack directory is the customer's copy; it remains verifiable
even if the vendor relationship ends:

- `evidence/evidence-bundle.json` — canonical receipts + signed checkpoint
- `evidence/ledger.jsonl` — the same receipts as append-only JSONL
- `evidence/receipts.pub.pem` — pack public key for offline verification
- `evidence/dsse-receipt.json` — DSSE envelope of the escalate receipt
- `evidence/evidence-bundle.tampered.json` — the tampered copy (must fail)
- `pack-manifest.json` — beats, checks, file digests, claim->proof mapping
- `demo-workspace/` — signed policy manifest and hash-chained trace from
  the underlying governed proof

Verification needs only Node (or any Ed25519/JCS verifier) and the files
above: `dirgha evidence verify --in evidence/evidence-bundle.json --key
evidence/receipts.pub.pem`.

## Exit criteria

The pilot ends when either:

- **Pass:** criteria 1-6 above are recorded in the transcript with exit
  codes, and both sides sign off the recorded evidence; or
- **Stop:** any criterion fails and is recorded as failing. A failing
  pilot is a valid outcome; the evidence pack still shows exactly which
  beat failed and why.

On exit, the customer keeps the evidence pack above. Dirgha keeps its own
copy of the transcript only. Deleting the pilot installation does not
invalidate already-exported evidence: the bundle and its checkpoint verify
offline from the customer's copy alone.
