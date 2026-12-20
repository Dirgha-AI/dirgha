# Rust release profile — size evidence

Worktree: `D:\Programs\Capy\workspace\worktrees\avatars-w3-integration\desktop`
Scope changed: `src-tauri/Cargo.toml` and `evidence/rust-size/` only.
Toolchain: `cargo 1.99.1` / `rustc 1.99.1 (58cf8f9c3 2026-10-13)`, Windows x86_64, GNU toolchain from `D:\Programs\mingw64\mingw64\bin`.

## 1. Before

`src-tauri/Cargo.toml` was 28 lines and ended at `tauri-plugin-updater = "2.14.1"`.
There was **no `[profile.release]` section**, so Cargo's defaults applied:
`opt-level = 3`, `lto = false` (off), `codegen-units = 16`, `strip = "none"`, `panic = "unwind"`.

No release binary existed beforehand (`src-tauri/target/release` did not exist).
`src-tauri/target/debug` exists (3,397 files, 1,869.7 MB of debug artifacts) but has **no linked
executable** — only `WebView2Loader.dll` and resource files — so it is not a usable debug baseline.
Therefore the "before" is **theoretical** (Cargo default release profile), not a measured binary;
see §5.

## 2. Profile added (`src-tauri/Cargo.toml`)

```diff
 tauri-plugin-updater = "2.14.1"
+
+# Release profile: smaller, faster shipping binary at the cost of build time.
+# panic = "abort" follows Tauri's documented release profile; Tauri/wry do not
+# depend on unwinding for normal operation (a panic aborts instead of unwinding).
+[profile.release]
+lto = "thin"       # cross-crate inlining without the cost of full LTO
+codegen-units = 1  # one LLVM module: better optimization, slower compile
+strip = true       # drop symbols and debuginfo from shipped binaries
+panic = "abort"    # no unwinding tables
+opt-level = 3      # optimize for speed
```

### Why `panic = "abort"` was kept

- Tauri's official app-size guide recommends `panic = "abort"` in `[profile.release]`:
  <https://v2.tauri.app/concept/size/> (fetched 20 Dec 2026). Its documented stable profile is
  exactly this set: `codegen-units = 1`, LTO, `opt-level` 3 or `s`, `panic = "abort"`, `strip = true`.
- Source check in the locked crate sources (`C:\Users\ABC\.cargo\registry\src\index.crates.io-1949cf8c6b5b557f`):
  `tauri-2.12.5`, `tauri-runtime-wry-2.12.3` and `wry-0.57.2` contain no `catch_unwind` /
  `panic::set_hook` calls. `tao-0.37.2` uses `catch_unwind` only as a guard around event-loop
  callbacks (a panic recovery path, not a normal runtime requirement). `tauri-macros-2.7.4` only
  uses it in its mobile codegen path.
- Trade-off, stated plainly: a Rust panic anywhere in the app now aborts the process instead of
  unwinding. That includes panics inside `spawn_blocking` tasks (previously surfaced as
  `BRIDGE_TASK_FAILED`) and inside tao callbacks. Normal command errors are `Result`-based and
  unaffected. The release binary built, linked and `cargo check` passes with this setting.

## 3. Build command and duration

Run from `desktop` with `evidence\rust-size\run-build.ps1`:

```powershell
$env:Path = "D:\Programs\mingw64\mingw64\bin;$env:Path"
$env:CARGO_BUILD_JOBS = "2"          # 4 logical CPUs, ~7.9 GB RAM (host had <1 GB free)
$env:TEMP = "D:\Programs\Cache\temp\opencode"
$env:TMP  = "D:\Programs\Cache\temp\opencode"
cargo build --release --manifest-path src-tauri/Cargo.toml
```

- Temporary `build\sidecar\dist\deepcode-app-server\` directory was created because
  `tauri.conf.json` declares that directory as a bundled resource; it was removed after the build
  (it was empty before and after).
- Exit code: **0**
- Cargo's own timing: **Finished `release` profile [optimized] target(s) in 59m 49s**
- Wall clock (stopwatch): **3592.3 s = 59m 52.3 s**
  (`2026-12-20T17:10:17Z` → `2026-12-20T18:10:10Z`; details in `build-release-summary.json`).
- Non-fatal warnings in the release build:
  - 2 existing dead-code warnings in `lsp.rs` (`KILL_GRACE_MS`) and `science_runs.rs` (`RunFile::ALL`).
  - GNU ld `.rsrc merge failure: multiple non-default manifests` (`#[warn(linker_messages)]`);
    exit code stayed 0 and `dirgha-desktop.exe` was produced. This comes from the MinGW linker's
    resource merging, not from the profile flags.
- This was a cold build (no prior `target/release`), so the duration includes all dependencies.

## 4. Measured output

Raw sizes and `gzip -9` (mtime 0) sizes, from `measure.py` → `size-metrics.json`:

| Artifact (`src-tauri/target/release/`) | Raw bytes | Raw MiB | gzip -9 bytes | gzip -9 MiB |
|---|---:|---:|---:|---:|
| **`dirgha-desktop.exe`** (shipped binary) | **8,771,072** | **8.365** | **3,638,505** | **3.470** |
| `dirgha_desktop_lib.dll` (cdylib) | 15,963,136 | 15.224 | 5,921,629 | 5.647 |
| `libdirgha_desktop_lib.a` (staticlib) | 132,563,788 | 126.423 | 38,033,062 | 36.271 |
| `libdirgha_desktop_lib.rlib` | 31,614,130 | 30.150 | 7,674,949 | 7.319 |

`dirgha-desktop.exe` SHA-256:
`a26703dbf06d4ab9f8b64d8840f749cc521d146e218941559f565945e18bf4ae`

gzip -9 compresses the exe by **58.5%** (raw → gz). `objdump -h` reports **0 `.debug*` sections**
in the exe, consistent with `strip = true`.

## 5. Baseline and expected effect

- **Measured before/after is not available.** No release binary existed before and the existing
  `target/debug` tree has no linked exe; rebuilding with the default release profile would have
  cost another ~1 hour. Treat the comparison below as theoretical, not a measured delta.
- Theoretical before (Cargo defaults): `lto = off`, `codegen-units = 16`, `strip = none`,
  `panic = "unwind"`, `opt-level = 3`.
- Expected effect of the change: `lto = "thin"` + `codegen-units = 1` typically trades build time
  for a **5–15% smaller and faster** binary; `strip = true` removes symbol/debug tables;
  `panic = "abort"` removes unwinding landing pads and tables. The measured cold release build
  took ~60 minutes at `-j 2` on this 4-CPU/8 GB host. If a strictly size-minimal binary is wanted
  later, `opt-level = "s"` or `"z"` would shrink further at some speed cost; this profile keeps
  `opt-level = 3` for speed.

## 6. `cargo check`

```
cargo check --manifest-path src-tauri/Cargo.toml
Finished `dev` profile [unoptimized + debuginfo] target(s) in 1m 12s
CARGO_CHECK_EXIT=0   (wall clock 74.5 s)
```

Log: `cargo-check.log`. Only the two pre-existing dead-code warnings appear; the profile does
not break the build.

## Files

- `README.md` — this report
- `run-build.ps1` — reproducible timed release build script
- `build-release.log` — full cargo release build output
- `build-release-summary.json` — exit code, timestamps, duration
- `measure.py` / `size-metrics.json` — raw + gzip -9 sizes and SHA-256
- `cargo-check.log` — `cargo check` output
