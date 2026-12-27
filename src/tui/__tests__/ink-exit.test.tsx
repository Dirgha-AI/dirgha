/*
 * Ink REPL exit contract: `/exit` and `/quit` must terminate the process
 * (process.exit(0)), not just unmount the Ink tree and leave the event loop
 * alive until Ctrl+C.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import React from "react";
import { PassThrough, Writable } from "node:stream";

vi.mock("../../intelligence/remote-config.js", () => ({
  getRemoteConfig: async () => null,
  isVersionBelowMin: () => false,
}));
vi.mock("../../cli/update-check.js", () => ({
  getUpdateBannerVersion: async () => null,
}));
vi.mock("../ink/use-startup-health.js", () => ({
  useStartupHealth: () => null,
}));
vi.mock("../ink/use-declined-versions.js", () => ({
  useDeclinedVersions: () => ({
    isDeclined: () => true,
    decline: () => {},
    loadDeclined: async () => new Set(),
  }),
}));

const { App } = await import("../ink/App.js");
const { createEventStream } = await import("../../kernel/event-stream.js");
const { render } = await import("ink");

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

class Capture extends Writable {
  frames: string[] = [];
  columns = 100;
  rows = 60;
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

class FakeTtyInput extends PassThrough {
  isTTY = true;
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

function testTree(): React.JSX.Element {
  return React.createElement(
    App,
    {
      events: createEventStream(),
      registry: {},
      providers: { forModel: () => ({}) },
      sessions: { create: () => new Promise(() => {}) },
      config: { model: "mock/current", mode: "act", theme: "readable" },
      cwd: process.cwd(),
      models: [{ id: "mock/current", provider: "mock", label: "Current" }],
      slashCommands: [{ name: "help", description: "Show help", group: "navigation" }],
      slashRegistry: { dispatch: async () => ({ handled: false }) },
    } as never,
  );
}

async function mountApp() {
  const stdin = new FakeTtyInput();
  const stdout = new Capture();
  const stderr = new Capture();
  const ink = render(testTree(), {
    stdout: stdout as unknown as NodeJS.WriteStream,
    stderr: stderr as unknown as NodeJS.WriteStream,
    stdin: stdin as unknown as NodeJS.ReadStream,
    exitOnCtrlC: false,
    patchConsole: false,
    debug: true,
  });
  await sleep(180);
  return {
    stdin,
    stdout,
    stderr,
    async type(text: string): Promise<void> {
      for (const ch of text) {
        stdin.write(ch);
        await sleep(35);
      }
    },
    async close(): Promise<void> {
      try {
        ink.unmount();
      } catch {
        /* already unmounted by exit() */
      }
      await sleep(60);
    },
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("Ink REPL exit commands", () => {
  it.each(["/exit", "/quit"])("%s terminates the process with exit code 0", async (command) => {
    const exitSpy = vi
      .spyOn(process, "exit")
      .mockImplementation((() => undefined) as never);
    const app = await mountApp();
    try {
      await app.type(command);
      app.stdin.write("\r");
      await sleep(250);
      expect(exitSpy).toHaveBeenCalledWith(0);
    } finally {
      await app.close();
    }
  });
});
