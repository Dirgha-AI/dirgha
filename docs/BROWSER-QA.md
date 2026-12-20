# Browser QA journey loop

`dirgha browser-qa` walks a critical user journey in a real headless Chromium
against a local fixture web app, captures screenshot/console/DOM evidence on
failure, writes a failing regression test, and stages an approval-gated draft
fix in an isolated git worktree. It never pushes and never applies a patch
without an approval record bound to the patch SHA-256.

## Fixture app

`fixtures/browser-qa/` is a tiny module-script storefront served by an in-repo
`node:http` server bound to `127.0.0.1` on an ephemeral port:

- `index.html` — shell page
- `app.js` — login -> add item -> checkout flow
- `cart.js` — `checkoutTotal(items)`, containing the seeded defect (reads an
  unpopulated `order.totals` object, throwing a `TypeError` during checkout)

Default journey (`checkout-happy-path`):

1. navigate `/login`
2. type email + password
3. click `#login-submit`
4. assert inventory heading contains `Inventory`
5. click `#add-item` and assert cart count is `1`
6. click `#checkout`, click `#confirm-order`
7. assert `#order-status` equals `Order confirmed` and `#order-total` equals `$19.00`

With the seeded defect, the journey fails at `assert-order-status`; the page
exception (`Cannot read properties of undefined (reading 'totals')`) is
captured in the console log. The fixed fixture passes every step.

## Running

```bash
dirgha browser-qa run --fixture --out /tmp/bqa-run --repo . --json
dirgha browser-qa approve /tmp/bqa-run/run.json --approver you@example.test \
  --out /tmp/bqa-run/approval.json
dirgha browser-qa apply /tmp/bqa-run/run.json --approval /tmp/bqa-run/approval.json --repo .
dirgha browser-qa push
```

`run` starts the fixture app by default (or pass `--url <loopback-url>`; only
`localhost`, `127.0.0.1` and `::1` http(s) targets are accepted). Exit codes:
`0` passed, `1` failed, `2` unavailable.

`approve` writes a `dirgha.browser-qa.fix-approval.v1` record bound to the
proposal id and patch SHA-256. `apply` refuses without an approved record,
with a denied record, a mismatched proposal/patch hash, a failed verification
state, a tampered patch, unsafe changed paths, or a failing `git apply --check`.
`push` is always refused (`pushed: false`); git commands are restricted to the
allowlist `worktree | diff | apply | rev-parse | status | ls-files`.

## Failure artifacts

`run.json` always records status, browser availability, per-step results, and
console/page errors. On failure:

- `evidence/failure.png` — full-page screenshot (PNG)
- `evidence/console.json` — captured console/pageerror/log entries
- `evidence/dom.html` — DOM snapshot at the failing step
- `evidence/evidence.json` — failing step, detail, URL, and SHA-256 + byte
  counts for each evidence file, plus its own SHA-256
- `regression/<journey>.regression.test.mjs` — standalone `node:test` file
  reproducing the checkout defect against the fixture module; it fails on the
  buggy fixture and passes after the fix (`node --test <file>`)
- `fixProposal` in `run.json` — draft fix staged in an isolated worktree:

```bash
git worktree add -b browser-qa/fix-<rule>-<id> <worktree> HEAD
# apply exact snippet replacement, then git diff --unified=3
# verify: node --test <regression test> with BROWSER_QA_FIXTURE_DIR=<worktree fixture dir>
```

The proposal state is `draft_awaiting_approval` only when verification passed
in the worktree; otherwise it is `draft_rejected_verification_failed` or
`draft_unverified` and cannot be approved. If no rule matches the failing
step, the run reports `fixStatus: "not_applicable"` with evidence and the
regression test only — no fake fix is invented.

The pass path writes no evidence directory, no regression test, and no fix.

## Chromium and honesty

The runner drives Chromium over CDP using only Node 22 built-ins
(`child_process`, `fetch`, global `WebSocket`) — no Playwright dependency. It
resolves `DIRGHA_CHROMIUM_PATH`, `--chromium`, Playwright's cached Chromium
binaries, then real system Chromium binaries (shell-script wrappers are
skipped). When no executable is available, `run` returns
`status: "unavailable"` with `browser.reason: "chromium_not_found"` (exit 2),
no steps, no evidence, and no fix. Launch timeout is 15s, commands time out at
8s, and cleanup terminates the browser process group and removes the temporary
profile directory so no orphan Chromium process survives a run.

## Audit

When `--audit-file <jsonl>` is supplied (otherwise `~/.dirgha/audit/events.jsonl`),
the loop appends `browser_qa.fix.proposed`, `browser_qa.fix.apply_refused`, and
`browser_qa.fix.applied` entries; every entry records `pushed: false`.

## Tests

```bash
npx vitest run --config vitest.offline.config.ts src/browser-qa/__tests__/browser-qa.test.ts
npx vitest run --config vitest.offline.config.ts src/cli/subcommands/__tests__/browser-qa.test.ts
npx tsc --noEmit -p tsconfig.json
```
