# CLI render performance & replay

<!-- evidence: src/__tests__/markdown-incremental.test.ts src/__tests__/tui-jitter.test.ts src/__tests__/tui-render-perf.test.ts -->

This document covers the render-performance slice of the CLI TUI:
startup/time-to-first-draw instrumentation, the per-turn usage footer,
incremental markdown rendering, resize replay, and reduced-motion.

## Startup / time-to-first-draw

- `runInkTUI` (`src/tui/ink/index.ts`) records marks with
  `createStartupTimer()` (`src/tui/startup-timing.ts`): `logo`, `mount`, and
  the first Ink `onRender` callback (`firstDraw`), plus the renderer's own
  `renderTime`. Node's `performance.now()` is relative to process start, so
  the reported `first-draw` is absolute milliseconds from process boot.
- Set `DIRGHA_DEBUG_TIMING=1` or pass `--debug-timing` to emit a single
  stderr line on first draw:
  `[startup] first-draw 57.0ms render=4.2ms (budget=750ms ok)`.
  Diagnostics go to stderr only; stdout stays clean.
- Budget constant: `FIRST_DRAW_BUDGET_MS = 750` in
  `src/tui/startup-timing.ts`.
- Deterministic harness (`src/__tests__/tui-render-perf.test.ts`) warms up
  one-time module/JIT cost, then measures 8 fresh App mounts to first
  `onRender`. Measured on the 2026-12-19 shared 2-core/8 GB host:
  min 33 ms, median 57 ms, p95 125 ms, max 125 ms (cold first mount before
  warm-up was ~1.7 s; the harness discards warm-up samples). The 750 ms
  budget leaves ~6x headroom for neighbour CPU contention.

## Per-turn footer

- After each `agent_end`, the TUI commits a footer transcript item built by
  `formatTurnFooter()` (`src/tui/turn-footer.ts`):

  ```
  in 1.2k · out 340 · 170 tok/s · context 12% (15.4k/128k)
  ```

- `in` / `out` come from `usage` events for the turn; TPS is
  `round(outputTokens / durationMs * 1000)` using the `agent_start` →
  `agent_end` wall time; `context` uses the latest request's input + output
  tokens against `contextWindowFor(model)`.
- Missing data is never fabricated: absent usage, zero duration, or an
  unknown context window render as `—` (for example
  `in — · out — · tok/s — · context —`).

## Incremental markdown

- `IncrementalParser` (`src/tui/ink/markdown/parser.ts`) caches every block
  except the trailing one and re-parses only the trailing block's raw text
  plus the appended delta. Prefix block objects keep their identity.
- `MarkdownDisplay` memoises each `BlockView`, so appending a stream chunk
  only re-renders the changed trailing block. `getStats()` exposes
  `fullParses`, `incrementalParses`, `reparsedChars`, and
  `lastReparsedChars` for tests.
- Edits that are not append-only (shorter or rewritten text) fall back to a
  full parse; unclosed code fences, lists, tables, blockquotes and trailing
  newlines are handled without splitting or duplicating blocks.

## Frame diff rendering

- `runInkTUI` renders with `INK_RENDER_OPTIONS` (`src/tui/ink/render-options.ts`):
  `incrementalRendering: true` (Ink's diff renderer writes only the lines
  that changed since the previous frame) and `maxFps: 60` (one paint per
  ~16 ms frame). Ink wraps each frame write in synchronized output
  (DEC 2026, `ESC[?2026h` / `ESC[?2026l`); terminals that ignore the markers
  still only receive the changed lines, which is the fallback.
- The live streaming chunk is capped to the terminal (`splitLiveText()` in
  `src/tui/ink/markdown/split-point.ts` bounds both characters via
  `liveChunkLimit()` and rows via `liveRowLimit()`); the overflow is split
  into committed `<Static>` history. Keeping the frame shorter than the
  terminal keeps Ink out of its full-screen `clearTerminal` path, which is
  what produced the double-layer flash during fast output.
- Tests: `src/__tests__/ink-frame-diff.test.ts`.

## Resize replay & scrollback

- The Ink TUI defaults to the alternate screen buffer
  (`alternateBuffer: true`, configurable). It has no native scrollback, so
  `useResizeReplay()` (`src/tui/ink/use-resize-replay.ts`) briefly empties
  and restores the committed item list on dimension changes, making
  `<Static>` replay prior output at the new width.
- With `alternateBuffer: false` the TUI stays in the primary screen buffer:
  committed `<Static>` output goes to the terminal scrollback and resizing
  does not re-emit it (which would duplicate history).
- Live transcript items are re-rendered by Ink at the new dimensions and
  stay visible across resize.

## Reduced motion / animations toggle

- Config: `animations: false` in `~/.dirgha/config.json` or project config.
  Default is `true`.
- Environment: `DIRGHA_ANIMATIONS=0` (also `false|off|no`) disables motion;
  `DIRGHA_REDUCE_MOTION=1` (also `true|on|yes`) forces motion off and wins
  over config. CLI switches: `--no-animations` / `--animations`.
- When animations are off, `SpinnerGlyph` freezes on its first frame and
  keeps zero spinner timers/subscribers; streaming flush throttling and
  committed-history stability are unchanged.

## Verification

```bash
npx vitest run src/__tests__/tui-render-perf.test.ts src/__tests__/markdown-incremental.test.ts
npx vitest run src/__tests__/tui-jitter.test.ts src/__tests__/tui-render.test.ts src/__tests__/tui-smoke.test.ts
DIRGHA_ANIMATIONS=0 npx vitest run src/__tests__/tui-jitter.test.ts
npx tsc --noEmit -p tsconfig.json
```
