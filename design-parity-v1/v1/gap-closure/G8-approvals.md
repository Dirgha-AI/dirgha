# G8 - Unified approval contract (digest + m-of-n quorum + expiry)

Date: 2026-12-10  Machine: DESKTOP-JD31HB0 (Windows, node v24.12.0)  Tip before lane work: `d8d63df` on `integ/unified-stack-2026-12-08` (branch `gap/L8-security-2026-12-10` already at that merge commit; verified `git fetch gitea integ/unified-stack-2026-12-08` -> FETCH_HEAD `d8d63df3895166838b10ebe6000ddd194c97bb14`, `HEAD..FETCH_HEAD` empty, tree clean — no merge was needed and none was invented)
Lane: L8 (continuation)  Worker: Muse Ember via OpenRouter  Verifier: not independent (same-model; self-verification explicitly not claimed)

## Preflight (repo-local bin only)

```
node --version            -> v24.12.0
node ./bin/dirgha.mjs --version -> @dirgha/code 2.1.9   (matches package.json; PATH dirgha 1.33.24 not used)
git status --porcelain    -> clean at start
```

## 900s search verdict (searched before designing)

The 900s quorum path **exists in Lokahi Python** at tip `355ff48` (`D:\Projects\Public\lokahi`), and a 900s single-approver path exists Dirgha-side in the integrations package. It does **not** exist in Dirgha `src/` (only the 45s path and a strict-mode refusal string mentioning quorum):

| Where | Evidence (file:line) | Semantics |
|---|---|---|
| Lokahi gateway window | `tools/mcp_stdio_proxy.py:308` `DEFAULT_APPROVAL_WINDOW_SECONDS = 900`; `:1297` `closes = opened + self.approval_window_seconds`; `:1626` cutoff test at `now + 900` -> `non_response` | First sight opens the window; retrying does not reset it; at/after close with quorum short -> FORBIDDEN `non_response` |
| Lokahi consent framework | `tools/lokahi_consent.py:166` `class Threshold` (`m=2, n=3` default, docstring :13-15); `:332` `check_consent`; digest filter :378, expiry filter :384, quorum count :415, dissent veto :418, timeout veto :434-447, quorum_met :450 | m-of-n **distinct-operator Ed25519 signatures on the exact action digest**; silence = veto; conflict-of-interest exclusions |
| Lokahi spec | `docs/SPEC.md:22` (`approval_window_seconds` default 900); `:60` Rule 15; `:118` gateway clock owns timeouts | Same semantics documented |
| Lokahi engine | `tools/lokahi.py:647` `approval_window_seconds` field; `:1274-1332` quorum/Rule 15 counting | Engine-level quorum counting |
| Dirgha integrations | `packages/integrations/src/approvals.mjs:34` `DEFAULT_APPROVAL_TTL_SECONDS = 900`; `:74` `verifyApproval`; `packages/integrations/src/policy.mjs:157`; `packages/integrations/src/mcp.mjs:123` | Single-approver HMAC four-eyes record, 900s default TTL, expiry/self-approval/binding checks — **no quorum** |
| Dirgha 45s path (preserved) | `crates/lokahi-gate/src/lib.rs:38` `AHIMSA_TIMEOUT_MS = 45_000` (used :604, :802); `src/safety/lokahi-conformance.ts:175` `ttlSeconds ?? 45` (capped 1..3600); `src/sdk/gate.ts:107` strict-mode refusal naming "disjoint steward quorum" but with no quorum counter | 45s single-approver S2 ticket (Ed25519, digest-bound, replay + self-approval checks in `verifyS2ApprovalToken`) |

Cross-repo contract note: semantics align, digest bytes do **not**. Lokahi Python's digest is over manifest + action + round nonce (`compute_action_digest`, filter at `lokahi_consent.py:369,378`); Dirgha's S2 `actionHash` is SHA-256 of RFC-8785 JCS `{tool, input}` (`computeActionHash`, `lokahi-conformance.ts:158-160`). Tickets must not be presented across repos. Per the brief, Lokahi internals were not rewritten; the Dirgha-side contract below implements the shared semantics.

## Implementation

- `src/safety/approval-contract.ts` (new) — `verifyUnifiedApproval` / `createUnifiedApprovalTicket` layered on the existing S2 primitives (`createS2ApprovalToken`, `verifyS2ApprovalToken`, `computeActionHash`): exact digest binding; m-of-n distinct approvers (distinct id **and** distinct key fingerprint; id->key binding enforced by verifying against only the registered key for that approver id); requester/agent exclusion; ticket lifetime must fit the configured TTL; optional window (`windowOpenedAt` + ttl, close = `approval_window_closed_non_response`); shared-nonce replay refusal. Refusal reasons name the binding constraint (`approval_digest_mismatch`, `approval_expired`, `approval_outside_configured_window`, `insufficient_quorum:<met>/<required>`, `s2_approval_replay_detected`, `s2_self_approval_forbidden`, ...).
- Presets as configuration, one code path: `APPROVAL_CONFIG_SINGLE_45S = {m:1, n:1, ttlSeconds:45}` (historic path preserved), `APPROVAL_CONFIG_QUORUM_900S = {m:2, n:3, ttlSeconds:900}` (mirrors Lokahi defaults above). TTL cap 3600s matches the S2 issuer cap, so an unsatisfiable config is refused instead of silently clamped.
- `src/safety/lokahi-conformance.ts` — optional injected `approvalVerifier` on `ConformanceEvaluationInput`; irreversible tools use it when supplied, legacy single-ticket path unchanged when absent (no import cycle: the contract builds on conformance, conformance stays dependency-free of it).
- `src/safety/index.ts` — exports for both new modules.
- `src/safety/__tests__/approval-contract.test.ts` (new) — 13 tests: 45s preset passes at +44s / expires at +46s; valid 2-of-3 at +840s; insufficient quorum; digest mismatch (single and mixed); expired at +901s; window-close at exactly opened+900s; over-long ticket lifetime refused under the 45s config; duplicate approver / same key under two ids counts once; requester and agent-key exclusion; unregistered approver + bad configs; replay across calls via shared nonce store; pre-window ticket excluded; conformance-evaluator injection (pass and `insufficient_quorum` refusal).

## Commands and raw output

Targeted (ungated), post-build re-run (exit 0):

```
node_modules\.bin\vitest.cmd run src/safety/__tests__/approval-contract.test.ts src/safety/__tests__/offline-policy.test.ts src/safety/__tests__/lokahi-conformance.test.ts --config vitest.offline.config.ts

 Test Files  3 passed (3)
      Tests  30 passed (30)
targeted_exit=0
```

Whole safety directory (ungated, exit 0):

```
node_modules\.bin\vitest.cmd run src/safety/__tests__ --config vitest.offline.config.ts

 Test Files  15 passed (15)
      Tests  139 passed (139)
exit=0
```

Heavy gate (turnstile `ACQUIRED owner=gap-L8`, released after — see G9 file for the shared full-suite paragraph; the full run's 129 failures are in 13 unrelated files, none in `src/safety`):

```
npm run build   -> build_exit=0  (tsc + postbuild: stripped source-map comments from 468 JS file(s))
npm run lint    -> lint_exit=0   (eslint src bin, no findings)
node --test ./bin/dirgha.test.mjs -> tests 18, pass 18, fail 0 (exit 0)
```

## Limitations / not done

- Runtime plumbing is **Prepared, not shipped**: `createRuntimePermissionEngine` (`lokahi-runtime.ts`) does not yet accept tickets (ToolCall carries none), and `dirgha policy approve` still mints only the legacy single ticket. Exact remaining step: thread `tickets + trustedApprovers + config` through the runtime engine's irreversible branch (the conformance injection point shipped here is the seam to use).
- Digest bytes are Dirgha's S2/JCS digest; cross-repo ticket presentation to Lokahi Python remains incompatible by design (see contract note above). A shared digest definition would be a cross-repo change in both repos, out of this lane's scope.
- Quorum is approval-counting over S2 tickets; it is not FROST/threshold signing (same as Lokahi's `lokahi_consent.py` design).
- The full Windows suite is not green (see G9 evidence): 129 failures in 13 files root-caused to a missing `better-sqlite3` native binding and Windows ACL `SetAccessControl` unauthorized operations in this worktree environment. No failing file is under `src/safety` or the policy CLI. Linux re-run not performed in this lane — **Unverified** there.
