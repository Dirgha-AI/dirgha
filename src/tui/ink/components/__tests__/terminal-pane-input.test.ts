/**
 * Terminal pane input regression: a command delivered as one multi-character
 * chunk (a paste or a batched PTY write) must land in the pane buffer and run
 * on Enter, not be dropped by a single-keystroke guard.
 */

import { describe, expect, it } from "vitest";
import * as React from "react";
import { render } from "ink";
import { TerminalPane } from "../TerminalPane.js";
import { CaptureStream, FakeStdin, settle, stripAnsi } from "./fake-terminal.js";

describe("TerminalPane input", () => {
  it("accepts a multi-character chunk and runs it on Enter", async () => {
    const stdout = new CaptureStream();
    const stderr = new CaptureStream();
    const stdin = new FakeStdin();
    const calls: string[] = [];
    const ink = render(
      React.createElement(TerminalPane, {
        cwd: "/tmp/work",
        onClose: () => {},
        run: async (command: string) => {
          calls.push(command);
          return { output: "TUI_MARKER\n", exitCode: 0 };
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
    const frame = (): string => stripAnsi(stdout.frames.at(-1) ?? "");
    try {
      await settle(60);
      stdin.write("echo TUI_MARKER");
      await settle(80);
      expect(frame()).toContain("› echo TUI_MARKER");
      stdin.write("\r");
      await settle(150);
      expect(calls).toEqual(["echo TUI_MARKER"]);
      expect(frame()).toContain("$ echo TUI_MARKER");
    } finally {
      ink.unmount();
      await settle(20);
    }
  });
});
