import { describe, test, expect, afterEach } from "vitest";
import { Writable } from "node:stream";
import { EventEmitter } from "node:events";
import * as React from "react";
import { render, Static, Text, useStdout } from "ink";
import { App } from "../tui/ink/App.js";
import { createEventStream } from "../kernel/event-stream.js";
import { ProviderRegistry } from "../providers/index.js";
import { createToolRegistry, builtInTools } from "../tools/index.js";
import { createSessionStore } from "../context/session.js";
import { SlashRegistry } from "../cli/slash.js";
import { minFlushMs } from "../tui/ink/is-small-terminal.js";
import {
  createStartupTimer,
  formatStartupTiming,
  summarizeTimings,
  withinBudget,
  percentile,
  FIRST_DRAW_BUDGET_MS,
} from "../tui/startup-timing.js";
import { formatTurnFooter } from "../tui/turn-footer.js";
import { resolveAnimations } from "../tui/motion.js";
import { MotionProvider } from "../tui/ink/motion-context.js";
import {
  SpinnerGlyph,
  _spinnerSubscriberCountForTests,
} from "../tui/ink/components/SpinnerGlyph.js";
import { useResizeReplay } from "../tui/ink/use-resize-replay.js";
import { SPINNER_FRAMES } from "../tui/ink/spinner-context.js";

const ANSI = /\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07]*\x07|\x1b[=>]/g;
const strip = (s: string): string => s.replace(ANSI, "").replace(/\r/g, "");

class CaptureStream extends Writable {
  frames: string[] = [];
  columns = 120;
  rows = 40;
  isTTY = true;

  _write(chunk: Buffer, _enc: string, cb: () => void): void {
    this.frames.push(chunk.toString("utf8"));
    cb();
  }
  cursorTo() {}
  clearLine() {}
  moveCursor() {}
}

class FakeStdin extends EventEmitter {
  isTTY = true;
  _buf: Buffer[] = [];

  setEncoding() {}
  read(): Buffer | null {
    return this._buf.shift() ?? null;
  }
  resume() {}
  pause() {}
  setRawMode() {
    return this;
  }
  ref() {}
  unref() {}
  pushChunk(chunk: string): void {
    this._buf.push(Buffer.from(chunk, "utf8"));
    this.emit("readable");
  }
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

const baseConfig = (overrides: Record<string, unknown> = {}) => ({
  model: "inclusionai/ling-2.6-1t:free",
  cheapModel: "deepseek-ai/deepseek-v4-flash",
  summaryModel: "moonshotai/kimi-k2.5",
  maxTurns: 8,
  showThinking: false,
  vimMode: false,
  autoApproveTools: <string[]>["shell"],
  skills: { enabled: true },
  smartRoute: { enabled: false },
  compaction: { triggerTokens: 120_000, preserveLastTurns: 6 },
  telemetry: { enabled: false },
  ...overrides,
});

function makeAppElement(
  events: ReturnType<typeof createEventStream>,
  config: Record<string, unknown>,
  registry = createToolRegistry(builtInTools),
  providers: unknown = new ProviderRegistry(),
  sessions = createSessionStore(),
) {
  return React.createElement(App, {
    events,
    registry,
    providers: providers as never,
    sessions,
    config: config as never,
    cwd: "/tmp",
    slashCommands: [],
    slashRegistry: new SlashRegistry(),
  });
}

function mountApp(
  config: Record<string, unknown> = baseConfig(),
  opts: { debug?: boolean; providers?: unknown } = {},
) {
  const stdout = new CaptureStream();
  const stderr = new CaptureStream();
  const stdin = new FakeStdin();
  const events = createEventStream();
  const element = makeAppElement(
    events,
    config,
    createToolRegistry(builtInTools),
    opts.providers ?? new ProviderRegistry(),
  );
  const ink = render(element, {
    stdout: stdout as unknown as NodeJS.WriteStream,
    stderr: stderr as unknown as NodeJS.WriteStream,
    stdin: stdin as unknown as NodeJS.ReadStream,
    exitOnCtrlC: false,
    patchConsole: false,
    debug: opts.debug ?? true,
    interactive: true,
  });
  return {
    stdout,
    stdin,
    events,
    ink,
    lastFrame: () => strip(stdout.frames.at(-1) ?? ""),
    everSeen: () => strip(stdout.frames.join("")),
    cleanup: async () => {
      ink.unmount();
      events.close();
      await sleep(40);
    },
  };
}

const flush = async () => {
  await sleep(minFlushMs() + 50);
};

async function waitFor(
  probe: () => string,
  pattern: RegExp | string,
  timeoutMs = 3000,
): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  let last = probe();
  while (Date.now() < deadline) {
    last = probe();
    if (typeof pattern === "string" ? last.includes(pattern) : pattern.test(last)) {
      return last;
    }
    await sleep(20);
  }
  return last;
}

// ──────────────────────────────────────────────────────────────
// Startup / TTFB measurement
// ──────────────────────────────────────────────────────────────
describe("startup timing", () => {
  test("timer marks, percentile and budget helpers are deterministic", () => {
    let t = 100;
    const timer = createStartupTimer({ startMs: 100, now: () => t });
    t = 150;
    expect(timer.mark("logo")).toBe(50);
    t = 180;
    timer.mark("mount");
    timer.setFirstRenderTime(7.5);
    t = 220;
    expect(timer.mark("firstDraw")).toBe(120);
    const snap = timer.snapshot();
    expect(snap).toEqual({
      logoMs: 50,
      mountMs: 80,
      firstDrawMs: 120,
      firstRenderTimeMs: 7.5,
    });
    expect(formatStartupTiming(snap, 150)).toContain("first-draw 120.0ms");
    expect(formatStartupTiming(snap, 150)).toContain("ok");
    expect(formatStartupTiming(snap, 100)).toContain("exceeded");

    const samples = [5, 1, 9, 3, 7, 2, 8, 4, 6, 10];
    expect(percentile(samples, 0.95)).toBe(10);
    expect(percentile(samples, 0.5)).toBe(5);
    const summary = summarizeTimings(samples);
    expect(summary.count).toBe(10);
    expect(summary.min).toBe(1);
    expect(summary.max).toBe(10);
    expect(withinBudget(summary, 10)).toBe(true);
    expect(withinBudget(summary, 9)).toBe(false);
  });

  test(
    "time-to-first-draw p95 stays within the documented budget",
    async () => {
      process.env["DIRGHA_NO_UPDATE_CHECK"] = "1";
      const measureOnce = async (): Promise<number> => {
        const stdout = new CaptureStream();
        const stderr = new CaptureStream();
        const stdin = new FakeStdin();
        const events = createEventStream();
        let resolveFirst: () => void;
        const first = new Promise<void>((r) => {
          resolveFirst = r;
        });
        const start = performance.now();
        const ink = render(
          makeAppElement(events, baseConfig({ animations: false })),
          {
            stdout: stdout as unknown as NodeJS.WriteStream,
            stderr: stderr as unknown as NodeJS.WriteStream,
            stdin: stdin as unknown as NodeJS.ReadStream,
            exitOnCtrlC: false,
            patchConsole: false,
            debug: true,
            interactive: true,
            onRender: () => {
              resolveFirst?.();
            },
          },
        );
        await first;
        const elapsed = performance.now() - start;
        ink.unmount();
        events.close();
        await sleep(10);
        return elapsed;
      };
      // Warm up one-time module/JIT costs before sampling so p95 reflects
      // steady-state first-draw rather than the very first import.
      await measureOnce();
      await measureOnce();
      const samples: number[] = [];
      const runs = 8;
      for (let i = 0; i < runs; i++) {
        samples.push(await measureOnce());
      }
      const summary = summarizeTimings(samples);
      // Documented budget (FIRST_DRAW_BUDGET_MS = 1000ms on a shared
      // 2-core host). Median/p95 stay far below it in normal runs; the
      // budget leaves headroom for neighbour CPU contention.
      expect(summary.count).toBe(runs);
      expect(summary.median).toBeGreaterThan(0);
      expect(summary.p95).toBeLessThanOrEqual(FIRST_DRAW_BUDGET_MS);
    },
    20_000,
  );
});

// ──────────────────────────────────────────────────────────────
// Per-turn footer
// ──────────────────────────────────────────────────────────────
describe("per-turn footer formatting", () => {
  test("formats tokens, TPS and context percentage", () => {
    const line = formatTurnFooter({
      inputTokens: 1234,
      outputTokens: 340,
      durationMs: 2000,
      contextTokens: 15360,
      contextWindow: 128000,
    });
    expect(line).toBe(
      "in 1.2k · out 340 · 170 tok/s · context 12% (15.4k/128k)",
    );
  });

  test("renders explicit unknowns when usage data is absent", () => {
    expect(formatTurnFooter({})).toBe(
      "in — · out — · tok/s — · context —",
    );
    expect(
      formatTurnFooter({
        inputTokens: 10,
        outputTokens: 5,
        durationMs: 0,
        contextTokens: 15,
        contextWindow: 0,
      }),
    ).toBe("in 10 · out 5 · tok/s — · context —");
  });

  test("formats millions and clamps nothing silently", () => {
    const line = formatTurnFooter({
      inputTokens: 2_500_000,
      outputTokens: 1000,
      durationMs: 500,
      contextTokens: 128000,
      contextWindow: 128000,
    });
    expect(line).toBe(
      "in 2.50M · out 1.0k · 2000 tok/s · context 100% (128k/128k)",
    );
  });

  test("App commits a footer after agent_end with real usage", async () => {
    const m = mountApp();
    await sleep(120);
    m.events.emit({ type: "agent_start", sessionId: "s", model: "x" });
    m.events.emit({ type: "turn_start", turnId: "t0", turnIndex: 0 });
    m.events.emit({ type: "text_start" });
    m.events.emit({ type: "text_delta", delta: "hello footer" });
    await flush();
    m.events.emit({ type: "text_end" });
    m.events.emit({
      type: "usage",
      inputTokens: 1000,
      outputTokens: 200,
      cachedTokens: 0,
    });
    m.events.emit({
      type: "turn_end",
      turnId: "t0",
      stopReason: "end_turn",
    });
    m.events.emit({
      type: "agent_end",
      sessionId: "s",
      stopReason: "end_turn",
      usage: { inputTokens: 1000, outputTokens: 200, cachedTokens: 0, costUsd: 0 },
    });
    const seen = await waitFor(
      m.everSeen,
      /in 1\.0k · out 200 · \d+ tok\/s · context \d+%/,
    );
    expect(seen).toMatch(/in 1\.0k · out 200 · \d+ tok\/s · context \d+%/);
    await m.cleanup();
  }, 10_000);

  test("App footer reports unknowns when no usage event arrived", async () => {
    const m = mountApp();
    await sleep(120);
    m.events.emit({ type: "agent_start", sessionId: "s", model: "x" });
    m.events.emit({ type: "agent_end", sessionId: "s", stopReason: "end_turn", usage: { inputTokens: 0, outputTokens: 0, cachedTokens: 0, costUsd: 0 } });
    const seen = await waitFor(
      m.everSeen,
      "in — · out — · tok/s — · context —",
    );
    expect(seen).toContain("in — · out — · tok/s — · context —");
    await m.cleanup();
  }, 10_000);
});

// ──────────────────────────────────────────────────────────────
// Reduced motion / flicker
// ──────────────────────────────────────────────────────────────
describe("reduce motion / animations toggle", () => {
  const originalAnimations = process.env["DIRGHA_ANIMATIONS"];
  const originalReduce = process.env["DIRGHA_REDUCE_MOTION"];

  afterEach(() => {
    if (originalAnimations === undefined) delete process.env["DIRGHA_ANIMATIONS"];
    else process.env["DIRGHA_ANIMATIONS"] = originalAnimations;
    if (originalReduce === undefined) delete process.env["DIRGHA_REDUCE_MOTION"];
    else process.env["DIRGHA_REDUCE_MOTION"] = originalReduce;
  });

  test("resolves env and config precedence", () => {
    expect(resolveAnimations({}, {})).toBe(true);
    expect(resolveAnimations({ animations: false }, {})).toBe(false);
    expect(resolveAnimations({}, { DIRGHA_ANIMATIONS: "0" })).toBe(false);
    expect(resolveAnimations({}, { DIRGHA_ANIMATIONS: "off" })).toBe(false);
    expect(resolveAnimations({}, { DIRGHA_REDUCE_MOTION: "1" })).toBe(false);
    expect(
      resolveAnimations(
        { animations: true },
        { DIRGHA_REDUCE_MOTION: "1" },
      ),
    ).toBe(false);
    expect(resolveAnimations({ animations: true }, { DIRGHA_ANIMATIONS: "0" })).toBe(true);
  });

  test("spinner holds a static frame and keeps zero timers when animations off", async () => {
    const stdout = new CaptureStream();
    const stdin = new FakeStdin();
    const ink = render(
      React.createElement(
        MotionProvider,
        { animations: false },
        React.createElement(SpinnerGlyph, { isActive: true }),
      ),
      {
        stdout: stdout as unknown as NodeJS.WriteStream,
        stderr: stdout as unknown as NodeJS.WriteStream,
        stdin: stdin as unknown as NodeJS.ReadStream,
        debug: true,
        exitOnCtrlC: false,
        patchConsole: false,
      },
    );
    await sleep(260);
    expect(_spinnerSubscriberCountForTests()).toBe(0);
    const seen = strip(stdout.frames.join(""));
    expect(seen).toContain(SPINNER_FRAMES[0]);
    for (const frame of SPINNER_FRAMES.slice(1)) {
      expect(seen).not.toContain(frame);
    }
    ink.unmount();
    await sleep(30);
    expect(_spinnerSubscriberCountForTests()).toBe(0);
  });

  test("flicker suite: streaming with animations off stays throttled and stable", async () => {
    const m = mountApp(baseConfig({ animations: false }));
    await sleep(140);
    m.events.emit({ type: "agent_start", sessionId: "s", model: "x" });
    m.events.emit({ type: "turn_start", turnId: "t0", turnIndex: 0 });
    m.events.emit({ type: "text_start" });
    await flush();
    const framesBefore = m.stdout.frames.length;
    for (let i = 0; i < 100; i++) {
      m.events.emit({ type: "text_delta", delta: "x" });
    }
    await sleep(550);
    const produced = m.stdout.frames.length - framesBefore;
    expect(produced).toBeLessThan(25);
    expect(_spinnerSubscriberCountForTests()).toBe(0);
    const seen = m.everSeen();
    expect(seen).not.toContain(SPINNER_FRAMES[1]);
    m.events.emit({ type: "text_end" });
    m.events.emit({ type: "turn_end", turnId: "t0", stopReason: "end_turn" });
    await flush();
    await m.cleanup();
  }, 10_000);
});

// ──────────────────────────────────────────────────────────────
// Resize replay / scrollback
// ──────────────────────────────────────────────────────────────
describe("resize replay", () => {
  test("hook bumps replay epoch on shrink in alternate buffer and replays Static", async () => {
    const items = ["PRIOR_OUTPUT_MARKER", "SECOND_LINE"];
    function Harness(): React.JSX.Element {
      const { stdout } = useStdout();
      const replay = useResizeReplay(
        stdout as unknown as { columns?: number; rows?: number; on?: Function; off?: Function },
        items,
        true,
      );
      return React.createElement(
        Static,
        { items: replay.items },
        (item: string) => React.createElement(Text, { key: item }, item),
      );
    }

    const stdout = new CaptureStream();
    const stdin = new FakeStdin();
    const ink = render(React.createElement(Harness), {
      stdout: stdout as unknown as NodeJS.WriteStream,
      stderr: stdout as unknown as NodeJS.WriteStream,
      stdin: stdin as unknown as NodeJS.ReadStream,
      debug: false,
      interactive: true,
      exitOnCtrlC: false,
      patchConsole: false,
    });
    // Wait for the first Static render to land before resizing. The margins
    // are generous because the full suite runs files in parallel and loaded CI
    // runners can delay React effects by more than a second.
    const ready = Date.now() + 8000;
    while (
      Date.now() < ready &&
      !strip(stdout.frames.join("")).includes("PRIOR_OUTPUT_MARKER")
    ) {
      await sleep(20);
    }
    const before = strip(stdout.frames.join("")).match(/PRIOR_OUTPUT_MARKER/g)?.length ?? 0;
    expect(before).toBeGreaterThanOrEqual(1);

    // Shrink the terminal and emit resize — Static remounts and re-emits.
    // Re-emit until the replay lands: the hook subscribes in useEffect, so a
    // single resize sent before that effect runs would be dropped under load.
    stdout.columns = 60;
    const deadline = Date.now() + 8000;
    let after = before;
    while (Date.now() < deadline && after <= before) {
      stdout.emit("resize");
      await sleep(20);
      after = strip(stdout.frames.join("")).match(/PRIOR_OUTPUT_MARKER/g)?.length ?? 0;
    }
    expect(after).toBeGreaterThan(before);

    // Growing the width must not duplicate prior output in alt-buffer? It
    // does replay too in alternate-buffer mode because rows/cols changed.
    ink.unmount();
    await sleep(30);
  }, 20_000);

  test("default scrollback mode does not duplicate Static output on shrink", async () => {
    const items = ["SCROLLBACK_ONCE"];
    function Harness(): React.JSX.Element {
      const { stdout } = useStdout();
      const replay = useResizeReplay(
        stdout as unknown as { columns?: number; rows?: number; on?: Function; off?: Function },
        items,
        false,
      );
      return React.createElement(
        Static,
        { items: replay.items },
        (item: string) => React.createElement(Text, { key: item }, item),
      );
    }
    const stdout = new CaptureStream();
    const stdin = new FakeStdin();
    const ink = render(React.createElement(Harness), {
      stdout: stdout as unknown as NodeJS.WriteStream,
      stderr: stdout as unknown as NodeJS.WriteStream,
      stdin: stdin as unknown as NodeJS.ReadStream,
      debug: false,
      interactive: true,
      exitOnCtrlC: false,
      patchConsole: false,
    });
    const ready = Date.now() + 8000;
    while (
      Date.now() < ready &&
      !strip(stdout.frames.join("")).includes("SCROLLBACK_ONCE")
    ) {
      await sleep(20);
    }
    stdout.columns = 60;
    // Emit more than once so the event cannot be lost to the hook's effect
    // timing; the width only changes once, so the replay is still single.
    for (let i = 0; i < 4; i += 1) {
      stdout.emit("resize");
      await sleep(25);
    }
    const count = strip(stdout.frames.join("")).match(/SCROLLBACK_ONCE/g)?.length ?? 0;
    expect(count).toBe(1);
    ink.unmount();
    await sleep(30);
  }, 20_000);

  test("App keeps prior live output visible across a resize shrink", async () => {
    const m = mountApp(baseConfig({ alternateBuffer: true }));
    await sleep(140);
    m.events.emit({ type: "agent_start", sessionId: "s", model: "x" });
    m.events.emit({ type: "turn_start", turnId: "t0", turnIndex: 0 });
    m.events.emit({ type: "text_start" });
    m.events.emit({ type: "text_delta", delta: "RESIZE_SURVIVOR_TEXT" });
    await waitFor(m.everSeen, "RESIZE_SURVIVOR_TEXT");
    expect(m.everSeen()).toContain("RESIZE_SURVIVOR_TEXT");

    m.stdout.columns = 70;
    m.stdout.emit("resize");
    const after = await waitFor(m.lastFrame, "RESIZE_SURVIVOR_TEXT");
    expect(after).toContain("RESIZE_SURVIVOR_TEXT");
    await m.cleanup();
  }, 10_000);
});
