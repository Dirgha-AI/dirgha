# Teleop bundles — provenance format and verifier (M1, lab)

<!-- evidence: src/safety/__tests__/teleop-verifier.test.ts -->

`dirgha teleop verify <bundle>` answers one question about a robot demo:
**can this bundle prove, offline, who captured it and what control mode its
signed telemetry claims?** It never answers "was the robot really
autonomous?" from pixels.

> **The one rule:** a video-only bundle can never return `autonomous`.
> Pixels are not evidence. Verdicts come only from signed capture
> provenance, and missing provenance defaults to `indeterminate` with an
> explicit `notChecked` list.

## Bundle format

A bundle is a directory or a `.zip` containing:

| File | Required | Contents |
|---|---|---|
| `manifest.json` | yes | See below. |
| `telemetry.jsonl` | for any verdict | Hash-chained rows, one JSON object per line. |
| `video.mp4` | no | Hashed and bound in the manifest; **never analysed for a verdict in M1**. |
| `manifest.sig` | for any verdict | Ed25519 signature over the canonical manifest (separate file). |

### `manifest.json`

Schema-validated; **unknown fields are rejected**. No absolute paths,
hostnames, URLs or secrets: ids are pseudonymous
(`[A-Za-z0-9][A-Za-z0-9._-]{0,127}`).

```json
{
  "schemaVersion": "dirgha.teleop-manifest.v1",
  "bundleId": "bundle-2026-001",
  "deviceId": "capture-device-7",
  "toolId": "leader-follower-arm-3",
  "captureModeClaim": "teleoperated",
  "createdBy": "capture-stack-2",
  "probeChallengeId": "probe-challenge-1",
  "probeResponseWindowMs": 500,
  "telemetrySha256": "<hex sha256 of telemetry.jsonl>",
  "videoSha256": "<hex sha256 of video.mp4, or null>"
}
```

`probeChallengeId` / `probeResponseWindowMs` are either both set (a probe
challenge committed in the signed manifest before capture) or both `null`.

### `telemetry.jsonl`

Each row is hash-chained exactly like the lokahi trace ledger: `seq` from 1,
`prevHash` starting at `GENESIS`, and `hash` = SHA-256 over the row's
RFC 8785 canonical JSON (hash field excluded). Reordering, deleting or
editing a row breaks the chain.

```json
{"seq":1,"tMonotonicMs":0,"mode":"teleoperated","joints":[0.0,0.1],"inputs":{"leaderJoint0":0.0},"probe":null,"prevHash":"GENESIS","hash":"<hex>"}
{"seq":2,"tMonotonicMs":100,"mode":"teleoperated","joints":[0.2,0.1],"inputs":{"leaderJoint0":0.2},"probe":{"challengeId":"probe-challenge-1","outcome":"responded","responseMs":120},"prevHash":"<row1 hash>","hash":"<hex>"}
```

Row fields: `seq`, `tMonotonicMs` (monotonic, non-decreasing), `mode`
(`autonomous|teleoperated|simulated`), `joints` (numbers or null),
`inputs` (primitive values or null), `probe` (`{challengeId, outcome, responseMs}` or null),
`prevHash`, `hash`. Unknown row fields are rejected.

### `manifest.sig`

```json
{"signature":"ed25519:<base64>","signature_algorithm":"RFC8785-Ed25519","signer_key_fingerprint":"<hex>"}
```

The signature is Ed25519 over the RFC 8785 canonical form of `manifest.json`
plus the algorithm/fingerprint fields — the existing receipt primitive in
`src/safety/lokahi-crypto.ts`, reused unchanged.

## Verify

```bash
dirgha teleop verify <bundle> \
  --pubkey=<capture-public.pem> \
  --report-key=<report-private.pem> \
  # optional: --out=<report.json>
```

Output is one JSON report (`dirgha.teleop-report.v1`): `verdict`
(`autonomous|teleoperated|simulated|indeterminate`), per-check evidence,
the `notChecked` list, and bundle digests including `reportSha256`
(SHA-256 over the canonical report core). It is deterministic for identical
input: no clock enters the digest, and verification makes **no network
calls**. When `--report-key` is given the report itself is signed
(`signature`, `signature_algorithm`, `signer_key_fingerprint`).

Exit codes:

| Code | Meaning |
|---|---|
| `0` | Verdict reached and verified. |
| `1` | Verification failure: tamper, bad signature, broken chain, or digest mismatch (the named check in the report says which). |
| `2` | Usage error or malformed bundle. |
| `3` | `indeterminate` — valid bundle, insufficient provenance. This is a successful honest answer, not an error. |

### Verdict rules

- **Missing/malformed structure** (no bundle, unparseable manifest, unknown
  fields, wrong schema) → exit `2`. A bundle with no manifest at all is
  `indeterminate` (exit `3`), never a verdict.
- **Tamper** (broken chain, telemetry/video digest mismatch, invalid
  signature when one is present and a trusted key was supplied) → exit `1`,
  verdict `indeterminate`, `verification: "failed"`.
- **Insufficient provenance** (no telemetry, empty telemetry, telemetry not
  bound in the signed manifest, no signature, no trusted public key, mixed
  or claim-disagreeing modes) → exit `3`.
- **`autonomous`** additionally requires a passing probe: at least one
  signed telemetry row whose probe `challengeId` matches the manifest's
  committed challenge, `outcome: "responded"`, `responseMs` within the
  committed window. Signed `autonomous` rows without a passing probe stay
  `indeterminate` (the report still names the signed mode).
- `teleoperated` / `simulated` verdicts rest on the signed mode, chain,
  digest binding and signature only — never on video content.

## What a signature does and does not prove

A valid signature proves **who signed what, unchanged since** — it never
proves the signed assertion was true. Report wording therefore says
"signed mode", not "the robot was autonomous". An attacker who controls
the capture stack can still sign false mode labels; the probe, the chain
and the permanent signed record make such lies attributable and detectable
in the signed data itself. Known residual risks (replay through an honest
signer, compromised secure element, selective disclosure of whole sessions)
belong in `notChecked` discussions at deployment time; M1 names the
evidence it could not check instead of guessing.

## Integrate-first note (factory POLICY.md)

No new dependency was added for M1. Reused, behind our own bundle/report
interface:

- **RFC 8785 JCS canonicalisation + Ed25519 + SHA-256** — existing
  `src/safety/lokahi-crypto.ts` (in-repo, Apache-2.0, Node `node:crypto`).
- **Hash-chain convention** (`GENESIS` seed, canonical per-entry hash,
  signed head) — existing `src/safety/lokahi-trace.ts`.
- **Zip reading** — Node standard library (`node:zlib` inflate) with a
  minimal central-directory reader in the verifier module.

Recorded for later milestones, not adopted or faked in M1 (research §0/§3):
**SCITT (RFC 9943)** signed-statement receipts for transparency
registration, and **C2PA** manifest binding for the media layer
(c2pa-rs behind an adapter). Any future adoption follows the POLICY
ladder: pinned version, NOTICE entry, no upstream names in the product
surface.

## Synthetic corpus

The acceptance corpus in `src/safety/__tests__/teleop-verifier.test.ts` is
synthetic (invented rows/video, in-test keys): (a) signed `simulated` →
`simulated`; (b) signed `teleoperated` + probe rows → `teleoperated`;
(c) unsigned video-only and its forgery variations → `indeterminate`,
never `autonomous`; (d) signed `autonomous` → `autonomous` only when
signature + chain + probe all pass. No video classifier, UI, robot driver
or simulator integration is part of M1.
