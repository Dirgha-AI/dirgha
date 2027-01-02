/**
 * Interaction parity for the rendered composer (rows T-06, T-10).
 *
 * T-06 — a `!command` line is shell mode: the composer shows `[shell]` and
 * Enter hands the command to the parent's permission-gated shell callback
 * instead of the normal prompt submit. InputBox never spawns a shell itself.
 *
 * T-10 — Ctrl+X then E asks the parent to open the draft in the external
 * editor.
 */

import { describe, expect, it } from "vitest";
import * as React from "react";
import { render } from "ink";
import { InputBox } from "../InputBox.js";
import { CaptureStream, FakeStdin, settle, stripAnsi } from "./fake-terminal.js";

const ENTER = "\r";
const CTRL_X = "\x18";

interface Mounted {
  stdin: FakeStdin;
  stdout: CaptureStream;
  submitted: string[];
  shell: string[];
  editors: string[];
  overlays: string[];
  buffer: () => string;
  frame: () => string;
  cleanup: () => Promise<void>;
}

function mountComposer(opts: { withShellCallback?: boolean } = {}): Mounted {
  const stdout = new CaptureStream();
  const stderr = new CaptureStream();
  const stdin = new FakeStdin();
  const submitted: string[] = [];
  const shell: string[] = [];
  const editors: string[] = [];
  const overlays: string[] = [];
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
      ...(opts.withShellCallback === false ? {} : { onShellCommand: (command: string): void => { shell.push(command); setValue(""); } }),
      onRequestEditor: (draft: string): void => {
        editors.push(draft);
      },
      onRequestOverlay: (kind): void => {
        overlays.push(kind);
      },
      placeholder: "interaction placeholder",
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

  return {
    stdin,
    stdout,
    submitted,
    shell,
    editors,
    overlays,
    buffer: () => latestValue,
    frame: () => stripAnsi(stdout.frames.at(-1) ?? ""),
    cleanup: async () => {
      ink.unmount();
      await settle(10);
    },
  };
}

async function type(m: Mounted, text: string): Promise<void> {
  for (const ch of text) {
    m.stdin.write(ch);
    await settle(15);
  }
}

async function press(m: Mounted, sequence: string, ms = 40): Promise<void> {
  m.stdin.write(sequence);
  await settle(ms);
}

describe("InputBox interaction parity", () => {
  it("T-06: `!command` shows shell mode and routes to the permission-gated callback", async () => {
    const m = mountComposer();
    try {
      await type(m, "!git status");
      expect(m.frame()).toContain("[shell]");
      await press(m, ENTER);
      expect(m.shell).toEqual(["git status"]);
      expect(m.submitted).toEqual([]);
      expect(m.buffer()).toBe("");
    } finally {
      await m.cleanup();
    }
  });

  it("T-06: without a shell callback the line is an ordinary prompt", async () => {
    const m = mountComposer({ withShellCallback: false });
    try {
      await type(m, "!echo hi");
      expect(m.frame()).toContain("[shell]");
      await press(m, ENTER);
      expect(m.submitted).toEqual(["!echo hi"]);
      expect(m.shell).toEqual([]);
    } finally {
      await m.cleanup();
    }
  });

  it("T-10: Ctrl+X then E asks the parent to open the draft in the external editor", async () => {
    const m = mountComposer();
    try {
      await type(m, "long draft");
      await press(m, CTRL_X);
      await press(m, "e");
      expect(m.editors).toEqual(["long draft"]);
      expect(m.submitted).toEqual([]);
      expect(m.buffer()).toBe("long draft");
    } finally {
      await m.cleanup();
    }
  });

  it("Ctrl+B and Ctrl+X A do not leak letters into the draft", async () => {
    const m = mountComposer();
    try {
      await type(m, "hi");
      await press(m, "\x02");
      expect(m.buffer()).toBe("hi");
      await press(m, CTRL_X);
      await press(m, "a");
      expect(m.overlays).toEqual(["agents"]);
      expect(m.buffer()).toBe("hi");
      await type(m, "z");
      expect(m.buffer()).toBe("hiz");
    } finally {
      await m.cleanup();
    }
  });
});
