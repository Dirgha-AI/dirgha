# G9 - Signed offline policy bundle (expiry + revocation + partition refusal)

Date: 2026-12-10  Machine: DESKTOP-JD31HB0 (Windows, node v24.12.0)  Tip before lane work: `d8d63df` (see G8-approvals.md preflight; branch already at integ tip, tree clean)
Lane: L8 (continuation)  Worker: Muse Ember via OpenRouter  Verifier: not independent (same-model; self-verification explicitly not claimed)

## Design

`src/safety/offline-policy.ts` (new). Bundle format `dirgha.offline-policy.v1`: `issuer`, `bundleId`, `policyVersion`, `issuedAt`, `expiresAt`, opaque object `policy` payload, embedded `revocations` (predecessor bundle ids / policy versions). Signing/verification reuse the existing RFC-8785 JCS + Ed25519 envelope (`signManifestEd25519` / `verifyManifestEd25519` in `lokahi-crypto.ts`, including fail-closed `alg` dispatch) — no new signature scheme.

Semantics (threat T7): a partition never grants authority. `evaluateOfflineAct` is the act-time gate — partitioned + valid signed bundle acts under that bundle only; partitioned + missing/expired/revoked/invalid bundle refuses with `offline_partition_refused:<reason>`. Revocation is checked from two sources at act time (caller-supplied external list, authoritative; and the bundle's own embedded list, so a self-revoking bundle refuses). `requireRevocationList: true` makes a missing list a refusal (`revocation_list_unavailable`) instead of an implicit empty list. Expiry is mandatory (`expiresAt` required, after `issuedAt`); issuance refuses configurations that could never verify (empty issuer/id/version, non-positive TTL).

CLI wiring (`src/cli/subcommands/policy.ts`): `dirgha policy offline-sign --key=… --issuer=… --bundle-id=… --policy-version=… --policy=<file.json> [--ttl=86400] [--revoke=id,id] [--out=…]` and `dirgha policy offline-verify <bundle.json> --pubkey=… [--revoke=id,id] [--require-revocation-list]` (exit 0 usable / 1 refused).

## Tests

`src/safety/__tests__/offline-policy.test.ts` (new) — 8 tests: valid passes online and partitioned; expired refuses (verify + partitioned act reason); revoked refuses via external list by bundle id and by policy version, and via self-revoking bundle; partition with missing bundle refuses `offline_partition_refused:offline_policy_missing`; partition with untrusted issuer key refuses; tampered payload / wrong issuer / missing required revocation list / no trusted issuer refuse; not-yet-valid and malformed validity window refuse; issuance validation; CLI sign->verify round-trip, revoked verify exits 1, `--require-revocation-list` without a list exits 1.

## Commands and raw output

Targeted (ungated), post-build (exit 0):

```
node_modules\.bin\vitest.cmd run src/safety/__tests__/approval-contract.test.ts src/safety/__tests__/offline-policy.test.ts src/safety/__tests__/lokahi-conformance.test.ts --config vitest.offline.config.ts

 Test Files  3 passed (3)
      Tests  30 passed (30)
targeted_exit=0
```

CLI smoke via the built repo-local bin (temp dir `D:\Programs\Cache\temp\opencode\gap-L8-smoke`):

```
node ./bin/dirgha.mjs policy keygen --out=...keys --name=issuer
  -> Generated Ed25519 policy signing keypair ... SHA-256: 3c2d3125...061f
node ./bin/dirgha.mjs policy offline-sign --key=...issuer.private.pem --issuer=acme-policy-authority --bundle-id=smoke-1 --policy-version=policy-v1 --policy=...policy.json --ttl=86400 --revoke=smoke-0 --out=...bundle.json
  -> { "bundleVersion": "dirgha.offline-policy.v1", "issuer": "acme-policy-authority", "bundleId": "smoke-1", ... }
  sign_exit=0
node ./bin/dirgha.mjs policy offline-verify ...bundle.json --pubkey=...issuer.public.pem --json
  -> { "usable": true, "reason": "offline_policy_valid", "bundleId": "smoke-1", "policyVersion": "policy-v1", "issuer": "acme-policy-authority" }
  verify_exit=0
node ./bin/dirgha.mjs policy offline-verify ...bundle.json --pubkey=...issuer.public.pem --revoke=smoke-1
  -> Offline Policy Bundle: REFUSED (offline_policy_revoked)
  revoked_exit=1
```

## Heavy gate (turnstile-acquired, shared with G8)

Acquire waited behind `gap-V` (holder) and `gap-L4` (queue head, pid-alive), then `ACQUIRED owner=gap-L8` (exit 0); released after the runs below (`RELEASED`, exit 0).

```
npm run build  -> build_exit=0
    > tsc -p tsconfig.json && node scripts/postbuild.mjs && node scripts/patch-ink-text-input.mjs
    postbuild: 1 soul + 1 skill doc(s); stripped source-map comments from 468 JS file(s)
npm run lint   -> lint_exit=0   (eslint src bin)
node --test ./bin/dirgha.test.mjs -> tests 18, pass 18, fail 0, exit 0
npm test       -> test_exit=1
    Test Files  13 failed | 155 passed (168)
          Tests  129 failed | 1922 passed | 38 skipped (2089)
    Duration 636.63s
```

The 129 failures are in 13 files, none under `src/safety` and none in the policy CLI: `src/gateway/__tests__/audit-ledger.test.ts` (44), `src/gateway/__tests__/gateway-stabilization.test.ts` (16), `src/__tests__/agent-a2a.test.ts` (15), `src/__tests__/agent-mailbox.test.ts` (11), `src/__tests__/regression-smoke.test.ts` (8), `src/__tests__/sync-index.test.ts` (8), `src/__tests__/graph.test.ts` (7), `src/__tests__/transaction.test.ts` (5), `src/__tests__/kb-search.test.ts` (4), `src/__tests__/db-workspace-info.test.ts` (4), `src/__tests__/regression.test.ts` (3), `src/utils/__tests__/url-guard-and-fs.test.ts` (2), `src/__tests__/fleet-dag-ask.test.ts` (2). Root causes sampled directly: (1) `Error: Could not locate the bindings file` for `better-sqlite3` (`node_modules/better-sqlite3/.../better_sqlite3.node` absent for node 24.12.0/win32-x64 in this worktree — verified by re-running `agent-mailbox.test.ts`: 11 failed, same binding error, exit 1); (2) Windows ACL `Exception calling "SetAccessControl" ... Attempted to perform an unauthorized operation` in gateway/fs tests. These are environment failures in an optional native dependency and ACL-restricted paths, in code this lane did not touch. A same-tip baseline run without this lane's changes was not performed (full suite ≈10.6 min under the turnstile); the failure signatures are import/native-binding and ACL errors, not assertion regressions in changed code. **Linux suite re-run: not performed — Unverified.**

Note: `npm test` chains vitest && bin tests, so the vitest exit 1 meant bin tests did not run inside `npm test`; they were run separately above (18/18, exit 0).

## Limitations / not done

- Revocation enforcement is shipped at verify/act time against a caller-supplied list and/or the bundle's embedded list. What remains **Prepared**: a revocation-list distribution/refresh mechanism (fetching/signing successive lists and their staleness policy) — exact remaining step is a signed revocation-list envelope + refresh cadence wired into `evaluateOfflineAct` callers; until then `requireRevocationList` is the fail-closed opt-in for deployments that need a known-current list.
- No caller in the runtime yet invokes `evaluateOfflineAct` (same Prepared plumbing step as G8's runtime tickets): the gate, CLI, and tests ship; wiring into the permission engine is follow-up work, not claimed here.
- "Works offline" is claimed only in the qualified sense of `03-CUSTOMER-PROTECTION.md` §4: signed bundle, unexpired, unrevoked, trusted issuer — otherwise refusal.
