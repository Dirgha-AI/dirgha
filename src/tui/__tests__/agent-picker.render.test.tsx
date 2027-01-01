import { describe, expect, it } from "vitest";
import { Writable } from "node:stream";
import { EventEmitter } from "node:events";
import * as React from "react";
import { render } from "ink";
import { AgentPicker, agentPickerRow } from "../ink/components/AgentPicker.js";
import { ThemeProvider } from "../ink/theme-context.js";
import type { AgentChoice } from "../agent-picker.js";

const ANSI = /\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07]*(?:\x07|\x1b\\)|\x1b[=>]/g;
const strip = (s: string): string => s.replace(ANSI, "").replace(/\r/g, "");

class CaptureStream extends Writable {
  frames: string[] = [];
  columns = 80;
  rows = 40;
  isTTY = true;
  _write(chunk: Buffer, _enc: string, cb: () => void): void {
    this.frames.push(chunk.toString("utf8"));
    cb();
  }
  cursorTo() {}
  clearLine() {}
  moveCursor() {}
  getWindowSize() {
    return [this.columns, this.rows];
  }
}

class FakeStdin extends EventEmitter {
  isTTY = true;
  setEncoding() {}
  read(): Buffer | null {
    return null;
  }
  resume() {}
  pause() {}
  setRawMode() {
    return this;
  }
  ref() {}
  unref() {}
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

const choices: AgentChoice[] = [
  { name: "build", description: "Default agent", prompt: "build prompt", source: "builtin" },
  { name: "plan", description: "Read-only planner", prompt: "plan prompt", source: "builtin" },
  { name: "reviewer", description: "Review agent", prompt: "review prompt", source: "custom" },
];

async function mount(props: React.ComponentProps<typeof AgentPicker>) {
  const stdout = new CaptureStream();
  const stderr = new CaptureStream();
  const stdin = new FakeStdin();
  const ink = render(
    React.createElement(ThemeProvider, { activeTheme: "readable" }, React.createElement(AgentPicker, props)),
    {
      stdout: stdout as unknown as NodeJS.WriteStream,
      stderr: stderr as unknown as NodeJS.WriteStream,
      stdin: stdin as unknown as NodeJS.ReadStream,
      exitOnCtrlC: false,
      patchConsole: false,
      debug: true,
    },
  );
  await sleep(200);
  const frame =
    stdout.frames.map(strip).map((f) => f.replace(/\n+$/, "")).filter((f) => f.trim().length > 0).at(-1) ?? "";
  return {
    frame,
    cleanup: async () => {
      ink.unmount();
      await sleep(80);
    },
  };
}

describe("AgentPicker", () => {
  it("formats a row with the custom tag", () => {
    expect(agentPickerRow(choices[2])).toBe("reviewer (custom) — Review agent");
  });

  it("renders every choice and marks the active agent", async () => {
    const m = await mount({ choices, activeAgent: "plan", onPick: () => {}, onCancel: () => {} });
    expect(m.frame).toContain("Agents");
    expect(m.frame).toContain("build");
    expect(m.frame).toContain("reviewer (custom)");
    expect(m.frame).toContain("* plan");
    await m.cleanup();
  });

  it("shows an empty state when no agent is available", async () => {
    const m = await mount({ choices: [], activeAgent: null, onPick: () => {}, onCancel: () => {} });
    expect(m.frame).toContain("(no agents available)");
    await m.cleanup();
  });
});
