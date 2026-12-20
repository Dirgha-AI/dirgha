# DESK-02 — packaged round-trip verification (lane B5)

Date: 2026-12-20 (re-run after the `savvy.py` fix)
Worktree: `D:\Programs\Capy\workspace\worktrees\avatars-w3-integration`
Branch: `desktop/wave-1`
Scope: verification only. No source, script or `package.json` edits. This lane
owns `desktop/evidence/packaged-roundtrip/**` exclusively.

Interpreter: `C:\Users\ABC\AppData\Roaming\uv\python\cpython-3.12.6-windows-x86_64-none\python.exe`
(Python 3.12.6 — the documented interpreter; `python` is not on PATH on this host.)

---

## Verdict summary (current)

| # | Check | Verdict |
|---|---|---|
| 1 | `verify-release-bundle.py --help` argument contract | **PASS** |
| 2 | Strict packaged bundle verification against a real bundle | **SKIP (blocked)** — no frozen sidecar, no Tauri bundle on this machine |
| 3 | `test_verify_release_bundle.py` + `test_validate_release_environment.py` | **PASS** (29 passed, 12 subtests) |
| 4 | `app_server/test_savvy.py` (bridge unit tests) | **PASS** (25 passed) |
| 5 | Savvy config bridge RPC round-trip (from source) | **PASS** (all five verdicts true) |

The Windows write-path defect found in the first pass is fixed. The only thing
still outstanding is the genuinely packaged run (#2), which needs a build this
machine does not have.

---

## 1. Verifier argument contract — PASS

```powershell
python desktop/scripts/verify-release-bundle.py --help
```

```
usage: verify-release-bundle.py [-h] --bundle {app,dmg,deb,appimage,nsis}
                                [--signed] [--notarized]
                                [--bundle-root BUNDLE_ROOT]
                                [--require-sidecar | --skip-sidecar]
```

Strict-by-default confirmed by the unit tests: `require_sidecar` defaults to
`True`; `--skip-sidecar` is the only explicit relaxation and is mutually
exclusive with `--require-sidecar` (`test_verify_release_bundle.py:29-57`).

## 2. Real packaged verification — SKIP (blocked)

```powershell
python desktop/scripts/verify-release-bundle.py --bundle nsis
```

```
RuntimeError: App Server executable is missing:
  ...\desktop\build\sidecar\dist\deepcode-app-server\deepcode-app-server.exe
EXIT=1
```

Checked state on this machine:

- `desktop/build/sidecar/` contains only `entry_stub.py` — **no `dist/`**, so the
  frozen sidecar does not exist (`SIDECAR_ROOT` at
  `verify-release-bundle.py:27`).
- `desktop/src-tauri/target/` does not exist — **no Tauri bundle**, so
  `BUNDLE_ROOT` (`src-tauri/target/release/bundle`) has nothing to verify.

This is the verifier failing closed exactly as designed (its sidecar probe runs
before any bundle globbing). It is **not** a pass. Recorded as SKIP with cause.

## 3. Verifier + release-environment unit tests — PASS

```powershell
python -m pytest desktop/scripts/test_verify_release_bundle.py `
  desktop/scripts/test_validate_release_environment.py -q
```

```
.............................                      [100%]
29 passed, 12 subtests passed in 2.01s
```

Covers: strict default, signed/notarized flags, `--skip-sidecar` being the only
relaxation, mutual exclusion (exit 2), bundle-root override, unknown bundle
rejection, required `--bundle`, sidecar announcement/warning text, missing and
present sidecar binary, archive-listing sidecar+notice gating, resource-tree
sidecar+notice gating, and release-credential fail-closed logic.

## 4. Savvy bridge unit tests — PASS

```powershell
cd app_server
python -m pytest test_savvy.py -q
```

```
.........................                          [100%]
25 passed in 1.71s
```

All 25 pass on Windows, including the six write-path tests and
`test_server_dispatches_savvy_status_and_set_enabled`, which were red in the
first pass (see *History* below).

## 5. Savvy config bridge RPC round-trip — PASS

The desktop contract names these operations `config/read` and `config/write`; the
wire methods are `savvy/status` and `savvy/set-enabled`
(`app_server/server.py:469-477`, `desktop/src/generated/app-server.ts:220`).

Runner (in this directory): `run_savvy_roundtrip.py`. It drives the real
`AppServer.handle_request` JSON-RPC surface with `enable_upstream=False` and an
isolated temp `USERPROFILE`/`HOME`, so the operator's real
`~/.dirgha/config.json` is never touched.

```powershell
$env:PYTHONPATH = (Get-Location).Path
python desktop/evidence/packaged-roundtrip/run_savvy_roundtrip.py
```

Trimmed output:

```json
1 savvy/status (initial read)        -> result { "enabled": false, "installed": false, "hint": null }
2 savvy/set-enabled true             -> result { "enabled": true,
                                                  "hint": "Savvy is enabled but not installed. ..." }
3 savvy/status (read after enable)   -> result { "enabled": true }
4 savvy/set-enabled false            -> result { "enabled": false }
5 savvy/status (read after disable)  -> result { "enabled": false }
```

```json
"verdicts": {
  "initial_read_is_false":       true,
  "write_true_accepted":         true,
  "read_after_enable_is_true":   true,
  "write_false_accepted":        true,
  "read_after_disable_is_false": true
}
ROUND_TRIP_PASS=TRUE
```

The full contract holds: default OFF, enable persists and is visible on the next
read, disable persists and is visible on the next read, and the
enabled-but-not-installed hint appears exactly when it should. No `-32603`
errors; no leaked `.tmp` file at teardown (the `ignore_cleanup_errors=True` flag
in the runner is now inert, retained so an old failure mode cannot abort the
report).

---

## History — first-pass findings (now fixed)

Kept for audit. Everything in this section was **red on 2026-12-20 before the
fix**, and the re-run above confirms each is resolved.

### 5a. Round-trip write path — was FAIL, now PASS

First-pass run produced:

```json
2 savvy/set-enabled true   -> error { "code": -32603,
     "message": "internal error: module 'os' has no attribute 'fchmod'" }
4 savvy/set-enabled false  -> error { "code": -32603, ... }
"verdicts": { "initial_read_is_false": true, "write_true_accepted": false,
              "read_after_enable_is_true": false, "write_false_accepted": false,
              "read_after_disable_is_false": true }
ROUND_TRIP_PASS=FALSE
```

Reads were fine; both writes failed, so `savvy.enabled` could never be toggled
from the desktop on Windows.

### 5b. Unit tests — was FAIL (7 failed, 18 passed), now PASS (25 passed)

```
7 failed, 18 passed in 24.77s
savvy.py:138: in write_savvy_enabled
    os.fchmod(descriptor, 0o600)
E   AttributeError: module 'os' has no attribute 'fchmod'
```

`os.fchmod` is POSIX-only (`python -c "import os; print(hasattr(os,'fchmod'))"`
→ `False` on this host). Red: `test_write_preserves_other_keys_and_savvy_siblings`,
`test_write_malformed_rewrites_with_warning`,
`test_write_creates_parent_directory_and_private_file`,
`test_disable_is_idempotent`, `test_status_hint_when_enabled_but_missing`,
`test_set_enabled_returns_fresh_status_and_warning`,
`test_server_dispatches_savvy_status_and_set_enabled`.

Two contributing defects were observed alongside it:

- **Descriptor leak on the error path.** `os.fchmod` raised *before* the
  `os.fdopen` that would own the fd, so the `mkstemp` descriptor never closed and
  the stray `.config.json.<pid>.<rand>.tmp` stayed locked —
  `PermissionError: [WinError 32] ... .tmp` during temp-dir teardown.
- **`Path.home()` ignores a monkeypatched `HOME` on Windows.**
  `test_server_dispatches_savvy_status_and_set_enabled` also asserted against a
  temp `home` but got `C:\Users\ABC\.dirgha\config.json`, because Windows
  resolves `~` from `USERPROFILE`, not `HOME`.

### Fix landed by the orchestrator (not by this lane)

1. `app_server/savvy.py` — the `os.fchmod(descriptor, 0o600)` call is now guarded
   with `hasattr`, so the POSIX permission tightening is skipped on Windows
   instead of raising; and if `os.fdopen` never took ownership of the raw
   `mkstemp` descriptor, that descriptor is closed explicitly, so no fd leaks and
   no `.tmp` file stays locked.
2. `app_server/test_savvy.py` — the `home` fixture now also sets `USERPROFILE` on
   Windows, so `Path.home()` resolves into the temp directory and the
   `configPath` assertion is meaningful.

Verification of the fix is exactly the re-run in sections 4 and 5 above.

---

## Exact remaining commands for a real packaged round-trip

Still needed. These require a frozen sidecar and a Tauri bundle that this machine
does not have, so they cannot be satisfied from source.

1. Build the frozen sidecar so `SIDECAR_ROOT` exists:

   ```powershell
   python desktop/scripts/build-sidecar.py
   # expected: desktop/build/sidecar/dist/deepcode-app-server/deepcode-app-server.exe
   ```

2. Confirm the runtime probe the verifier requires, standalone:

   ```powershell
   desktop\build\sidecar\dist\deepcode-app-server\deepcode-app-server.exe --verify-runtime
   # must report ok=true, skillCreator=true, non-empty bundledMcpPresets,
   # and modules containing "tools.document_conversion"
   ```

3. Produce a Windows bundle (NSIS installer):

   ```powershell
   cd desktop
   npm run tauri build
   # expected: src-tauri/target/release/bundle/nsis/*-setup.exe
   ```

4. Run strict production verification (no `--skip-sidecar`):

   ```powershell
   python desktop/scripts/verify-release-bundle.py --bundle nsis
   python desktop/scripts/verify-release-bundle.py --bundle nsis --signed   # signed builds
   ```

5. Round-trip the Savvy bridge **through the packaged binary**, not from source:

   ```powershell
   desktop\build\sidecar\dist\deepcode-app-server\deepcode-app-server.exe
   # then, over its stdio JSON-RPC:
   #   savvy/status -> savvy/set-enabled{enabled:true} -> savvy/status
   #   -> savvy/set-enabled{enabled:false} -> savvy/status
   ```

   Step 5 is expected to pass now that the `fchmod`/fd guard is in place; running
   it against the frozen binary is what promotes the source-level PASS in section
   5 to a true packaged round-trip.

---

## Reproduction notes

- Verifier and release-environment tests need no dependencies beyond the stdlib
  and pytest 9.2.0 (present in the documented interpreter).
- `run_savvy_roundtrip.py` keeps `ignore_cleanup_errors=True` because it costs
  nothing and keeps an old failure mode from aborting the report; it affects
  cleanup only, never the recorded verdicts.
- Only `git status` / `git diff` were used in the shared worktree. Nothing was
  committed, checked out, rebased, stashed or cleaned.
