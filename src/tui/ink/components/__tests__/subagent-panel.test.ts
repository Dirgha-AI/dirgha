/**
 * SubagentPanel: child-session discovery from `tool_exec_end` metadata and
 * keyboard navigation into a child transcript (A-07).
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { describe, expect, it } from "vitest";
import * as React from "react";
import { render } from "ink";
import { createEventStream } from "../../../../kernel/event-stream.js";
import { SubagentPanel, cycleChild } from "../SubagentPanel.js";
import { CaptureStream, FakeStdin, settle, stripAnsi } from "./fake-terminal.js";

const ALT_DOWN = "\x1b[1;3B";
const ALT_UP = "\x1b[1;3A";
const ALT_ENTER = "\x1b\r";

function mount(onOpenChild?: (sessionId: string) => void) {
  const events = createEventStream();
  const stdout = new CaptureStream();
  const stderr = new CaptureStream();
  const stdin = new FakeStdin();
  const opened: string[] = [];
  const ink = render(
    React.createElement(SubagentPanel, {
      events,
      onOpenChild: onOpenChild ?? ((id: string) => opened.push(id)),
    }),
    {
      stdout: stdout as unknown as NodeJS.WriteStream,
      stderr: stderr as unknown as NodeJS.WriteStream,
      stdin: stdin as unknown as NodeJS.ReadStream,
      exitOnCtrlC: false,
      patchConsole: false,
      debug: true,
    },
  );
  return {
    events,
    stdin,
    opened,
    frame: () => stripAnsi(stdout.frames.at(-1) ?? ""),
    cleanup: async () => {
      ink.unmount();
      events.close();
      await settle(10);
    },
  };
}

function childEnded(id: string, sessionId: string) {
  return {
    type: "tool_exec_end" as const,
    id,
    output: "done",
    isError: false,
    durationMs: 1,
    metadata: { subSessionId: sessionId },
  };
}

describe("SubagentPanel child navigation", () => {
  it("wraps the selection index in both directions", () => {
    expect(cycleChild(0, 1, 3)).toBe(1);
    expect(cycleChild(2, 1, 3)).toBe(0);
    expect(cycleChild(0, -1, 3)).toBe(2);
    expect(cycleChild(5, 0, 3)).toBe(2);
    expect(cycleChild(4, 1, 0)).toBe(0);
  });

  it("lists child sessions and opens the selected one with Alt+Enter", async () => {
    const m = mount();
    try {
      m.events.emit(childEnded("call-1", "root-a-sub-11111111"));
      m.events.emit(childEnded("call-2", "root-a-sub-22222222"));
      await settle(40);
      expect(m.frame()).toContain("root-a-sub-11111111");
      expect(m.frame()).toContain("root-a-sub-22222222");

      m.stdin.write(ALT_DOWN);
      await settle(40);
      const selectedLine = m.frame()
        .split("\n")
        .find((line) => line.includes("▸"));
      expect(selectedLine).toContain("root-a-sub-22222222");

      m.stdin.write(ALT_ENTER);
      await settle(40);
      expect(m.opened).toEqual(["root-a-sub-22222222"]);

      m.stdin.write(ALT_UP);
      await settle(40);
      m.stdin.write(ALT_ENTER);
      await settle(40);
      expect(m.opened).toEqual(["root-a-sub-22222222", "root-a-sub-11111111"]);
    } finally {
      await m.cleanup();
    }
  });

  it("stays read-only without an onOpenChild handler", async () => {
    const events = createEventStream();
    const stdout = new CaptureStream();
    const ink = render(
      React.createElement(SubagentPanel, { events }),
      {
        stdout: stdout as unknown as NodeJS.WriteStream,
        stdin: new FakeStdin() as unknown as NodeJS.ReadStream,
        exitOnCtrlC: false,
        patchConsole: false,
        debug: true,
      },
    );
    try {
      events.emit(childEnded("call-1", "root-a-sub-33333333"));
      await settle(40);
      expect(stripAnsi(stdout.frames.at(-1) ?? "")).toContain("root-a-sub-33333333");
    } finally {
      ink.unmount();
      events.close();
    }
  });
});
