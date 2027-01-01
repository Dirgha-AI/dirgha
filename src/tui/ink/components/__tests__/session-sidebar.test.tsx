/**
 * SessionSidebar: the in-TUI session list (T-14). Rows come from the
 * session store summaries; arrow keys move the cursor, Enter opens the
 * highlighted session, Esc closes the sidebar.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { describe, expect, it } from "vitest";
import * as React from "react";
import { render } from "ink";
import type { SessionSummary } from "../../../../context/session.js";
import { SessionSidebar, sessionAge } from "../SessionSidebar.js";
import { CaptureStream, FakeStdin, settle, stripAnsi } from "./fake-terminal.js";

const DOWN = "\x1b[B";
const UP = "\x1b[A";
const ENTER = "\r";
const ESC = "\x1b";

function summary(id: string, title: string | undefined, minutesAgo: number): SessionSummary {
  return {
    id,
    ...(title !== undefined ? { title } : {}),
    updatedAt: new Date(Date.now() - minutesAgo * 60_000).toISOString(),
    messageCount: 3,
    path: `/tmp/${id}.jsonl`,
  };
}

function mount(props: {
  sessions: SessionSummary[];
  activeId: string;
  loading?: boolean;
  onOpen: (id: string) => void;
  onCancel: () => void;
}) {
  const stdout = new CaptureStream();
  const stdin = new FakeStdin();
  const ink = render(React.createElement(SessionSidebar, props), {
    stdout: stdout as unknown as NodeJS.WriteStream,
    stderr: new CaptureStream() as unknown as NodeJS.WriteStream,
    stdin: stdin as unknown as NodeJS.ReadStream,
    exitOnCtrlC: false,
    patchConsole: false,
    debug: true,
  });
  return {
    stdin,
    frame: () => stripAnsi(stdout.frames.at(-1) ?? ""),
    cleanup: async () => {
      ink.unmount();
      await settle(10);
    },
  };
}

describe("SessionSidebar", () => {
  it("formats ages compactly", () => {
    const now = new Date("2027-01-01T12:00:00.000Z");
    expect(sessionAge("2027-01-01T11:59:40.000Z", now)).toBe("now");
    expect(sessionAge("2027-01-01T11:45:00.000Z", now)).toBe("15m");
    expect(sessionAge("2027-01-01T09:00:00.000Z", now)).toBe("3h");
    expect(sessionAge("2026-12-30T12:00:00.000Z", now)).toBe("2d");
    expect(sessionAge("not-a-date", now)).toBe("?");
  });

  it("lists saved sessions with the active one marked", async () => {
    const m = mount({
      sessions: [summary("sess-aaaa", "Triage queue", 5), summary("sess-bbbb", undefined, 120)],
      activeId: "sess-aaaa",
      onOpen: () => {},
      onCancel: () => {},
    });
    try {
      await settle(30);
      expect(m.frame()).toContain("sessions (2)");
      expect(m.frame()).toContain("Triage queue");
      expect(m.frame()).toContain("sess-bbb");
      expect(m.frame()).toContain("3 msg");
    } finally {
      await m.cleanup();
    }
  });

  it("opens the highlighted session with Enter and closes on Esc", async () => {
    const opened: string[] = [];
    let cancelled = 0;
    const m = mount({
      sessions: [summary("sess-aaaa", "One", 1), summary("sess-bbbb", "Two", 2), summary("sess-cccc", "Three", 3)],
      activeId: "sess-aaaa",
      onOpen: (id) => opened.push(id),
      onCancel: () => {
        cancelled += 1;
      },
    });
    try {
      await settle(30);
      m.stdin.write(DOWN);
      await settle(30);
      m.stdin.write(ENTER);
      await settle(30);
      expect(opened).toEqual(["sess-bbbb"]);

      m.stdin.write(UP);
      await settle(20);
      m.stdin.write(UP);
      await settle(20);
      m.stdin.write(ENTER);
      await settle(30);
      expect(opened).toEqual(["sess-bbbb", "sess-aaaa"]);

      m.stdin.write(ESC);
      await settle(30);
      expect(cancelled).toBe(1);
    } finally {
      await m.cleanup();
    }
  });

  it("shows an empty state before any session is saved", async () => {
    const m = mount({ sessions: [], activeId: "none", loading: false, onOpen: () => {}, onCancel: () => {} });
    try {
      await settle(30);
      expect(m.frame()).toContain("no saved sessions yet");
    } finally {
      await m.cleanup();
    }
  });
});
