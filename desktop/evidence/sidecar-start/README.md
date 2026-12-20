# Sidecar start evidence

Measurement of App Server startup cost, produced by
`desktop/scripts/measure-sidecar-start.mjs` (node stdlib only).

## Result: SKIP for the full measurement

The desktop sidecar build is **absent** in this worktree:

- `desktop/build/sidecar/dist/deepcode-app-server/` does not exist (only
  `entry_stub.py` is checked in).
- There is no source virtualenv at the repo root (`.venv`), so the
  `src-tauri/src/sidecar.rs` debug launch path cannot be used either.
- The `app_server/` source package exists and imports, so the script fell back
  to `python -m app_server` with an available Python 3.12.

That fallback launches and then exits before answering `initialize`, because
the locked sidecar requirements are not installed in any interpreter on this
machine (`ModuleNotFoundError: No module named 'loguru'`, see the JSON evidence).
Installing `sidecar-requirements.lock` needs a network fetch and a heavy install,
which this lane is explicitly not allowed to do.

A failed run is still recorded here rather than a fabricated number: the child
was spawned, consumed ~21.5 MB RSS while importing, and exited with code 1.

## How to get real numbers

Once Python 3.12 and the locked requirements are available (or a sidecar bundle
is built):

```sh
cd desktop
# sidecar bundle (opt-in; needs Python 3.12 + network for the lock):
DIRGHA_BUILD_SIDECAR=true npm run sidecar:prepare
# or point at an existing App Server executable:
DEEPCODE_APP_SERVER_PATH=/path/to/deepcode-app-server node scripts/measure-sidecar-start.mjs --runs 5
```

`--dry-run` prints the resolved launch plan without spawning anything and is
safe everywhere.

## Measured on this machine (failed run)

| metric | value |
| --- | --- |
| launches | 1 |
| answered `initialize` | 0 |
| exit | code 1 before first stdout byte |
| peak RSS before exit | 21.5 MB (sampled) |

See `sidecar-start-2026-12-20T12-04-22-791Z.json` for the full record,
including the child's stderr traceback.
