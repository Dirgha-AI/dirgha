# Mobile Network & SSE Resilience (M4)

<!-- evidence: mobile/src/__tests__/network-lifecycle.test.ts -->

This slice gives the mobile surface a testable network/stream core and the
320px-first views it drives. It adds no runtime dependencies: the native
network/app-state adapters accept plugin-shaped objects injected at the edge,
and fall back to browser events when no native plugin is present.

## Modules (`mobile/src/`)

| File | Responsibility |
| --- | --- |
| `network.ts` | `NetworkAdapter` interface, `navigator.onLine` + `online`/`offline` fallback, optional native plugin-shaped adapter, manual adapter for tests. |
| `lifecycle.ts` | `AppLifecycleAdapter` interface, `document.visibilityState` fallback, optional native app-state plugin-shaped adapter, manual adapter for tests. |
| `sse.ts` | `SseClient` with `Last-Event-ID` reconnect, bounded backoff, event dedupe, pause/resume; incremental SSE parser; fetch-stream and EventSource transports. |
| `plugin-handle.ts` | Shared cleanup for native plugin listener handles (sync when the handle is ready, best-effort for promises). |
| `runs.ts` | Run/session list store fed by stream events with defensive event-key dedupe and offline stale flag. |
| `diff.ts` | Unified diff parser and summary. |
| `views.ts` | DOM views for connection banner, run list with live status, and diff review with ARIA labels. |
| `styles.css` | 320px-first responsive layout, 44px touch targets, safe-area padding, reduced-motion guard, warm-mono token fallbacks. |

## Reconnect and resume semantics

- **Resume cursor.** `Last-Event-ID` is the event `id`, then an explicit `cursor`, then
  a `cursor`/`id` field inside a JSON payload. The cursor survives pause,
  offline, backgrounding and reconnects.
- **Backoff.** Exponential from 250 ms with factor 2, capped at
  `MAX_RECONNECT_DELAY_MS = 1500` ms. Every delay is strictly under two
  seconds; a server `retry` hint is clamped to the same ceiling. The attempt
  counter resets on a successful open, so a quick open/close failure reconnects
  at the base delay. Default attempt budget is 8 before the client reports
  `closed`.
- **Dedupe.** Accepted event keys (event id preferred, then explicit or payload
  cursor) are retained in a bounded window (default 2048). Replayed events after
  a reconnect or resume are dropped before subscribers see them. Events with no
  id or cursor are never suppressed.
- **Pause/resume.** Pause reasons are `offline`, `background` and `manual`.
  Pausing closes the active connection and cancels any reconnect timer. A
  resume only reconnects when no reason remains; it reconnects immediately
  (no backoff wait) with the last cursor.
- **Network adapter.** `createNetworkAdapter()` prefers an injected or detected
  plugin-shaped `Network` object, otherwise uses `navigator.onLine` with
  `online`/`offline` events. No Capacitor package is imported or added here;
  when `@capacitor/network` is added to the mobile dependencies, pass
  `Capacitor.Plugins.Network` (or the imported plugin) into the adapter.
- **Lifecycle adapter.** `createLifecycleAdapter()` prefers an injected or
  detected app-state plugin, otherwise listens to `visibilitychange`. The same
  wiring applies to `@capacitor/app` when it is added.

## UI surface

- `renderMobileShell` composes the connection banner, run list and diff review.
- The banner is a polite `role="status"` live region; offline and reconnecting
  states expose a labelled retry button.
- Run rows are buttons with `aria-label="Open run <title>, status <status>"`,
  `aria-current="true"` when selected, and text status badges (not colour-only).
- Diff review has a `Changed files` navigation, per-file `article` labels,
  scrollable hunk groups with `tabindex="0"`, and added/removed lines labelled
  for screen readers. Long paths and lines wrap or scroll inside the container
  rather than widening the 320px viewport.
- `styles.css` uses `@media (max-width: 420px)` compaction, 44px minimum
  interactive height, safe-area insets and a reduced-motion rule.

## Verification

From the repository root (root `vitest`/`typescript` devDependencies;
`mobile/vitest.config.ts` anchors its root to `mobile/`, so this never picks up
the CLI suite):

```bash
npx vitest run --config mobile/vitest.config.ts
npx tsc --noEmit -p mobile/tsconfig.json
```

The suite covers network toggle tests (offline pauses, online reconnects),
reconnect under two seconds on quick failures, bounded backoff, Last-Event-ID
propagation, no duplicate events after resume, background/foreground pause and
resume, fetch-stream and EventSource transports, run store live status, diff
parsing, ARIA labels and stylesheet responsiveness rules.

## Known limits / remaining M4 work

- Native `@capacitor/network` and `@capacitor/app` packages are not yet in
  `mobile/package.json`; the adapters are ready for them but the shell must
  pass the plugin objects when those dependencies land.
- Emulator/physical-device network toggling and lifecycle instrumentation are
  not run in this environment; only deterministic unit/jsdom tests are
  executed here.
- Screenshots at 320/768/1440 require the hosted web console build; this slice
  ships the mobile views and stylesheet, not a rendered screenshot.
- Offline outbox/queue replay and approval conflict handling belong to M5; this
  slice pauses the stream and keeps the resume cursor.
