# Cross-surface approval and receipt parity proof

<!-- evidence: desktop/src/features/governance/verdict.test.ts -->

`scripts/parity-smoke.mjs` is a Node-stdlib-only smoke that runs one
deterministic governed flow against the built modules and CLI and prints a
machine-readable JSON report (`dirgha.parity-smoke/v1`):

```text
policy decision -> approval request/decision -> receipt emitted -> offline receipt verify
```

## Run it

```bash
npm run build
node scripts/parity-smoke.mjs --json
```

Optional flags: `--out <file>` also writes the JSON report to a file,
`--keep` preserves the temporary HOME/project/receipt directory for inspection.

If `dist/` or the CLI build (`dist/cli/main.js`) is missing, the script prints
an honest SKIP report (`skipped: true`, `reason: "dist_missing"` or
`"build_missing"`) and exits 0, following the pattern in
[`scripts/bench-safety.mjs`](../../scripts/bench-safety.mjs). Exit codes are
`0` for PASS or honest SKIP, `1` for a failed parity check or runtime error,
and `2` for a usage error.

## What the report covers

- **Policy decision.** Calls `createRuntimePermissionEngine` with
  `PROFILE_PRESETS.developer` for `fs_write` (`write` inside cwd) and `shell`
  (`exec`), and probes the pinned Lokahi WASM gate with one allow payload
  (`git status`) and one destructive payload (`sudo rm -rf /`). The observed
  `allowed`, `requiresApproval` and `reason` values are recorded, not assumed.
- **Approval decisions across surfaces.** Opens one local hash-chained
  `LocalApprovalStore` in a temporary HOME and binds the `cli`, `desktop` and
  `web` adapters to it with `createSurfaceAdapters`. It records:
  - `pending`: requested through `cli`, read back through `desktop`;
  - `approved`: decided through `desktop`, read back through `web` with the
    same canonical `receiptRef`;
  - idempotent replay through `cli` (`idempotent: true`, no new queue line);
  - `denied` and `denied_wins`: denied through `cli`, later approve through
    `web` refused with code `denied_wins`;
  - `expired`: decided after the TTL with code `expired`;
  - `cancelled`: requested through `web`, cancelled through `cli`;
  - step-up: approve without proof refused with code `step_up_required`,
    approve with proof accepted with `decision.stepUp.verified: true` and only
    a SHA-256 `proofDigest` stored (the raw proof is not persisted).
  It also runs `store.verify()` over the approval hash chain and counts the
  audit entries written to the temporary `events.jsonl`.
- **Receipt emitted and verified offline.** Signs one canonical
  `dirgha.receipt/v1` decision receipt for the approved action with an
  ephemeral Ed25519 key, writes `receipt.json` and `receipts.pub.pem` to the
  temporary directory, verifies it in-process with `verifyReceipt`, checks a
  tampered payload is refused, and runs the built CLI:
  `node bin/dirgha.mjs receipt verify --in receipt.json --key receipts.pub.pem`.
  The report records the receipt schema, key id, payload digest, receipt
  digest, trust level, format, and both verification results.
- **Desktop fixture expectation.** Reads
  `desktop/src/features/governance/verdict.ts` and
  `desktop/src/features/governance/verdict.test.ts` statically and checks the
  expected verdict tones (`ALLOW`, `CLAMPED`, `FORBIDDEN`, `UNMEASURABLE`),
  approval states (`required`, `pending`, `approved`, `refused`,
  `not_requested`) and receipt states (`recorded`, `signed`, `verified`,
  `missing`, with `verified` requiring both a signature and a recorded
  verification result). This is a fixture-expectation check, not execution of
  the desktop renderer.

## What remains unproven

- **Real desktop window.** The Tauri/React desktop app is not launched or
  rendered; only its approval adapter binding and the static governance
  fixture expectations above are covered.
- **Web console.** No browser or web console UI is driven; the `web` surface
  is covered only at the shared approval-adapter contract level.
- **Control-plane server.** No HTTP server, SQLite control-plane approvals
  table, auth or CSRF path is exercised; the flow uses the local JSONL store.
- **Mail and Sancho adapters.** They are bound by `createSurfaceAdapters` but
  no request is routed through them in this smoke.
- **Live model and human prompt.** No provider, network call or interactive
  approval prompt is involved; all inputs and the clock are deterministic.

## Local verification status

In this worktree on 21 Dec 2026, `dist/` is absent, so the script was checked
with `node --check scripts/parity-smoke.mjs` and executed as
`node scripts/parity-smoke.mjs --json`; it returned the honest SKIP report
(`reason: "dist_missing"`, exit 0). The built path was not executed on this
laptop because local builds and test runs are disallowed by the laptop policy.
The exact CI sequence is:

```bash
npm run build
node scripts/parity-smoke.mjs --json
node scripts/docs-truth.mjs
```

A PASS is only claimed when the script exits 0 with `status: "PASS"` and
`ok: true` from that built run.
