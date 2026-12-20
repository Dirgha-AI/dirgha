/**
 * CLI-18: vim mode must work through the *rendered* composer, not just the
 * reducer. This mounts the real `InputBox` (which owns the `useInput` handler,
 * the mode badge and the `ink-text-input` field) and drives real terminal byte
 * sequences through Ink's stdin, then asserts on captured frames and on the
 * value `onSubmit` receives.
 *
 * Covered: `i` enters INSERT, typed text appears, Esc returns to NORMAL, `h`
 * moves the cursor (proved by what a following `x` deletes), `dd` clears the
 * line, `u` restores it, and the submitted value is exactly the text on screen.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { describe, expect, it } from "vitest";
import * as React from "react";
import { render } from "ink";
import { InputBox } from "../InputBox.js";
import { CaptureStream, FakeStdin, settle, stripAnsi } from "./fake-terminal.js";

const ESC = "\x1b";
const ENTER = "\r";

interface Mounted {
  stdin: FakeStdin;
  stdout: CaptureStream;
  submitted: string[];
  buffer: () => string;
  /** Text on the composer line, i.e. what the user actually sees. */
  composerLine: () => string;
  /** Tear down Ink so the next test starts from a clean renderer. */
  cleanup: () => Promise<void>;
}

function mountVimComposer(): Mounted {
  const stdout = new CaptureStream();
  const stderr = new CaptureStream();
  const stdin = new FakeStdin();
  const submitted: string[] = [];
  let latestValue = "";

  function Harness(): React.JSX.Element {
    const [value, setValue] = React.useState("");
    latestValue = value;
    return React.createElement(InputBox, {
      value,
      onChange: (next: string): void => setValue(next),
      onSubmit: (final: string): void => {
        submitted.push(final);
      },
      vimMode: true,
      placeholder: "vim placeholder",
    });
  }

  const ink = render(React.createElement(Harness), {
    stdout: stdout as unknown as NodeJS.WriteStream,
    stderr: stderr as unknown as NodeJS.WriteStream,
    stdin: stdin as unknown as NodeJS.ReadStream,
    exitOnCtrlC: false,
    patchConsole: false,
    debug: true,
  });

  const composerLine = (): string => {
    const frame = stripAnsi(stdout.frames.at(-1) ?? "");
    for (const line of frame.split("\n")) {
      const marker = line.indexOf("❯");
      if (marker >= 0) {
        // Trim layout padding and the fake cursor's trailing space so the
        // value compares equal to what submit receives.
        return line.slice(marker + 1).trim();
      }
    }
    return "";
  };

  return {
    stdin,
    stdout,
    submitted,
    buffer: () => latestValue,
    composerLine,
    cleanup: async () => {
      ink.unmount();
      await settle(10);
    },
  };
}

/** Type a run of printable keys one at a time, as a terminal would. */
async function type(m: Mounted, text: string): Promise<void> {
  for (const ch of text) {
    m.stdin.write(ch);
    await settle(15);
  }
}

async function press(m: Mounted, sequence: string, ms = 40): Promise<void> {
  m.stdin.write(sequence);
  // Esc alone is held by Ink's parser (20 ms flush) before `escape` fires.
  await settle(ms);
}

describe("InputBox vim mode (rendered composer)", () => {
  it("drives INSERT/NORMAL editing end to end and submits what is on screen", async () => {
    const m = mountVimComposer();
    try {
      // Starts in INSERT and accepts ordinary typing.
      await type(m, "abc");
      expect(m.buffer()).toBe("abc");
      expect(m.composerLine()).toContain("abc");

      // Esc drops to NORMAL; the badge is the visible proof.
      await press(m, ESC);
      expect(stripAnsi(m.stdout.frames.at(-1) ?? "")).toContain("[NORMAL]");

      // Cursor: from 0, `l l` lands on 2, then `h` steps back to 1. Deleting
      // there must remove "b". If `h` were inert, `x` would remove "c".
      await press(m, "l", 15);
      await press(m, "l", 15);
      await press(m, "h", 15);
      await press(m, "x");
      expect(m.buffer()).toBe("ac");
      expect(m.composerLine()).toBe("ac");

      // `dd` is a two-key operator: first `d` arms, second deletes the line.
      await press(m, "d", 15);
      await press(m, "d");
      expect(m.buffer()).toBe("");

      // `u` restores the deleted line from the bounded undo stack.
      await press(m, "u");
      expect(m.buffer()).toBe("ac");
      expect(m.composerLine()).toBe("ac");

      // Enter in NORMAL submits the live buffer.
      await press(m, ENTER);
      expect(m.submitted).toEqual(["ac"]);
      expect(m.submitted.at(-1)).toBe(m.composerLine());
    } finally {
      await m.cleanup();
    }
  });

  it("re-enters INSERT with i and appends at the end", async () => {
    const m = mountVimComposer();
    try {
      await type(m, "hi");
      await press(m, ESC);
      expect(stripAnsi(m.stdout.frames.at(-1) ?? "")).toContain("[NORMAL]");

      await press(m, "i");
      expect(stripAnsi(m.stdout.frames.at(-1) ?? "")).toContain("[INSERT]");
      await type(m, " there");

      expect(m.buffer()).toBe("hi there");
      expect(m.composerLine()).toBe("hi there");
    } finally {
      await m.cleanup();
    }
  });
});
