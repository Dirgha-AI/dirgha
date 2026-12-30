/**
 * Regression tests for the interactive TUI frame renderer.
 *
 * The bug: during fast output Ink repainted the whole live block with
 * erase-lines + full redraw every frame, and whenever the frame grew taller
 * than the terminal it emitted a full-screen clear (`ESC[2J ESC[3J ESC[H`)
 * followed by a complete repaint. Terminals that drop synchronized output
 * (tmux < 3.5) showed stale lines painted over new ones — the "double text
 * layer" jitter.
 *
 * These tests pin the fix:
 *   1. The shipped render options use Ink's incremental (diff) renderer at a
 *      frame budget of at most 60 fps.
 *   2. An update writes only the changed line; unchanged lines are not
 *      repainted.
 *   3. A long, fast stream never triggers a full-screen clear.
 */
import { describe, test, expect } from "vitest";
import { Writable } from "node:stream";
import { EventEmitter } from "node:events";
import * as React from "react";
import { Box, Text, render } from "ink";
import { INK_RENDER_OPTIONS } from "../tui/ink/render-options.js";
import { App } from "../tui/ink/App.js";
import { createEventStream } from "../kernel/event-stream.js";
import { ProviderRegistry } from "../providers/index.js";
import { createToolRegistry, builtInTools } from "../tools/index.js";
import { createSessionStore } from "../context/session.js";
import { SlashRegistry } from "../cli/slash.js";
import {
  countLines,
  findLastSafeSplitPoint,
  liveChunkLimit,
  liveRowLimit,
  splitLiveText,
} from "../tui/ink/markdown/split-point.js";
import { useEventProjection } from "../tui/ink/use-event-projection.js";

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

class CaptureStream extends Writable {
  frames: string[] = [];
  columns = 100;
  rows = 30;
  isTTY = true;

  _write(chunk: Buffer, _enc: string, cb: () => void): void {
    this.frames.push(chunk.toString("utf8"));
    cb();
  }
  cursorTo(): void {}
  clearLine(): void {}
  moveCursor(): void {}
  getWindowSize(): [number, number] {
    return [this.columns, this.rows];
  }
}

class FakeStdin extends EventEmitter {
  isTTY = true;
  setEncoding(): void {}
  read(): null {
    return null;
  }
  resume(): void {}
  pause(): void {}
  setRawMode(): this {
    return this;
  }
  ref(): this {
    return this;
  }
  unref(): this {
    return this;
  }
}

function baseConfig(overrides: Record<string, unknown> = {}) {
  return {
    model: "inclusionai/ling-2.6-1t:free",
    cheapModel: "deepseek-ai/deepseek-v4-flash",
    summaryModel: "moonshotai/kimi-k2.5",
    maxTurns: 8,
    showThinking: false,
    vimMode: false,
    autoApproveTools: ["shell"],
    skills: { enabled: true },
    smartRoute: { enabled: false },
    compaction: { triggerTokens: 120_000, preserveLastTurns: 6 },
    telemetry: { enabled: false },
    altBuffer: false,
    alternateBuffer: false,
    ...overrides,
  };
}

function mountApp() {
  const stdout = new CaptureStream();
  const stderr = new CaptureStream();
  const stdin = new FakeStdin();
  const events = createEventStream();
  const element = React.createElement(App, {
    events,
    registry: createToolRegistry(builtInTools),
    providers: new ProviderRegistry(),
    sessions: createSessionStore(),
    config: baseConfig(),
    cwd: "/tmp",
    slashCommands: [],
    slashRegistry: new SlashRegistry(),
  } as never);
  const ink = render(element, {
    ...INK_RENDER_OPTIONS,
    stdout: stdout as unknown as NodeJS.WriteStream,
    stderr: stderr as unknown as NodeJS.WriteStream,
    stdin: stdin as unknown as NodeJS.ReadStream,
    patchConsole: false,
    interactive: true,
  });
  return {
    stdout,
    events,
    cleanup: async () => {
      ink.unmount();
      events.close();
      await sleep(40);
    },
  };
}

const ANSI = /\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07]*\x07|\x1b[=>]/g;
const strip = (s: string): string => s.replace(ANSI, "").replace(/\r/g, "");

describe("Ink render options", () => {
  test("incremental diff rendering is on with a 16-33ms frame budget", () => {
    expect(INK_RENDER_OPTIONS.incrementalRendering).toBe(true);
    expect(INK_RENDER_OPTIONS.maxFps).toBeGreaterThanOrEqual(30);
    expect(INK_RENDER_OPTIONS.maxFps).toBeLessThanOrEqual(61);
    expect(INK_RENDER_OPTIONS.exitOnCtrlC).toBe(false);
  });
});

describe("incremental frame writes", () => {
  test("an update writes only the changed line, not unchanged lines", async () => {
    const stdout = new CaptureStream();
    const stdin = new FakeStdin();

    function Frame(props: { tick: number }): React.JSX.Element {
      return React.createElement(
        Box,
        { flexDirection: "column" },
        React.createElement(Text, null, "UNCHANGED_LINE_ALPHA"),
        React.createElement(Text, null, "UNCHANGED_LINE_BETA"),
        React.createElement(Text, null, `counter ${props.tick}`),
      );
    }

    const ink = render(React.createElement(Frame, { tick: 0 }), {
      ...INK_RENDER_OPTIONS,
      stdout: stdout as unknown as NodeJS.WriteStream,
      stderr: stdout as unknown as NodeJS.WriteStream,
      stdin: stdin as unknown as NodeJS.ReadStream,
      patchConsole: false,
      interactive: true,
    });

    await sleep(80);
    const beforeCount = stdout.frames.length;
    expect(stdout.frames.join("")).toContain("counter 0");

    ink.rerender(React.createElement(Frame, { tick: 1 }));
    await sleep(120);

    const update = stdout.frames.slice(beforeCount).join("");
    expect(strip(update)).toContain("counter 1");
    // Diff renderer: unchanged lines are never rewritten in the update frame.
    expect(strip(update)).not.toContain("UNCHANGED_LINE_ALPHA");
    expect(strip(update)).not.toContain("UNCHANGED_LINE_BETA");

    ink.unmount();
    await sleep(40);
  });
});

describe("long fast stream never clears the screen", () => {
  test("a viewport-exceeding token burst produces no ESC[2J and keeps the last token", async () => {
    const m = mountApp();
    await sleep(120);

    m.events.emit({ type: "agent_start", sessionId: "s", model: "x" });
    m.events.emit({ type: "turn_start", turnId: "t0", turnIndex: 0 });
    m.events.emit({ type: "text_start" });

    // ~16k chars in one synchronous burst — far taller than the 30-row pty.
    let last = "";
    for (let i = 0; i < 1600; i++) {
      last = ` tok${i}`;
      m.events.emit({ type: "text_delta", delta: last });
      if (i % 48 === 47) m.events.emit({ type: "text_delta", delta: "\n\n" });
    }
    m.events.emit({ type: "text_end" });
    m.events.emit({ type: "turn_end", turnId: "t0", stopReason: "end_turn" });
    await sleep(600);

    const all = m.stdout.frames.join("");
    expect(all).not.toContain("\x1b[2J");
    expect(all).not.toContain("\x1b[3J");
    expect(strip(all)).toContain(last.trim());

    await m.cleanup();
  }, 20_000);
});

describe("live text chunking", () => {
  test("liveChunkLimit shrinks with the viewport and never exceeds the hard cap", () => {
    expect(liveChunkLimit(100, 30)).toBeLessThan(liveChunkLimit(160, 60));
    expect(liveChunkLimit(20, 10)).toBeGreaterThan(0);
    expect(liveChunkLimit(400, 200)).toBeLessThanOrEqual(5000);
  });

  test("findLastSafeSplitPoint honours the requested limit", () => {
    const content = `${"a".repeat(60)}\n\n${"b".repeat(60)}\n\n${"c".repeat(60)}`;
    const split = findLastSafeSplitPoint(content, 130);
    expect(split).toBeLessThanOrEqual(130);
    expect(split).toBeGreaterThan(0);
    expect(split % 1).toBe(0);
  });

  test("a fenced code block splits to the viewport cap with balanced fences", () => {
    const body = Array.from({ length: 400 }, (_, i) => `const value_${i} = ${i};`).join("\n");
    const content = `\`\`\`ts\n${body}\n\`\`\``;
    const split = splitLiveText(content, 300, 10);
    expect(split.committed.length).toBeGreaterThan(0);
    expect(split.pending.length).toBeLessThanOrEqual(300);
    expect(countLines(split.pending)).toBeLessThanOrEqual(10);
    const fenceLines = (s: string) =>
      s.split("\n").filter((l) => l.trimStart().startsWith("```")).length;
    for (const chunk of split.committed) {
      expect(fenceLines(chunk) % 2).toBe(0);
    }
    expect(fenceLines(split.pending) % 2).toBe(0);
    expect(split.pending.startsWith("```ts")).toBe(true);
  });

  test("newline-dense output is bounded by rows, not just characters", () => {
    const content = Array.from({ length: 300 }, () => "x").join("\n");
    const split = splitLiveText(content, 5000, 10);
    expect(split.committed.length).toBeGreaterThan(0);
    expect(countLines(split.pending)).toBeLessThanOrEqual(10);
    expect(liveRowLimit(30)).toBeLessThan(liveRowLimit(60));
  });

  test("every character survives the split exactly once, in order", () => {
    const content = Array.from(
      { length: 120 },
      (_, i) => `line ${i} ${"z".repeat(40)}`,
    ).join("\n\n");
    const split = splitLiveText(content, 400, 8);
    expect(split.committed.length).toBeGreaterThan(0);
    expect(split.pending.length).toBeLessThanOrEqual(400);
    expect(countLines(split.pending)).toBeLessThanOrEqual(8);
    const squash = (s: string) => s.replace(/\s+/g, "");
    expect(squash(split.committed.join("") + split.pending)).toBe(squash(content));
  });
});

describe("projection keeps every token across splits", () => {
  test("streamed tokens are split into committed history without loss", async () => {
    const events = createEventStream();
    const committed: string[] = [];
    let liveText = "";

    function Probe(): React.JSX.Element {
      const projection = useEventProjection(events, {
        onCommitSplit: (item) => {
          if (item.kind === "text") committed.push(item.content);
        },
      });
      liveText = projection.liveItems
        .filter((it): it is Extract<typeof it, { kind: "text" }> => it.kind === "text")
        .map((it) => it.content)
        .join("");
      return React.createElement(Text, null, liveText || " ");
    }

    const stdout = new CaptureStream();
    const stdin = new FakeStdin();
    const ink = render(React.createElement(Probe), {
      ...INK_RENDER_OPTIONS,
      stdout: stdout as unknown as NodeJS.WriteStream,
      stderr: stdout as unknown as NodeJS.WriteStream,
      stdin: stdin as unknown as NodeJS.ReadStream,
      patchConsole: false,
      interactive: true,
    });

    const tokens: string[] = [];
    events.emit({ type: "agent_start", sessionId: "split", model: "x" });
    events.emit({ type: "turn_start", turnId: "t0", turnIndex: 0 });
    events.emit({ type: "text_start" });
    for (let i = 0; i < 600; i++) {
      const delta = i % 20 === 19 ? ` tok${i}\n` : ` tok${i}`;
      tokens.push(delta);
      events.emit({ type: "text_delta", delta });
    }
    events.emit({ type: "text_end" });
    await sleep(400);

    expect(committed.length).toBeGreaterThan(0);
    const squash = (s: string) => s.replace(/\s+/g, "");
    expect(squash(committed.join("") + liveText)).toBe(squash(tokens.join("")));
    expect(liveText).not.toContain("tok0 ");
    expect(countLines(liveText)).toBeLessThanOrEqual(liveRowLimit() + 1);

    ink.unmount();
    events.close();
    await sleep(40);
  }, 20_000);
});
