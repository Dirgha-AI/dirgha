# CLI exit codes

One canonical contract for the `dirgha` command line: what each code means,
where it is produced, and which parts an agent or script may branch on.
Every row below was either executed through the shipped launcher
(`bin/dirgha.mjs`) or is explicitly marked source-audited — a row that needs
a model, a network call, or a signal harness is labelled as such and is
never presented as executed.

The executed rows are pinned by `src/cli/__tests__/exit-codes.test.ts`,
which spawns `bin/dirgha.mjs` with an isolated `HOME`, `NO_COLOR=1`, the
startup update check disabled, and provider API keys stripped. Two existing
suites execute further rows and are cited where used:
`src/demo/__tests__/offline-demo.test.mjs` (demo 0/1/2) and
`src/__tests__/agent-mailbox.test.ts` (mailbox wait deadline).

Prerequisite for the executed rows: a built checkout (`npm run build`).
The launcher refuses most verbs with exit 1 when `dist/` is missing
(`bin/dirgha.mjs:698-713`); that refusal is its own row in the audit table,
not a result from `src/cli/main.ts`.

## Canonical table

| Code | Meaning | Stability promise |
|---|---|---|
| `0` | Success. Also top-level and scoped `--help`/`--version`, and a clean broken-pipe close (see EPIPE below). | Stable. `0` always means the invocation completed. |
| `1` | Refusal or failure — the CLI's default non-zero. Unknown verb, invalid `--sandbox` value, a missing required argument on a top-level path, a startup policy error, an unbuilt `dist/`, a degraded doctor, an uncaught exception. | Stable as "failed or refused — read stderr for the reason". `1` alone never identifies the cause and is not retryable by default. |
| `2` | Context-dependent; the meaning is owned by the verb that produced it. Usage error in most subcommands and in `demo`; an unknown global option; an invalid gateway option; the `agent inbox --wait` deadline; a one-shot prompt run that ended in `stopReason: "error"`; the top-level fatal catch (including a missing provider API key). | Stable **within** the verb that defines it (see audit table). Never branch on `2` across verbs. |
| `75` | `EX_TEMPFAIL` (sysexits.h): a one-shot prompt run reached `--max-turns`. Temporary by design — resume the printed session id. | Stable for the prompt path. Retryable via `dirgha --resume <session-id> "<prompt>"`. |
| `4` | Headless `dirgha run` only: a fail-closed lifecycle hook failed (tool blocked or run aborted). See `docs/CLI-HOOKS-HEADLESS.md`. | Stable for `dirgha run`; not produced by the interactive prompt path. |
| `78` | `EX_CONFIG` (sysexits.h): **control-plane server only, not a `dirgha` CLI code.** The control plane exits 78 at startup when a required deployment variable is missing or invalid. | Stable for the control-plane process (`packages/control-plane/src/deploy/env.ts`, `docs/deploy/env.md`). The CLI has no 78; CLI configuration-shaped refusals are 1 (bad `--sandbox`, policy errors) or 2 (missing API key fatal). |
| `130` / `143` | `128 + SIGINT` / `128 + SIGTERM` on the prompt path, after MCP shutdown cleanup. | Source-audited only. |
| passthrough | Generic subcommands, the hardcoded verbs (`login`, `logout`, `setup`, `auth`, `fleet`, `orchestra`, `submit-paper`), `connect`, and native-host verbs return whatever their target returns. The wrapper preserves the code word-for-word. | The target verb owns its codes; the wrapper's promise is only that it does not remap them. A thrown generic-subcommand error uses its explicit valid `exitCode`, or 2 when none is supplied. |

Non-zero never means success, and a missing build never exits 0
(`bin/dirgha.mjs:698-713`).

## Audit: code by path

Evidence key: **executed** = observed by spawning the launcher (test file
named); **source-audited** = read from the cited line, not executed,
because the path needs a model, a network call, or a signal/pipe harness
that a deterministic offline test cannot provide hermetically.

| Path | Code | Produced at | Evidence |
|---|---|---|---|
| `--help` (no verb) or `help` verb (`dirgha help [<verb>]`) | 0 | Launcher fast path `bin/dirgha.mjs`; direct `dist` entry `src/cli/main.ts` | executed — `exit-codes.test.ts`, `cli-help-drift.test.ts` |
| `--version`, `-V` or `version` verb | 0 | Launcher fast path; direct `dist` entry `src/cli/main.ts` | executed — `exit-codes.test.ts` |
| `gateway --help` / `proxy --help` | 0, usage on stdout (the server is not started) | `bin/dirgha.mjs` gateway branch | executed — `bin/dirgha.test.mjs` |
| Unknown global option, with or without a prompt, including `--flag=value` | 2, option name and help hint on stderr; no prompt runs | `src/cli/main.ts`, `src/cli/flags.ts` | executed — `agent-ux-error-contract.test.ts` |
| Invalid gateway port, host, engine, or option on either engine | 2, startup is refused before resolving a server | `bin/dirgha.mjs` | executed — `bin/dirgha.test.mjs` |
| `loop` without a command or with an unknown command | 2, usage or a scoped help hint | `src/cli/subcommands/loop.ts` | executed — `agent-ux-error-contract.test.ts` |
| `verify --help` | 0, usage on stdout listing every option | `src/cli/subcommands/verify.ts` | executed — `exit-codes.test.ts` |
| `policy sign` / `policy verify` without a required flag (`--key`, `--pubkey`) | 2, usage on stderr | `src/cli/subcommands/policy.ts` | executed — `exit-codes.test.ts` |
| Unknown verb near a real command (`logi`) | 1, suggestion from canonical command names + `dirgha ask` hint on stderr | `src/cli/main.ts`; candidate pool in `src/cli/subcommands/index.ts` | executed — `exit-codes.test.ts` |
| `--sandbox=<bad>` with a prompt | 1, hard error, nothing runs | `src/cli/main.ts:122-133` | executed — `exit-codes.test.ts` |
| Bare `--sandbox` (no value) | 1 — the next token is consumed as the value and rejected | `src/cli/main.ts:119-133` | executed during audit (manual probe) |
| `submit-paper` with no doi | 1, usage on stdout | `src/cli/main.ts:220-224` | executed — `exit-codes.test.ts` |
| `run` usage errors (missing prompt, bad `--output-format`/`--mode`/`--max-turns`/`--cwd`, unknown flag) | 2, usage on stderr | `src/cli/subcommands/run.ts` | executed — `run-headless.test.ts` (in-process) |
| `run` success / provider failure / max turns / fail-closed hook | 0 / 3 / 75 / 4 | `src/cli/headless-run.ts` | executed — `run-headless.test.ts` with deterministic mock providers and fixture hooks |
| `models default [id] --json` | 0 success (one envelope on stdout) / 2 ambiguous id (`INVALID_ARGUMENT` envelope) | `src/cli/subcommands/models.ts` | executed — `models.test.ts` |
| `models refresh --json` | 0 fetched (one `ok(cache)` envelope) / 1 no provider keys (`AUTH_REQUIRED`) or every provider failed (`ENGINE_UNAVAILABLE`) | `src/cli/subcommands/models.ts` | executed — `models.test.ts` |
| `models cache --json` | 0 cache read (`ok({...cache, fresh})`) / 1 no cache (`NOT_FOUND`) | `src/cli/subcommands/models.ts` | executed — `models.test.ts` |

| `ask` usage errors (missing prompt, unknown flag, invalid `--cwd`/`--mode`/`--max-turns`/loop-guard/`--provider-timeout-ms`) | 2, usage on stderr | `src/cli/subcommands/ask.ts` | executed — `exit-codes.test.ts`, `ask-flags.test.ts`, `headless-loop-guard.test.ts` |
| `ask` provider setup failure (e.g. missing API key) | 2, `[ask] <message>` on stderr; with `--json` one `error` event (`reason: "provider"`) on stdout and empty stderr | `src/cli/subcommands/ask.ts` | executed — `exit-codes.test.ts`, `ask-flags.test.ts`, `agent-ux-error-contract.test.ts` |
| `ask` run ends `stopReason: "error"` | 2 | `src/cli/subcommands/ask.ts` | source-audited — needs a provider |
| `submit-paper --help` | 0 | `src/cli/main.ts:216-219` | executed during audit (manual probe) |
| `--print` / `--json` with no prompt, empty piped stdin | 1, help on stdout | `src/cli/main.ts:673-677` | executed — `exit-codes.test.ts` |
| `agent --help` (generic dispatch) | 0, passed through unchanged | `src/cli/main.ts:354-413` (passthrough at `:410`) | executed — `exit-codes.test.ts` |
| Generic subcommand throws | 2 by default, or the error's explicit integer `exitCode` from 1 through 125; shared fatal boundary on stderr | `src/cli/main.ts`, `src/cli/error-boundary.ts` | executed — `error-boundary.test.ts` |
| `guard pin-head` / `guard anchor-head` | 0 written or unchanged / 1 no local key, invalid chain, rollback or fork (nothing written) / 2 missing log | `src/cli/subcommands/guard.ts` | executed — `guard-anchor.test.ts` (in-process) |
| `guard verify-anchor` | 0 PASS / 1 FAIL (tampered pin or anchor, untrusted key, rollback/fork) / 2 unreadable input | `src/cli/subcommands/guard.ts` | executed — `guard-anchor.test.ts` (in-process) |
| `redteam catalog` | 0 report printed | `src/cli/subcommands/redteam.ts` | executed — `redteam-cli.test.ts` (in-process) |
| `redteam self-audit` | 0 every selected corpus met its floors / 1 regression, failing corpus, invalid baseline or failed baseline self-tests / 2 unknown corpus | `src/cli/subcommands/redteam.ts`; scorer `scripts/redteam-selfaudit.mjs` | executed — `redteam-cli.test.ts` (0, 2, single corpus, real scorer) |
| `redteam campaign` | 0 completed and verified / 1 refused, failed, unverifiable or artifact dir already exists | `src/cli/subcommands/redteam.ts`; loop `src/redteam/fixture-campaign.ts` | executed — `redteam-cli.test.ts` (real loopback fixture campaign) |
| `redteam verify` | 0 PASS / 1 FAIL (missing dir, tampered receipt or state, bad scope) / 2 usage or invalid `--at` | `src/cli/subcommands/redteam.ts`; verifier `src/redteam/campaign.ts` | executed — `redteam-cli.test.ts` (PASS, tampered receipt, missing dir) |
| `redteam archive list` | 0 archive read cleanly / 1 missing, malformed or unreadable archive (named reason) / 2 usage | `src/cli/subcommands/redteam.ts`; reader `src/redteam/archive.ts` | executed — `redteam-cli.test.ts` (metadata-only text/JSON, missing archive, usage) |
| `redteam archive verify` | 0 PASS / 1 FAIL (missing archive, missing or wrong key, invalid trust store, tampered line, expectation mismatch) / 2 usage | `src/cli/subcommands/redteam.ts`; verifier `src/redteam/archive.ts` | executed — `redteam-cli.test.ts` (PASS with `--key` and `--trust-store`, tamper, wrong/missing key, missing archive, expectations) |
| `redteam archive record` | 0 appended / 1 refused, invalid input or missing signing key (named reason, nothing written) / 2 usage | `src/cli/subcommands/redteam.ts`; writer `src/redteam/archive.ts` | executed — `redteam-cli.test.ts` (append, JSON/text, insufficient quorum refusal, invalid JSON, missing key, usage) |
| `redteam archive rollback` | 0 appended / 1 refused, invalid input or missing signing key (named reason, nothing written) / 2 usage | `src/cli/subcommands/redteam.ts`; writer `src/redteam/archive.ts` | executed — `redteam-cli.test.ts` (append, effective status, unknown target refusal, usage) |
| `demo` | 0 pass / 1 a step failed / 2 usage | `src/demo/offline-demo.mjs:857-901`; launcher passthrough `bin/dirgha.mjs:496-508`; documented in `docs/demo.md:65` | executed — `exit-codes.test.ts` (0, 2); 1 in `src/demo/__tests__/offline-demo.test.mjs:140-152` |
| `receipt verify --in <file> --key <pem>` on a `dirgha.lokahi-trace.v1` trace | 0 verified / 1 failed or no key (`public_key_required`) / 2 usage | `src/receipts/adapters.ts` (`verifyAnyReceipt`), `src/cli/subcommands/receipt.ts` | executed — `src/cli/subcommands/__tests__/receipt.test.ts` |
| `telemetry status` with `NO_COLOR=1` (or a pipe) | 0, no ANSI escapes | `src/cli/subcommands/telemetry.ts` (shared `style()` helper) | executed — `src/cli/subcommands/__tests__/telemetry-no-color.test.ts` |
| `robot replay` | 0 trace and replay both reproduce the recording / 1 trace mismatch or replay drift / 2 usage or malformed dataset / 3 no stored trace (indeterminate) / 4 replay unavailable, named reason | `src/cli/subcommands/robot.ts`; worker `plugins/robotics-physical-ai/lerobot_replay.py` | executed — `robot-replay.test.ts` (in-process, 0/1/2/4) and `plugins/robotics-physical-ai/tests/test_lerobot_replay.py` (real MuJoCo, 0/1/2/3/4) |
| `agent inbox --wait` deadline, nothing delivered | 2 (`MAILBOX-TIMEOUT`) | `src/cli/subcommands/agent.ts:54-56`, `:335-341`; `docs/agent-bus.md:76-82` and `:259` | executed — `src/__tests__/agent-mailbox.test.ts:211-222` |
| Other `agent` verbs | 0 ok / 1 usage, refusal, or storage failure | `src/cli/subcommands/agent.ts:98-108`, `:253-280` | executed in part — `src/__tests__/agent-mailbox.test.ts`; remainder source-audited |
| Usage errors inside most subcommands | 2 | e.g. `src/cli/subcommands/memory.ts:57`, `src/cli/subcommands/ledger.ts:66`, `src/cli/subcommands/keys.ts:173` | source-audited (representative lines) |
| Ambiguous partial model id | 2 for `-m/--model` (main, `fleet`, `ask`, `chat`, `resume`, `verify`, `audit-codebase`) and `models default`; 1 for `models info` (`INVALID_ARGUMENT` in `--json`); 3 for `run` with a `MODEL_AMBIGUOUS` envelope; candidate list on stderr | `src/cli/model-flag.ts`, `src/cli/subcommands/models.ts`, `src/cli/subcommands/run.ts` | executed — `src/cli/__tests__/model-flag.test.ts`, `src/cli/subcommands/__tests__/models.test.ts`, dry-run transcript |
| One-shot prompt ends `stopReason: "error"` | 2 | `src/cli/main.ts:1147-1150` | source-audited — needs a provider |
| One-shot prompt reaches max turns | 75 (`EX_TEMPFAIL`), resume hint on stderr | `src/cli/main.ts:1151-1157` | source-audited — needs a provider |
| One-shot prompt succeeds | 0 (implicit fall-through) | `src/cli/main.ts:1146-1158` | source-audited — needs a provider |
| Top-level fatal catch (incl. missing API key) | 2 | `src/cli/main.ts:1257-1270` | source-audited — needs provider construction |
| Startup module-policy errors | 1 | `src/cli/main.ts:495-500` | source-audited |
| Uncaught exception / unhandled rejection | 1 | `src/cli/main.ts:1242-1253` | source-audited |
| Broken pipe (`EPIPE`/`EIO` on stdout, stdin, or uncaught) | 0 — the reader closed the pipe; not a failure | `src/cli/main.ts:1220-1229`, `:1243` | source-audited |
| `SIGINT` / `SIGTERM` on the prompt path | 130 / 143 after MCP shutdown | `src/cli/main.ts:637-645` | source-audited |
| First-run wizard: exit/demo choice | 0; a wizard failure code passes through | `src/cli/main.ts:60-68`, `:681-687` | source-audited (interactive) |
| Hardcoded verbs (`login`, `logout`, `setup`, `auth`, `fleet`, `orchestra`, `submit-paper` with a doi) | passthrough of each verb's own return | `src/cli/main.ts:215-336` | source-audited; `fleet`/`orchestra` are destructive-capable and were not executed |
| `connect` | passthrough | `bin/dirgha.mjs:482-487` | source-audited |
| `doctor` | 0 READY/HEALTHY, 1 DEGRADED; human summary on a TTY, JSON on a pipe or with `--json`; `--help` describes, exits 0 | `bin/dirgha.mjs:520-549` | source-audited here; executed by `bin/dirgha.test.mjs` |
| `doctor --v1`, `doctor --strict` with a stack manifest | 0 READY/HEALTHY, 1 DEGRADED — the same verdict line the human summary prints; `--json` envelope unchanged | `src/cli/subcommands/doctor.ts:785-935` | source-audited here; executed by `src/cli/subcommands/__tests__/doctor-human.test.ts`, `doctor-stack.test.ts` |
| Native-host verbs, gateway startup errors | passthrough, or 1 when the native host or build is missing | `bin/dirgha.mjs` | source-audited; gateway option errors are 2 and covered above |
| Unbuilt checkout (no `dist/cli/main.js`) | 1 with "TypeScript CLI is not built" on stderr | `bin/dirgha.mjs:698-713` | executed by `bin/dirgha.test.mjs` (unbuilt-checkout case) |
| Control-plane startup configuration refusal | 78 (`EX_CONFIG`) — not a CLI path | `packages/control-plane/src/deploy/env.ts:28-29`, `packages/control-plane/src/server.ts:53-65`; `docs/deploy/env.md:24` | source-audited |

## How an agent should branch

1. **Branch on 0 vs non-zero first.** That split is stable everywhere.
2. **For `--json` output, the envelope is the reason; the exit code is the
   coarse class.** `status`, `doctor`, `models list|info|default|refresh|cache`
   (and `models route`), and `keys list`
   emit `{ "ok": true, "data": … }` or
   `{ "ok": false, "error": { "code", "message", "hint?" } }`. The launcher's
   `doctor --json` fast path uses the same envelope around its diagnostic
   report. Check the payload (`status`, `valid`, …) and any named
   failure code before deciding what to do — the mailbox failures are named
   in `docs/agent-bus.md` (`MAILBOX-TIMEOUT`, `MAILBOX-DUPLICATE`, …) and
   printed as `<CODE>: <message>` (`src/cli/subcommands/agent.ts:98-108`);
   `demo --json` reports `status: "PASS" | "FAIL"`
   (`src/demo/offline-demo.mjs:885-901`); a `--json` prompt run streams
   NDJSON events (`src/cli/main.ts:782-786`) and exits 2 only when the run
   stops with an error (`src/cli/main.ts:1147-1150`). The envelope tells
   you *why*; the exit code only tells you *that*. For
   `dirgha run --output-format json|stream-json`, the versioned result
   document / JSONL `run_end` event carries the status and the exit code is
   the stable class documented in `docs/CLI-HOOKS-HEADLESS.md`.
3. **Branch on a specific non-zero value only inside the verb that defines
   it.** `2` means "fix your arguments" for `demo` and most subcommands,
   "wait again" for `agent inbox --wait`, and "the run failed" on the
   prompt path. `75` means "resume" on the prompt path. `78` never comes
   from the CLI.
4. **Do not blind-retry 1.** Read stderr first: an unknown verb, a bad
   `--sandbox` value, and an unbuilt checkout are all 1, and none of them
   is fixed by retrying unchanged.
5. **A piped consumer closing early is not a failure.** `dirgha … | head`
   exits 0 on `EPIPE` by design (`src/cli/main.ts:1220-1229`); a caller
   that needs the full output must not close the pipe early.

## Known overlaps (documented as-is)

These are pre-existing and pinned by the tests above; changing any of them
is a breaking contract change and out of scope for a documentation pass.

- **Usage is 1 on some top-level paths and 2 inside subcommands.** Unknown verb
  (`src/cli/main.ts`), invalid `--sandbox`, and `submit-paper` with no doi exit 1,
  while unknown global options, invalid gateway options, most subcommands and
  `demo` exit 2 for usage errors. Scripts must not assume usage means 2 globally.
- **2 is overloaded across verbs** (usage, wait deadline, prompt failure,
  fatal startup). Within each verb the meaning in the audit table is
  stable; across verbs it is not.
- **The version string depends on the entry point; the code does not.**
  Through the launcher: `@dirgha/code <version>` (`bin/dirgha.mjs:447`).
  Invoking `dist/cli/main.js` directly: `dirgha <version>`
  (`src/cli/main.ts:105`). Both exit 0.
- **Help needs a build.** `--help` through the launcher falls through to
  the unbuilt refusal (exit 1) when `dist/` is missing
  (`bin/dirgha.mjs:459-474`, `:698-713`). `--version` and `demo` do not.

## Verification

```bash
npm run build
npx vitest run src/cli/__tests__/exit-codes.test.ts
```

The suite asserts the executed rows of the audit table through
`bin/dirgha.mjs` with an isolated `HOME` and `NO_COLOR=1`. Rows marked
source-audited are promises read from the cited lines; promoting any of
them to an executed row means adding a spawn (or a signal/pipe harness)
that reaches it without a model or network call.
