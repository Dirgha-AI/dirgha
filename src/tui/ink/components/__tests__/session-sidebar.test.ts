/** SessionSidebar: lists the open session tabs and marks the active one (T-14). */

import { describe, expect, it } from "vitest";
import * as React from "react";
import { render } from "ink";
import { SessionSidebar } from "../SessionSidebar.js";
import { CaptureStream, FakeStdin, stripAnsi } from "./fake-terminal.js";

function mount(tabs: Array<{ id: string; name: string; sessionId: string; createdAt: number }>, activeId: string | null) {
  const stdout = new CaptureStream();
  const stderr = new CaptureStream();
  const stdin = new FakeStdin();
  const ink = render(React.createElement(SessionSidebar, { tabs, activeId }), {
    stdout: stdout as unknown as NodeJS.WriteStream,
    stderr: stderr as unknown as NodeJS.WriteStream,
    stdin: stdin as unknown as NodeJS.ReadStream,
    exitOnCtrlC: false,
    patchConsole: false,
    debug: true,
  });
  return {
    frame: () => stripAnsi(stdout.frames.at(-1) ?? ""),
    cleanup: () => ink.unmount(),
  };
}

const TABS = [
  { id: "tab-1", name: "main", sessionId: "s1", createdAt: 1 },
  { id: "tab-2", name: "review", sessionId: "s2", createdAt: 2 },
];

describe("SessionSidebar", () => {
  it("lists every session tab and marks the active one", () => {
    const view = mount(TABS, "tab-2");
    try {
      const frame = view.frame();
      expect(frame).toContain("Sessions (2)");
      expect(frame).toContain("main");
      expect(frame).toContain("review");
      expect(frame).toMatch(/▸\s*review/);
    } finally {
      view.cleanup();
    }
  });

  it("renders nothing when there are no tabs", () => {
    const view = mount([], null);
    try {
      expect(view.frame().trim()).toBe("");
    } finally {
      view.cleanup();
    }
  });
});
