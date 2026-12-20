# desktop/src/app/window — window host boundary

Purpose: every decision about desktop windows, kept in TypeScript so it can
be tested against a fake host. Nothing in this folder touches a real window,
display or file directly; the native shell is behind an injected adapter.

| Module | Responsibility |
|---|---|
| `types.ts` | Geometry, display, durable-store and default-size types |
| `windowState.ts` | Bounds validation: clamp, recenter, off-screen recovery |
| `singleInstance.ts` | Launch argv/deep-link parsing and instance handoff |
| `multiRoot.ts` | Several workspace roots per window |
| `recovery.ts` | Crash-survivable session snapshot (windows, roots) |
| `targets.ts` | One target per window (Session/file/home) + dedupe key |
| `platform.ts` | `WindowPlatform` interface + single-window web adapter |
| `tauriPlatform.ts` | Tauri v2 adapter (lazy imports) + platform factory |
| `layoutSnapshot.ts` | Versioned multi-window layout parse/build |
| `layoutRestore.ts` | One-time restore against the current displays |
| `targetHydration.ts` | Read/update one labelled window's persisted target |
| `windowPlacement.ts` | Cascade placement and `win-N` label allocation |
| `lifecycleTypes.ts` | Public result/view vocabulary |
| `lifecycle.ts` | `WindowLifecycle`: open/focus/close/restore/last-window |

Invariants:
- **One target per window.** `WindowLifecycle.open` focuses the window
  already showing the target and never creates a duplicate.
- **Fail closed.** A refused or missing confirmation keeps the window open;
  a refused host create/close is reported, never recorded as success.
- **Injected host.** OS/window/dialog/quit operations go through
  `WindowPlatform`. Tests inject a fake; the web build uses
  `createWebWindowPlatform` and reports one window honestly.
- **Strict persistence.** A corrupt, duplicate-label or foreign-version
  layout restores a fresh session; it is never half-read.
- **No new runtime dependencies.** Tauri APIs are imported lazily inside the
  native adapter; importing this folder in a browser loads nothing native.
- Modules stay under 400 lines: split by responsibility, add tests beside
  the module.

Test command (from `desktop/`):
`npx vitest run src/app/window`
