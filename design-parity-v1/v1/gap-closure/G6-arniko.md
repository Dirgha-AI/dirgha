# G6 (+ G4 arniko part) — Arniko as first-class module

Date: 2026-12-10  Machine: Windows host (worktree gap-L4-arniko)  Tip: 1cc6f44 (integ/unified-stack-2026-12-08) + this lane commit (see git log)  Branch: gap/L4-arniko-2026-12-10
Lane: L4  Worker: Muse Ember via OpenRouter (subagent)  Verifier: same-model, not independent — NOT self-verified

## Preflight (mandatory, 02-ACCEPTANCE-EVIDENCE.md)

```text
$ node -p "require('./package.json').version + ' name=' + require('./package.json').name"
2.1.9 name=@dirgha/code
$ node bin/dirgha.mjs --version
@dirgha/code 2.1.9
```

CLI invoked only via repo-local `node bin/dirgha.mjs` / `node dist/cli/main.js`
from the lane worktree. The global `dirgha` on PATH (stale 1.33.24) was not used.

## Audit first — brief claims vs source (verified 10 Dec 2026)

| Brief claim | Source finding |
|---|---|
| Legacy `arniko-bridge` path exists as a parallel route | TRUE. `src/security/arniko-bridge.ts` (320 lines) exported `runArnikoScan`/`toSarifV210`; used by CLI `scan` and two security test files. The module adapter (`src/modules/arniko/index.ts`) never used it (backend-fed document). A third consumer lived in `scripts/dev-server.mjs` loading `dist/security/arniko-bridge.js`. All three now use `src/modules/arniko/local-scan.ts`; the bridge file is deleted. |
| Scanner sets differ 7 / 5 / 3 across CLI/HTTP/MCP/module | NOT REPRODUCED as stated. In this repo: CLI/bridge default = 3 external binaries (`gitleaks, semgrep, trivy`, + optional built-in = 4 valid); HTTP client default = 2 different tools (`opengrep, trufflehog`); runtime hooks = built-in only (1); module adapter = none (backend-supplied); MCP surface = no scan tool found in `src/mcp`. In the separate Arniko service repo: registry = 31 scanners, server `DEFAULT_TOOLS` = 5 (`opengrep, trufflehog, trivy, bandit, betterleaks`), GitHub-Actions template default = 3. No 7-scanner set exists at either tip; the "5" is the external service default. |
| Scanner version persistence is null | WORSE: the legacy bridge persisted no version at all (`ScannerExecutionResult` had no version field); SARIF driver version was a hardcoded `"2.1.2"` (stale vs package 2.1.9). The upstream contract permits `version: null` and its normaliser writes null when an adapter does not know. Local engine now probes `--version` per external scanner and records the package version for the built-in; the module validator requires a non-empty version for completed scanners. |
| Graph paths downgraded to unknown | TRUE on the Dirgha HTTP path: `src/integrations/arniko-client.ts` dropped the service's per-finding `state` (and any `path`/`stateSupport`) plus the whole `scanners` census and `summary`, so a `reachable` finding arrived as an unqualified finding. (Upstream, `GET /:id/contract` also downgrades reachable→unknown by design because it cannot replay the recorded path; that limit lives in the service repo and is not fixable here — Dirgha now preserves what `/findings` reports.) Local findings now carry explicit `state: "present"`, `stateSupport {kind: "scanner_output"}`, `path: null` instead of implying a path claim. |
| Version doctor drifts for arniko | Module default `0.3.0` already aligned with stack preset `^0.3.0`. Drifts found: SARIF driver `2.1.2` vs package `2.1.9` (fixed by reading the package manifest); built-in scanner had no version (fixed, same source). No arniko version claims exist in README/docs (checked). Out-of-scope observed, NOT fixed: `src/gateway/server.ts` and `src/safety/lokahi-crypto.ts` also hardcode `2.1.2` package versions (not arniko surfaces). |

## What shipped in this lane

1. **Legacy bridge retired.** Scan engine moved to `src/modules/arniko/local-scan.ts`;
   `src/security/arniko-bridge.ts` deleted. CLI scan, security tests, and
   `scripts/dev-server.mjs` all consume the module engine. The module adapter
   behind the L1 host contract is the single scan path; the runtime hooks
   (`arniko-hooks.ts`, built-in scanner guard) are a policy guard, not a scan
   route, and are unchanged.
2. **One scan-profile definition.** `src/modules/arniko/scan-profile.ts` is the
   only place scanner/tool sets are defined: `local` profile (built-in +
   gitleaks/semgrep/trivy) for CLI/local execution, `service` profile
   (opengrep/trufflehog/trivy/bandit/betterleaks, mirroring the external
   service's `DEFAULT_TOOLS`) for the HTTP client. CLI `--profile`, modules
   config `arniko.scanners`, and the HTTP client's default tools all resolve
   through it. The two profiles differ by transport, explicitly, from one
   definition — no surface hardcodes a third list.
3. **Complete, honest evidence.**
   - Scanner versions: probed per external scanner; built-in = live package
     version. Completed scanners with a null version are invalid evidence.
   - Malformed scanner output (bad JSON / wrong shape / empty where JSON is
     required) is a failed scanner result (`malformed_output`), never an
     empty-clean list (the legacy parsers silently returned `[]`).
   - Coverage census: requested/completed/skipped/failed counts plus named
     skipped/failed lists (validator checks the lists match the statuses),
     `notLocated` count, and `census.filesScannedByBuiltinSecrets`.
   - Graph paths preserved: HTTP client forwards `state`, `path`,
     `stateSupport`, `scanners`, `summary`; validator rejects
     `reachable`/`exploitable` findings without a recorded path and rejects
     unrecognized states instead of downgrading them.
   - Never clean-from-missing: HTTP `passed` now requires a reported census
     with every scanner completed; CLI scan exits 2 when no scanner completed.
4. **Version doctor to zero arniko drifts.** `auditArnikoVersionDrift()` in
   `scan-profile.ts` (pure, observed-values in). SARIF driver version now
   comes from the package manifest. Doctor tests cover the aligned case
   (0 drifts) and each drift class. Remaining non-arniko `2.1.2` literals
   recorded above, out of lane scope.
5. **Staged artifact (publish NOTHING).** `src/modules/arniko/artifact.ts`:
   deterministic canonical-JSON manifest bytes → `sha256:<hex>` digest pin
   (`ARNIKO_STAGED_ARTIFACT`), following the L1 stack signing pattern
   (`signStackArtifact`). Signature is null with
   `signatureRef: "arniko-release-unassigned"` until a release key signs at
   publish time — publish stays founder-gated after verifier sign-off. The
   module manifest defaults to the staged digest/signer ref; callers may
   still pass explicit values.
6. **Benchmark fixture.** `src/modules/arniko/__tests__/fixtures/small-repo/`
   (clean files committed; the secret file is generated at runtime — see its
   NOTICE.md). Fixture run via repo-local bin is recorded below once built.

## Command

Targeted (ungated):

```text
node_modules\.bin\vitest.cmd run src/modules/arniko src/security/__tests__/arniko-hooks.test.ts src/security/__tests__/arniko-ahimsa-bridge.test.ts src/integrations/__tests__/arniko-client.test.ts --config vitest.offline.config.ts
node_modules\.bin\vitest.cmd run src/modules src/security/__tests__/builtin-secret-scanner.test.ts src/cli/subcommands/__tests__/lazy-manifest.test.ts src/safety/__tests__/lokahi-runtime.test.ts --config vitest.offline.config.ts
```

Heavy gate (turnstile lease): `npm run build`, then repo-local bin fixture
scan + evidence CLI check. Full suite not run in this lane (targeted suites
+ build only); verifier to re-run acceptance on the merged tip.

## Raw output

Targeted suites (before and after the build fix; identical counts):

```text
$ node_modules\.bin\vitest.cmd run src/modules/arniko src/security/__tests__/arniko-hooks.test.ts src/security/__tests__/arniko-ahimsa-bridge.test.ts src/integrations/__tests__/arniko-client.test.ts --config vitest.offline.config.ts
 Test Files  7 passed (7)
      Tests  57 passed (57)
   Duration  15.42s
TEST_EXIT=0

$ node_modules\.bin\vitest.cmd run src/modules src/security/__tests__/builtin-secret-scanner.test.ts src/cli/subcommands/__tests__/lazy-manifest.test.ts src/safety/__tests__/lokahi-runtime.test.ts --config vitest.offline.config.ts
 Test Files  13 passed (13)
      Tests  206 passed (206)
```

Lint (changed files): exit 0, 0 errors (the one warning is
`scripts/dev-server.mjs` being ignored by the eslint config).

Build (turnstile lease `gap-L4`, ACQUIRED 09:54:27Z after queueing behind
`gap-V`; RELEASED after the fixture runs below). First attempt failed
typecheck with 3 errors in the new files (profile record widened to a
union type so `.scanners`/`.tools` did not narrow); fixed by typing each
profile concretely, rebuild:

```text
$ npm run build
> tsc -p tsconfig.json && node scripts/postbuild.mjs && node scripts/patch-ink-text-input.mjs
postbuild: 1 soul + 1 skill doc(s); stripped source-map comments from 466 JS file(s)
BUILD_EXIT=0
```

Benchmark fixture run via repo-local bin (fixture copy in `%TEMP%` under
`D:\Programs\Cache\temp` with `leak.ts` generated at runtime — see the
fixture NOTICE.md; gitleaks/semgrep/trivy are not installed on this host):

```text
$ node bin/dirgha.mjs --version
@dirgha/code 2.1.9

$ node bin/dirgha.mjs scan <fixture> --json --scanners=dirgha-builtin-secrets
{
  "targetDir": "D:\\Programs\\Cache\\temp\\dirgha-l4-fixture-GLpaS5",
  "generatedAt": "2026-12-10T09:59:14.124Z",
  "scannersRequested": ["dirgha-builtin-secrets"],
  "results": [
    {
      "scanner": "dirgha-builtin-secrets",
      "status": "completed",
      "findings": [
        {
          "scanner": "dirgha-builtin-secrets",
          "ruleId": "builtin-aws-access-key",
          "message": "AWS Access Key ID detected (AKIAIO…PLE)",
          "severity": "error",
          "file": "leak.ts",
          "line": 1,
          "state": "present",
          "stateSupport": { "kind": "scanner_output", "ref": "dirgha-builtin-secrets" },
          "path": null
        }
      ],
      "detail": "dirgha-builtin-secrets scanned 3 file(s) (1 finding(s))",
      "version": "2.1.9",
      "filesScanned": 3
    }
  ],
  "totalFindings": 1,
  "executedCount": 1,
  "skippedCount": 0,
  "failedCount": 0
}
EXIT=1 ELAPSED_MS=1694

$ node bin/dirgha.mjs scan <fixture>            # default local profile
  [COMPLETED] dirgha-builtin-secrets v2.1.9: dirgha-builtin-secrets scanned 3 file(s) (1 finding(s))
    - (error) builtin-aws-access-key @ leak.ts:1: AWS Access Key ID detected (AKIAIO…PLE)
  [SKIPPED_CLI_MISSING] gitleaks: gitleaks CLI not found on PATH; install gitleaks to enable real gitleaks scanning
  [SKIPPED_CLI_MISSING] semgrep: semgrep CLI not found on PATH; install semgrep to enable real semgrep scanning
  [SKIPPED_CLI_MISSING] trivy: trivy CLI not found on PATH; install trivy to enable real trivy scanning
Summary: 1 executed, 3 skipped (CLI missing), 0 failed, 1 finding(s).
DEFAULT_PROFILE_EXIT=1

$ node bin/dirgha.mjs scan <fixture-without-leak.ts> --scanners=dirgha-builtin-secrets
  [COMPLETED] dirgha-builtin-secrets v2.1.9: dirgha-builtin-secrets scanned 2 file(s) (0 finding(s))
Summary: 1 executed, 0 skipped (CLI missing), 0 failed, 0 finding(s).
CLEAN_EXIT=0
```

Evidence export/verify roundtrip including scan evidence (seeded a signed
ledger receipt whose `arniko.findings/2` reference digest came from a real
fixture scan via the built dist APIs, exported the bundle, then verified
with the repo-local bin; tamper flips the scan digest):

```text
$ node <seed script using dist EvidenceLedger + local-scan>
scanDigest=sha256:322e8f6050bcc2868afc119b397303c4807492a41c2566b18728ec6960dc83cb
findings=1 scannerVersion=2.1.9
receipts=1
SEED_EXIT=0

$ node bin/dirgha.mjs evidence verify --in <fixture>/bundle.json --key <fixture>/pubkey.pem
{
  "ok": true,
  "errors": [],
  "verified": 1
}
BIN_VERIFY_EXIT=0

$ <tamper: replace arniko.findings/2 digest with sha256:bbb…>
$ node bin/dirgha.mjs evidence verify --in <fixture>/bundle.json --key <fixture>/pubkey.pem
{
  "ok": false,
  "errors": [
    "checkpoint headDigest mismatch",
    "checkpoint chainDigest mismatch",
    { "index": 0, "errors": ["tampered field: evidenceRefs", "signature verification failed"] }
  ],
  "verified": 0
}
TAMPER_VERIFY_EXIT=1
```

The same roundtrip is automated in
`src/modules/arniko/__tests__/evidence-roundtrip.test.ts` (scan → document
→ module host → canonical receipt → bundle parse → verify → host verify →
tamper rejects).

## G4 (arniko part)

G4 is version ambiguity across modules. For arniko: the module manifest
version (`0.3.0`, now the single `ARNIKO_MODULE_VERSION` constant), the stack
preset constraint (`^0.3.0` / `none`), the SARIF driver version (package
manifest), the built-in scanner version (package manifest), and the staged
artifact digest are now all derived from, or checked against, one definition
in `scan-profile.ts`/`artifact.ts`. `auditArnikoVersionDrift` returns zero
drifts for the aligned in-repo surfaces (test: `scan-profile.test.ts`).
The external Arniko service has its own version line in its own repo
(0.2.3 at audit time) — that is the service's release train, founder-gated,
not changed here.

## Limits / not done

- No publish, no GitHub push, no deploy. Artifact is staged metadata only.
- External service repo (`D:\Projects\Public\arniko\public`) not modified:
  its `/contract` reachable→unknown downgrade and `version: null` allowance
  remain upstream facts, documented above.
- Full test suite and Linux (`dirgha-server`) run not done in this lane;
  targeted Windows suites + build only. Verifier acceptance pending.
- `src/gateway/server.ts` / `src/safety/lokahi-crypto.ts` stale `2.1.2`
  package literals observed, not fixed (outside arniko scope).
