# Good first issues (seed backlog)

**This is a backlog seed, not a list of open GitHub issues.** These tasks become
GitHub issues only after a maintainer creates and labels them (`good first
issue`). File paths below were checked against the repository on 2026-12-18.
Before starting, comment on the GitHub issue or open one referencing the seed;
do not start a large change without a quick scope check.

General gates for every task: `npm run lint`, `npm run typecheck`,
`npm run build`, `npm test` (and `cargo test --workspace` if Rust is touched).
Sign off commits with `git commit -s`.

## 1. Fix Node.js version guidance in the Windows install guide

- **Why it matters:** `docs/windows-installation.md` says Node.js 18 or later,
  while the README and contributing guide require Node.js 22 or newer.
- **Where to start:** `docs/windows-installation.md` (Node.js version section),
  `README.md`.
- **Acceptance criteria:** the guide states Node.js 22 or newer consistently,
  recommends a supported LTS line, and no other install instructions
  contradict it.
- **Size:** S

## 2. Align `docs/support.md` with `SUPPORT.md` and the Discussions status

- **Why it matters:** the older support doc still links GitHub Discussions even
  though the repository has Discussions disabled, and it asks for `dirgha
  doctor` rather than `dirgha doctor --json`.
- **Where to start:** `docs/support.md`, `SUPPORT.md`.
- **Acceptance criteria:** `docs/support.md` points to `SUPPORT.md` for the
  canonical guidance, does not link a disabled Discussions page, asks for
  `dirgha doctor --json`, and keeps the security email guidance.
- **Size:** S

## 3. Add worked `--json` examples to `docs/EXIT-CODES.md`

- **Why it matters:** the document describes the envelope but gives no complete
  success and failure examples for the migrated verbs.
- **Where to start:** `docs/EXIT-CODES.md`, `src/cli/json.ts`,
  `src/cli/json.test.ts`.
- **Acceptance criteria:** adds one success example and one failure example
  (including `hint`) matching `src/cli/json.ts`, notes that key order is fixed,
  and does not claim streaming verbs use the envelope.
- **Size:** S

## 4. Document custom OpenAI-compatible providers in `docs/getting-started.md`

- **Why it matters:** `src/providers/custom-provider.ts` loads user-defined
  providers from `~/.dirgha/providers.json`, but the getting-started guide
  only covers hosted keys and Ollama.
- **Where to start:** `src/providers/custom-provider.ts`,
  `src/providers/index.ts`, `docs/getting-started.md`.
- **Acceptance criteria:** a short section documents the `providers.json`
  array fields (`id`, `label`, `baseUrl`, `apiKey`, `models`, capability
  flags) and shows a minimal example without real keys.
- **Size:** M

## 5. Add tests for malformed `providers.json` inputs

- **Why it matters:** `loadCustomProviders()` silently falls back to an empty
  map on bad input; tests should pin that behaviour so a change cannot throw at
  startup.
- **Where to start:** `src/providers/custom-provider.ts`,
  `src/providers/__tests__/extra-and-custom-providers.test.ts`.
- **Acceptance criteria:** tests cover missing file, non-array JSON, entries
  with no `id`, and a valid entry; all stay offline and restore any mocked
  `fs`/`os` state.
- **Size:** S

## 6. Add `parseFlags` tests for repeated flags and empty `--flag=` values

- **Why it matters:** `src/cli/flags.ts` has strict parsing rules; repeated
  flags and `--model=` edge cases are not pinned by tests.
- **Where to start:** `src/cli/flags.ts`, `src/cli/__tests__/flags.test.ts`.
- **Acceptance criteria:** tests assert documented behavior for a repeated
  value flag, a repeated boolean flag, and `--model=` (empty value), and pass
  under `npm test`.
- **Size:** S

## 7. Add `redactText` edge-case tests for support bundles

- **Why it matters:** support bundles are shared publicly in issues; redaction
  regressions would leak secrets or home paths.
- **Where to start:** `src/cli/support-bundle.ts`,
  `src/cli/__tests__/support-bundle.test.ts`.
- **Acceptance criteria:** tests cover multiple secret-shaped tokens in one
  line, a token next to punctuation, and ordinary prose staying unchanged;
  existing redaction tests still pass.
- **Size:** S

## 8. Add cron parser tests for day-of-month/day-of-week rules and range steps

- **Why it matters:** `parseCronSchedule` and `nextRunAt` implement Vixie-cron
  OR semantics when both day fields are restricted, and range steps; only a
  few cases are covered today.
- **Where to start:** `packages/control-plane/src/automations/schedule.ts`,
  `packages/control-plane/test/automations.test.ts`.
- **Acceptance criteria:** tests pin OR vs AND matching for restricted day
  fields, `5-10/2` stepping, and a step past the hour boundary; tests use a
  fixed `Date` and stay timezone-independent where possible.
- **Size:** M

## 9. Add UTF-8 streaming boundary tests for desktop live text

- **Why it matters:** `desktop/src/app/liveText.ts` tracks byte offsets, so
  multi-byte characters and overlapping deltas are the risky cases.
- **Where to start:** `desktop/src/app/liveText.ts`,
  `desktop/src/app/liveText.test.ts`.
- **Acceptance criteria:** tests cover a multi-byte character split across a
  delta boundary, an overlap that begins mid-character, and `streamedBytes`
  for reasoning channels; run with the desktop test command.
- **Size:** M

## 10. Export and test update-check helpers

- **Why it matters:** `src/cli/update-check.ts` has no test file, and its env
  opt-out and version comparison are pure logic that can regress silently.
- **Where to start:** `src/cli/update-check.ts`, new
  `src/cli/__tests__/update-check.test.ts`.
- **Acceptance criteria:** export `isSemverNewer` (or extract a pure helper),
  test `isUpdateCheckDisabled` for unset, `"1"`, `"true"`, and `"0"`, and test
  major/minor/patch comparisons and non-semver fallback; no network calls.
- **Size:** S

## 11. Add a `dirgha doctor` troubleshooting FAQ entry

- **Why it matters:** users often paste a failing doctor run without knowing
  what the checks and exit codes mean.
- **Where to start:** `src/cli/subcommands/doctor.ts`, `docs/support.md`,
  `docs/EXIT-CODES.md`.
- **Acceptance criteria:** documents that `dirgha doctor --json` emits one JSON
  envelope line, explains exit code 0 vs 1 and what a DEGRADED result means,
  and keeps the existing support-doc tone.
- **Size:** S

## 12. Improve the unknown-trigger error in `validateSchedule`

- **Why it matters:** an unknown automation trigger type currently throws
  `Unknown trigger type "x"` without listing the valid values.
- **Where to start:** `packages/control-plane/src/automations/schedule.ts`,
  `packages/control-plane/test/automations.test.ts`.
- **Acceptance criteria:** the error names the valid trigger types (`interval`,
  `cron`, `webhook`), an existing/added test asserts the message, and no
  behavior changes for valid inputs.
- **Size:** S

## 13. Add contributor and support cross-links to `docs/getting-started.md`

- **Why it matters:** newcomers finish the quickstart without a path to
  support, governance or contribution docs.
- **Where to start:** `docs/getting-started.md`, `CONTRIBUTING.md`,
  `SUPPORT.md`, `GOVERNANCE.md`, `docs/community/CONTRIBUTOR-LOOP.md`.
- **Acceptance criteria:** the "Go further" list links the contributing guide,
  support guide, governance model and good-first-issue seed list, and every
  local link target exists.
- **Size:** S

## 14. Add a provider API-key setup table to `docs/getting-started.md`

- **Why it matters:** users have to dig through source to find which
  environment variable enables each supported hosted provider.
- **Where to start:** `src/cli/subcommands/doctor.ts` (`PROVIDER_PROBES`),
  `src/providers/index.ts`, `docs/getting-started.md`.
- **Acceptance criteria:** a compact table lists supported hosted providers
  and their environment variable names, matches the provider probes in
  `doctor.ts`, and includes no real keys.
- **Size:** S
