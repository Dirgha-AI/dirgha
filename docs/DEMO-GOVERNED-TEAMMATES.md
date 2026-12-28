# Governed AI teammates — the 10-minute hero path (UN10)

<!-- evidence: scripts/hero-demo.test.mjs -->

`npm run hero-demo` runs the hero wedge end to end from a **fresh temporary
HOME and a fresh temporary git repository**, fully offline, with a
deterministic scripted provider (no API keys, no network, no build step):

```bash
npm run hero-demo
# or directly:
node --disable-warning=ExperimentalWarning scripts/hero-demo.mjs
```

Machine-readable output (single JSON object on stdout):

```bash
node --disable-warning=ExperimentalWarning scripts/hero-demo.mjs --json
```

Keep the temporary HOME / project / receipts for inspection:

```bash
node --disable-warning=ExperimentalWarning scripts/hero-demo.mjs --keep
node --disable-warning=ExperimentalWarning scripts/hero-demo.mjs --out /tmp/hero-run
```

Run the targeted test:

```bash
npm run test:hero-demo   # node --test scripts/hero-demo.test.mjs, ~15s
```

## Requirements

- Node.js 22+ (the repository's `engines.node` floor; the demo uses
  `node:sqlite` and Node's built-in TypeScript type transform).
- `git` on `PATH`.
- A repository checkout. The script runs TypeScript sources directly through
  `scripts/hero-demo-loader.mjs` (Node's built-in type transform), so it needs
  no `dist/` build and adds **no new runtime dependency**.

The script overrides `HOME`/`USERPROFILE` for its own process and every child
process to the temporary directory it creates. Your real `~/.dirgha` is never
used, and the temporary directory is removed on exit unless `--keep` or
`--out` is passed.

## Expected output

Each step prints a `[PASS] <step-id>` or `[FAIL] <step-id>` line the moment it
finishes, so a run shows progress instead of a blank terminal; the full
checklist with step titles and details is printed once at the end. `--json`
streams nothing and emits only the result object.

```text
dirgha hero demo — governed AI teammates (UN10)
fresh temp HOME + temp git repo · offline · deterministic scripted provider · no API keys

[PASS] offline-demo       Offline `dirgha demo` proof
       status=PASS checks=7/7 receipt=522f9180 tamper-refused=yes
[PASS] init-project       Init/open fresh temp git project
       git repo ready (2 commits), DIRGHA.md 476 bytes, working tree clean
[PASS] avatar-team        Create Avatar team from engineering templates
       team "Release Response Team" with 3 members: Code Review Lead (captain), CI Triage Engineer (specialist), Release Captain (specialist)
[PASS] governed-task      Scripted task: policy gate, approval, audit entry
       stop=end_turn, policy decisions=4 (write+shell require approval), approvals=2 (harness auto-approve once), audit entries=10
[PASS] diff-and-verify    Show diff and verification command result
       src/slug.mjs changed (+5/-1); shell tool exit=0; node --test exit=0
[PASS] evidence-verify    Receipts + evidence bundle verified offline
       2 signed decision receipts; in-process verify=ok (2/2); dirgha evidence verify exit=0 (2/2)
[PASS] avatar-budget      Avatar usage/budget state and cap enforcement
       budget=5.00 USD per avatar; spent: Code Review Lead=1.25, CI Triage Engineer=0.75, Release Captain=0.00; over-budget charge rejected (budget_exceeded)

RESULT PASS  7/7 steps
```

Exit codes: `0` every step passed, `1` any step failed, `2` usage error. The
final checklist is always printed; any failed step makes the run exit non-zero.
The `--json` result carries the same checklist plus structured evidence
(`offlineDemo`, `team`, `governedTask`, `diff`, `verification`,
`evidenceBundle`, `budget`).

## What each step proves

1. **`offline-demo` — offline `dirgha demo` proof.**
   Runs `node bin/dirgha.mjs demo --json --out=<temp>` (the shipped offline
   proof in `src/demo/offline-demo.mjs`). It checks the pinned Lokahi WASM gate
   digest, executes the allowed read/write, records the refused shell call as
   not executed, writes a signed `dirgha.lokahi-trace.v1` receipt, verifies it
   offline against the pinned demo key, and requires two tampered copies to
   fail verification. The demo checks `status=PASS` and `7/7` checks.

2. **`init-project` — init/open a fresh git project.**
   Creates a temp git repository with a failing `node --test` fixture
   (`src/slug.mjs` + `test/slug.test.mjs`), commits it, runs `dirgha init` via
   the real CLI subcommand to scaffold `DIRGHA.md`, and commits that. Proves
   the project primer is created in an actual git repo without touching the
   caller's workspace.

3. **`avatar-team` — Avatar team from engineering templates.**
   Opens the control-plane SQLite repository at a temp path (local file,
   no server), creates a workspace, and creates three Avatars from the
   engineering templates `code-review-lead`, `ci-triage-engineer` and
   `release-captain` via `buildAvatarFromTemplate` + `createAvatar`. Creates a
   team with the Code Review Lead as `captain` and the other two as
   `specialist` via `createTeam` + `upsertTeamMember`, then reads the team
   members back. Each Avatar gets role, instructions, capabilities, policy
   profile, memory scope and a 500-cent ($5.00) budget.

4. **`governed-task` — scripted task through policy gate + approval + audit.**
   Runs the real `runAgentLoop` with `MockProvider` (a deterministic scripted
   provider from `src/__tests__/fixtures/mock-provider.ts`):
   - turn 1 calls `fs_write` on `src/slug.mjs`;
   - turn 2 calls `shell` with `node --test`;
   - turn 3 returns a final text summary.

   The tool executor uses `createRuntimePermissionEngine` with the default
   `developer` profile (`PROFILE_PRESETS.developer`), so both `fs_write`
   (write inside cwd) and `shell` (exec) are allowed by policy **and require
   approval**. The agent loop asks `createApprovalBus`; a harness subscriber
   records the request and answers `approve_once` for each tool (two approval
   requests total). The script appends real entries to the CLI audit log
   (`~/.dirgha/audit/events.jsonl` under the temp HOME) via
   `appendAuditStrict`: two `approval` entries, four `policy_decision` entries,
   two `permission_decision` entries (the executor re-checks each tool call),
   and two `tool` entries — ten in total. It asserts the audit entries exist,
   the tool calls succeeded, and the loop ended with `end_turn`.

5. **`diff-and-verify` — real diff and verification command result.**
   Runs `git diff -- src/slug.mjs` in the temp repo to show the actual change
   (+5/-1), checks the file content equals the scripted fix, and confirms the
   `shell` tool's `node --test` result was `exit=0`. It then runs
   `node --test` directly in the temp repo and requires exit 0 with one test,
   one pass and zero failures (the fixture has one test with two assertions).
   The summary counts are read from either reporter prefix — `# tests 1` or
   `ℹ tests 1` — so the check holds on every Node version the project supports.

6. **`evidence-verify` — receipts + evidence bundle verified offline.**
   Generates an ephemeral Ed25519 keypair with `generateEd25519Keypair`,
   appends two canonical signed decision receipts (`dirgha.decision-receipt/1`)
   to the real `EvidenceLedger` (one for the `fs_write` decision, one for the
   `shell` verification command, each carrying the policy decision, approval
   request id and tool-result digests). Exports the ledger to
   `evidence/evidence-bundle.json`, verifies it offline in-process with
   `verifyBundle`, then verifies the same file through the real CLI:
   `dirgha evidence verify --in <bundle> --key <receipts.pub.pem> --json`
   (exit 0, `ok: true`, `verified: 2`).

7. **`avatar-budget` — Avatar usage/budget state and cap enforcement.**
   Calls the control-plane's real `recordAvatarUsage` for 125 cents on the
   Code Review Lead and 75 cents on the CI Triage Engineer, then attempts a
   500-cent charge that would exceed the 500-cent budget. Requires the charge
   to succeed for the first two, the over-budget charge to be refused with
   `budget_exceeded`, and the spent total to remain 125 cents (unchanged).
   Prints each Avatar's budget, spent and remaining cents.

## Honest limits

- **The model is scripted, not live.** `MockProvider` yields fixed tool calls
  and text; no provider API, network or real model is called. This proves the
  governed plumbing (policy, approval, tool execution, audit, receipts,
  budget), not model quality.
- **Approval is auto-granted by a harness subscriber.** `createApprovalBus`
  receives a real request and the subscriber returns `approve_once`; no human
  types at the CLI prompt, and the Ink/desktop/web approval UI is not
  exercised. The interactive TUI prompts (`src/tui/approval.ts` and the Ink
  `src/tui/ink/ink-approval-bus.ts`, which can be quorum-backed) and the
  control-plane approval center are separate surfaces.
- **Policy gate profile.** The agent loop uses the default `developer` profile
  (`createRuntimePermissionEngine` with Lokahi off), whose
  `DefaultPermissionEngine` requires approval for workspace writes and shell.
  The pinned Lokahi WASM gate is exercised separately in step 1; the demo does
  not claim Lokahi enforce-mode admitted the shell command (the shipped gate
  denies S2-critical exec payloads, which is why the default profile uses
  approval-based execution).
- **No OS sandbox containment.** The shell tool runs with the default sandbox
  policy (`off`) in the temp repo and executes only `node --test`. The demo
  proves the approval gate, not process isolation.
- **Avatar team/budget uses the control-plane repository layer directly.**
  It opens a temp SQLite database with `Repository` (Node's built-in
  `node:sqlite`) and calls `createAvatar`, `createTeam`, `upsertTeamMember`,
  `recordAvatarUsage`, `listTeamMembers`, `listAvatars` directly — the same
  store the workspace console routes use, but without starting an HTTP server
  or exercising auth/CSRF/UI. The CLI's local `~/.dirgha/avatars.json` roster
  is a separate store and is not used here.
- **Receipts use an ephemeral demo key.** The evidence bundle is signed with a
  key generated for this run and verified against its public PEM; it proves
  integrity under that key, not operator or organisation identity. It is the
  canonical `dirgha.decision-receipt/1` ledger format, not the Rust host
  receipt chain (`dirgha evidence verify` on the bundle is the offline
  verifier used here).
- **`dirgha demo` uses its pinned deterministic demo key.** Step 1's receipt
  proves tamper detection under that public demo key, not an operator identity.
- **Not covered by this slice.** Recorded video/screenshots, the desktop/web
  approval center, signed Mail inbox message from the team, a live-provider
  run, and multi-agent relay execution remain outside this script; see the
  UN10 acceptance notes in the parity tracker.

## Files

| Path | Role |
|---|---|
| `scripts/hero-demo.mjs` | Runnable demo script (steps 1–7 + checklist, `--json`, `--keep`, `--out`) |
| `scripts/hero-demo-loader.mjs` | Node loader resolving `.js` imports to `.ts` and using built-in TypeScript transform |
| `scripts/hero-demo-register.mjs` | Registers the loader for child source-CLI processes |
| `scripts/hero-demo.test.mjs` | `node --test` test executing the script and asserting the key outcomes |
| `package.json` | `hero-demo` and `test:hero-demo` scripts |
| `src/modules/abundance/index.ts` | Type-only imports marked `type` so the built-in TypeScript transform can load the module graph |
