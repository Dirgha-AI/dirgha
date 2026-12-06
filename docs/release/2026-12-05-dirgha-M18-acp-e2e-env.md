# dirgha-M18-acp-e2e-env — correction to the "13 environment failures" caveat

The v2.1.4 changelog entry records, at the time it was written:

> The full suite additionally has 13 environment failures (ACP, demo and e2e
> need a built `dist/safety` CLI) that reproduce on the untouched base.

That entry is history and is not edited. This note is the correction.
M18 makes the three slices self-contained: the test harness in
`packages/control-plane/test/built-cli.ts` builds the prerequisite CLI
artifact with the repository's own `npm run build` when `dist/` is missing
(no new dependency), serialised across the parallel `node --test` file
processes. Only where building is genuinely impossible in the test
environment does a dependent test skip, and then only with the
machine-readable reason `needs_built_cli`. No assertion is weakened when
the artifact is present, and no product behaviour changes.

## Exact counts (dirgha-server, fresh `git archive`)

Verified on `dirgha-server` (Node v22.23.5) from a fresh `git archive`
with no `dist/`, running `npm run test:control-plane`:

- Before (base `1678be5`): 406 tests, 393 pass, **13 fail**, 0 skipped —
  the 10 ACP tests (missing-build assertion on `dist/safety`), the 2 demo
  tests and the 1 e2e chain test (503 `demo_cli_unavailable`, missing
  `dist/cli/main.js`).
- After: **409 tests, 409 pass, 0 fail, 0 skipped**, exit 0 (406 existing
  tests plus the 3 guard tests in `skip-allowlist.test.ts`). The harness
  built `dist/` itself; the normal server run needs no skip at all.
- Skip reasons after: none in the normal run. Exercising the fallback
  with an unbuildable `DIRGHA_CLI_ROOT` on the same four files gives
  17 tests, 3 pass, 0 fail, 14 skipped — every skip carrying the
  `needs_built_cli:` reason prefix, counted separately from passes.

`test/skip-allowlist.test.ts` is the suite-level guard: it fails when a
test file skips for a reason not in the allow-list (`needs_built_cli`),
and asserts the ACP/demo/e2e gates remain in place, so new silent skips
cannot creep in.
