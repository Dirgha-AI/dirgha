# Desktop task/agent manager, version alignment and harness env cleanup

Date: 2026-12-20 · Rows: DESK-14, DESK-33, DESK-34

## DESK-14 — Task/agent manager across open roots

`desktop/src/features/tasks/` adds a management destination ("Task manager")
reachable from the sidebar and the command palette. It lists agent tasks from
every open workspace root, grouped by root in open order.

Each task row shows:

- status (queued, running, waiting for input, completed, failed, stopped; an
  unrecognised runner status stays `Unknown (<raw>)` with its raw text)
- target worktree path and branch
- model
- token total
- last activity, plus the session id when known
- any error reported by the runner

Actions:

- **Spawn task** — pick an open root, title, optional prompt and optional model.
  Calls `runner.spawnTask({ root, title, prompt, model })`.
- **Stop** — available for queued/running/waiting tasks; calls
  `runner.stopTask(task)` and marks the row stopped from the runner's answer.
- **Attach** — calls `runner.attachTask(task)`, records the session and attach
  time, and invokes the optional `onAttach(task, attachment)` callback (hosts can
  use it to navigate to the agent surface).
- **Refresh** — re-reads every open root through `runner.listTasks(root)` and
  merges updated status/metadata over the local rows.

### Runner seam and reuse

`TaskManagerRunner` is the injectable interface (`listTasks`, `spawnTask`,
`stopTask`, `attachTask`). The production runner
(`createDesktopTaskManagerRunner`) reuses the existing desktop agent transport
(`createDesktopAgentTransport` → `CliAgentTransport` → `CliRunner` → Tauri
`agent_cli`), issuing the existing `dirgha agent task list|create|cancel --json`
commands per root session key (`taskroot-<rootId>`). No new server, IPC command
or dependency was added.

The CLI task summary does not carry worktree, branch or token totals, so those
fields are `null` for that runner and render **Not reported** — never invented.
Runners that do report them (fleet/worktree runners, tests) populate the fields
directly.

### Persistence

Per-task state is saved to local storage under
`dirgha.desktop.taskManager.v1` as `{ version: 1, tasks: ManagedTask[] }`.
On mount the manager loads persisted rows, then merges the runner's current
rows: incoming status and reported metadata win, local metadata for fields the
runner omits survives, and locally known rows are retained across remounts.
Corrupt JSON, an unknown version, invalid entries and unavailable/quota-full
storage fall back safely without breaking the view.

### Honest states

- No open roots → empty state ("No open workspace roots") and spawn disabled.
- Open root with no tasks → "No tasks in this root yet." inside that root.
- Runner load failure → `role="alert"` quoting the error, local rows kept, and
  a retry button. A missing CLI is called out as a missing-runner state.
- Spawn/stop/attach failures → `role="alert"` and the existing row is unchanged.
- Tasks persisted for a root that is no longer open appear under "Other roots"
  instead of being dropped silently.

### Tests

- `desktop/src/features/tasks/taskManagerModel.test.ts` — status mapping,
  grouping/order/unassigned, persistence round-trip and corrupt fallbacks,
  merge/upsert rules, token formatting.
- `desktop/src/features/tasks/taskRunner.test.ts` — CLI-backed runner over the
  existing transport/runner seam (list/spawn/stop/attach + argv shape).
- `desktop/src/features/tasks/TaskManagerPage.test.tsx` — full lifecycle with a
  fake runner (spawn, refresh status, stop, attach), grouping by root,
  persistence across remounts, honest error/empty/unknown states, and DOM tests
  at **320, 768 and 1440** px (jsdom proves reachability/roles, not pixels).

Wiring is in `useDesktopUi` (`tasks` destination), `DesktopSidebar`,
`CommandPalette`, `ManagementWorkspace` and `App` (passes every open project as
a root).

## DESK-33 — Desktop version alignment

`desktop/package.json`, `desktop/package-lock.json` (root and `packages[""]`
entries) and the `desktop/README.md` heading now report **2.2.3**, matching the
root `package.json`. `desktop/src/desktopVersion.test.ts` fails if any of these
drift from the root version.

## DESK-34 — E2E harness environment cleanup

Harness-owned environment variables use the current `DIRGHA_*` prefix only.
The deprecated `DEEPCODE_*` harness spellings were removed outright: the
`harnessEnv.ts` / `harness-env.mjs` / `harness_env.py` shims no longer carry an
alias table, so setting a legacy name has no effect.

Renamed in this cutover (host tooling now reads only the current name):

| Current name | Removed legacy name |
|---|---|
| `DIRGHA_TEST_PYTHON` | `DEEPCODE_TEST_PYTHON` |
| `DIRGHA_WEB_LIVE` | `DEEPCODE_WEB_LIVE` |
| `DIRGHA_WEB_PACKAGE_DIR` | `DEEPCODE_WEB_PACKAGE_DIR` |
| `DIRGHA_WEB_BINARY` | `DEEPCODE_WEB_BINARY` |
| `DIRGHA_CHROME_PATH` | `DEEPCODE_CHROME_PATH` |
| `DIRGHA_NATIVE_RESULTS_JSON` | `DEEPCODE_NATIVE_RESULTS_JSON` |
| `DIRGHA_NATIVE_DRIVER_URL` | `DEEPCODE_NATIVE_DRIVER_URL` |
| `DIRGHA_NATIVE_APP_BINARY` | `DEEPCODE_NATIVE_APP_BINARY` |
| `DIRGHA_NATIVE_STUB_STATE` | `DEEPCODE_NATIVE_STUB_STATE` |
| `DIRGHA_NATIVE_WORKSPACE` | `DEEPCODE_NATIVE_WORKSPACE` |
| `DIRGHA_NATIVE_STUB_WORKSPACE` | `DEEPCODE_NATIVE_STUB_WORKSPACE` |
| `DIRGHA_NATIVE_STUB_ARTIFACT_DIR` | `DEEPCODE_NATIVE_STUB_ARTIFACT_DIR` |
| `DIRGHA_NATIVE_STUB_REQUEST_LOG` | `DEEPCODE_NATIVE_STUB_REQUEST_LOG` |
| `DIRGHA_PYTHON` | `DEEPCODE_PYTHON` |
| `DIRGHA_SIDECAR_BOOTSTRAP_PYTHON` | `DEEPCODE_SIDECAR_BOOTSTRAP_PYTHON` |
| `DIRGHA_SIDECAR_PYTHON` | `DEEPCODE_SIDECAR_PYTHON` |
| `DIRGHA_TARGET_TRIPLE` | `DEEPCODE_TARGET_TRIPLE` |
| `DIRGHA_APP_SERVER_PATH` | `DEEPCODE_APP_SERVER_PATH` |
| `DIRGHA_DATABASE_PATH` | `DEEPCODE_DATABASE_PATH` |

- `desktop/e2e/harnessEnv.ts` is the TypeScript shim used by Playwright specs
  and config; `desktop/scripts/harness-env.mjs` is its Node-script twin;
  `desktop/scripts/harness_env.py` is the Python twin. All three list the same
  current names and are kept identical by test.
- `run-native-e2e.mjs` now emits `DIRGHA_NATIVE_*`, `DIRGHA_APP_SERVER_PATH`
  and `DIRGHA_DATABASE_PATH` to Playwright and its stub; `run-python.mjs`,
  `prepare-sidecar.mjs`, `build-sidecar.py`, `setup-sidecar-env.py` and
  `measure-sidecar-start.mjs` read the current names only.
- `desktop/src-tauri/src/sidecar.rs` resolves the production launch override
  from `DIRGHA_APP_SERVER_PATH` and passes `DIRGHA_DATABASE_PATH` through as
  `--database`; the old names now fall through to normal discovery.
- **Not renamed on purpose:** `DEEPCODE_HOME` and `DEEPCODE_SESSIONS_DIR` are
  read directly by the vendored upstream app-server
  (`app_server/_upstream/core/config.py`,
  `app_server/_upstream/core/sessions/store.py`). Renaming them would silently
  move the runtime home and its sessions, so the launch tooling still hands
  them to the child and they are documented in the shim.
- `desktop/src/harnessEnv.test.ts` covers current-name reads, legacy-name
  rejection, required-variable errors, name-list parity across TS/MJS/Python,
  and a static audit that no desktop tooling file still uses a removed legacy
  name (the two runtime-contract names are the only allowed exception).
- `desktop/scripts/test_build_sidecar.py` proves `read_harness_env` ignores a
  legacy-only environment and raises on an unknown name.

## Verification commands

```bash
cd desktop
npx vitest run \
  src/features/tasks/taskManagerModel.test.ts \
  src/features/tasks/taskRunner.test.ts \
  src/features/tasks/TaskManagerPage.test.tsx \
  src/desktopVersion.test.ts \
  src/harnessEnv.test.ts \
  src/features/navigation/CommandPalette.test.tsx \
  src/app/useDesktopUi.test.ts
npx tsc --noEmit -p tsconfig.json
```
