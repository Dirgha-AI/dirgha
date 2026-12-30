# CLI onboarding, `/connect`, safe mode, and offline mode

<!-- evidence: src/cli/__tests__/clean-mode.test.ts src/cli/__tests__/onboarding.test.ts src/cli/slash/__tests__/connect.test.ts -->

This page covers first-run setup, quick provider switching inside a session,
the isolated `--clean` safe mode, and `--offline` / `DIRGHA_OFFLINE=1`.

## First-run wizard

Running `dirgha` with no arguments checks the home directory first:

- If `~/.dirgha/config.json`, `keys.json`, or `credentials.json` exists, or a
  provider API key / local endpoint env var is set, onboarding is skipped and
  the existing configuration is used.
- On a fresh HOME the wizard probes local model servers through an injectable
  prober (Ollama on `127.0.0.1:11434/api/tags`, LM Studio on
  `127.0.0.1:1234/v1/models`). Probing is best-effort: a missing server is
  reported honestly as `unavailable` with a reason and never throws.
- The provider pick offers detected local models (Ollama / LM Studio), a BYOK
  cloud key (paste directly or pick the cloud option), or skip.

Actions to first response:

- Local model detected: **1 action** — choose the numbered local entry. The
  model is persisted to `~/.dirgha/config.json` and the session launches.
- BYOK cloud key: **1 action** if pasted directly, **2 actions** via the cloud
  menu option. The key is written to `~/.dirgha/keys.json` (mode 0600) and the
  provider default model is persisted.
- Skip: **1 action**, writes no config or key files.

Local LM Studio uses the OpenAI-compatible llama.cpp adapter and persists
`localBaseUrl` alongside the `llamacpp/<model>` id.

The wizard is exported from `src/cli/onboarding.ts` (`runOnboarding`,
`detectOnboardingState`, `probeLocalServers`) and every interactive dependency
is injectable for scripted tests.

## `/connect`

Inside an interactive session:

```
/connect                        List providers and the current model
/connect <provider>             Switch to a configured provider's default model
/connect <provider> <api-key>   Save a BYOK key and switch in one step
/connect ollama [model]         Switch to a local Ollama model
/connect lmstudio [model]       Switch to a local LM Studio model
```

A missing key is reported honestly with the exact command to add it; the
current model is not changed until a key is available.

## `--clean` safe mode

`dirgha --clean` starts from built-in defaults and ignores user state:

- `~/.dirgha/config.json` and project `.dirgha/config.json`
- stored keys and key-pool hydration
- long-term memory
- hooks, skills, and the user soul override
- user extensions and persisted MCP servers

With `--clean`, HOME/USERPROFILE/XDG directories are redirected to a fresh
temporary directory for the process, so sessions, audit entries, and state
writes stay isolated from the real home. The `DIRGHA_CLEAN=1` environment flag
activates the same ignore rules without the HOME redirect (for embedders and
tests); onboarding starts from defaults in that mode instead of reading or
writing user state.

## Offline mode

Enable with `--offline` or `DIRGHA_OFFLINE=1` (also accepts `true`/`yes`/`on`).

- Provider adapters refuse before calling `fetch` and throw a named
  `OfflineModeError` (`src/providers/offline.ts`).
- The CLI also installs a global `fetch` guard so update checks, telemetry,
  and local probes cannot issue a request.
- The first-run wizard skips local probing and reports both local servers as
  `unavailable (offline mode)`.

## Verification

Targeted tests:

```bash
npx vitest run --config vitest.offline.config.ts \
  src/providers/__tests__/offline.test.ts \
  src/cli/__tests__/onboarding.test.ts \
  src/cli/__tests__/clean-mode.test.ts \
  src/cli/slash/__tests__/connect.test.ts
npx tsc --noEmit -p tsconfig.json
```

The onboarding test includes a scripted fresh-HOME run that selects a mock
local model in one action and reaches a streamed first response through the
provider layer; offline tests assert the fetch spy is never invoked.
