import { describe, expect, it } from "vitest";
import * as React from "react";
import { render } from "ink";
import { SessionSidebar, sessionSidebarRow } from "../SessionSidebar.js";
import { CaptureStream, FakeStdin, settle, stripAnsi } from "./fake-terminal.js";
import type { SessionSummary } from "../../../../context/session.js";

const ESC = "\x1b";
const ENTER = "\r";
const DOWN = "\x1b[B";

const SESSIONS: SessionSummary[] = [
  {
    id: "aaaa1111bbbb2222",
    title: "Fix login",
    updatedAt: "2027-01-01T09:00:00.000Z",
    messageCount: 4,
    path: "/tmp/a.jsonl",
  },
  {
    id: "cccc3333dddd4444",
    title: "Review diff",
    updatedAt: "2027-01-01T08:30:00.000Z",
    messageCount: 2,
    path: "/tmp/c.jsonl",
  },
];

function mount(sessions: SessionSummary[] = SESSIONS, activeSessionId?: string) {
  const stdout = new CaptureStream();
  const stderr = new CaptureStream();
  const stdin = new FakeStdin();
  const picked: string[] = [];
  let cancelled = 0;
  const ink = render(
    React.createElement(SessionSidebar, {
      sessions,
      activeSessionId,
      onPick: (summary: SessionSummary) => picked.push(summary.id),
      onCancel: () => {
        cancelled += 1;
      },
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
    stdin,
    picked,
    get cancelled() {
      return cancelled;
    },
    frame: () => stripAnsi(stdout.frames.at(-1) ?? ""),
    cleanup: async () => {
      ink.unmount();
      await settle(10);
    },
  };
}

describe("SessionSidebar", () => {
  it("formats a row with title, short id and updated timestamp", () => {
    expect(sessionSidebarRow(SESSIONS[0]!)).toBe("Fix login  aaaa1111  2027-01-01 09:00");
    expect(sessionSidebarRow({ ...SESSIONS[0]!, title: "" })).toContain("(unnamed)");
  });

  it("renders sessions, marks the active one, and picks the highlighted row", async () => {
    const m = mount(SESSIONS, SESSIONS[0]!.id);
    await settle();
    const frame = m.frame();
    expect(frame).toContain("Sessions");
    expect(frame).toContain("Fix login");
    expect(frame).toContain("Review diff");
    expect(frame).toContain("> * Fix login");
    await m.cleanup();
  });

  it("moves the cursor with the arrow keys and opens the chosen session", async () => {
    const m = mount();
    await settle();
    m.stdin.write(DOWN);
    await settle();
    m.stdin.write(ENTER);
    await settle();
    expect(m.picked).toEqual([SESSIONS[1]!.id]);
    await m.cleanup();
  });

  it("cancels on Esc and shows an empty state with no sessions", async () => {
    const m = mount([]);
    await settle();
    expect(m.frame()).toContain("(no saved sessions)");
    m.stdin.write(ESC);
    await settle();
    expect(m.cancelled).toBe(1);
    await m.cleanup();
  });
});
