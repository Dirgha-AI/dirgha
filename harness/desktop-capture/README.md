# Desktop capture harness (Swarm 2)

Drives the real desktop `<App>` from `desktop/src` under Xvfb in headed Chromium, records a 60 fps MP4 plus step PNGs, and emits a machine-readable result per workflow. No product code changes; the harness owns its entry, deterministic runtime and fixtures.

## Captured vs simulated

- **Captured:** desktop React shell, CSS modules, i18n, state, clicks/typing/wheel/command palette/downloads, 60 fps x11grab MP4 of the Chromium window, Playwright step PNGs, console errors, unhandled rejections, input-to-paint latency (keydown/wheel to the next animation frame), rAF frame gaps (a drop is a gap over 30 ms, 1.8x the 60 fps interval).
- **Simulated:** Tauri native shell and OS window chrome are not built (web client runs in Chromium); Python `app_server` RPC is replaced by the harness runtime (`runtime.mjs`, `scenario.mjs`); model replies come from a local fake OpenAI-compatible endpoint (`fake-model-server.mjs`, $0, deterministic); cold start measures web-client boot to the first onboarding screen, not native process or sidecar startup. The desktop composer handles DOM file drops in `desktop/src` and native Tauri drag-drop events through the webview bridge, so `file-drop` drives both the shipped attach-workspace-files control and a synthetic `drop` event.

## Workflows

`cold-start`, `model-switch`, `file-drop`, `approval-drawer`, `diff-view`, `transcript-export`, `update-toggle`, `session-sidebar`, `subagent-tree`, `export-json`. Assertion names match the Captain Capy Drive enterprise-parity eval spec (`~/.capy/drive/captain-dirgha-mission/specs/eval-enterprise-parity.yaml`, not checked into this repository) where one exists (`cold_start_under_3s`, `transcript_md_valid`, `input_to_paint_under_100ms`, `zero_frame_drops`, `approval_drawer_fires`, `tree_renders_cleanly`).

## Run

```bash
cd desktop && npm ci --no-audit --no-fund && cd ..
node harness/desktop-capture/capture.mjs --out=/path/to/artifacts   # needs Xvfb, ffmpeg, chromium, node 22+
node --test harness/desktop-capture/tests/*.test.mjs                # unit tests, no browser
```

Options: `--repo=`, `--out=`, `--display=:99`, `--width=1440`, `--height=900`, `--only=cold-start,diff-view`, `--chromium=`. Exits 1 when any workflow fails.

Each run uses a private Vite cache dir and, when no live Xvfb owns `--display`, starts Xvfb and stops it on exit (a stale `/tmp/.X11-unix/X<N>` socket is replaced). On a shared host give each concurrent run its own `--display`.

## Output

`result.json` (`schema: dirgha.desktop-capture/v1`) with `environment`, `capture.video` (fps, frames, expectedFrames, droppedFrames, real/simulated), `fakeModel.calls`, `workflows[]`, `summary`; one `workflows/<id>.json` per workflow; `desktop-capture.mp4`; `screenshots/<workflow>/NN-step.png`; `downloads/`. Each workflow result carries `assertions`, `latency` (count/p50/p95/max/overThreshold), `frameDrops`, `consoleErrors`, `unhandledRejections`, `videoOffsetMs`, `screenshots`.
