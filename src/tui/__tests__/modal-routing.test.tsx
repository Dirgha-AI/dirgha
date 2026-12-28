/*
 * Copyright 2026 Dirgha Authors
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import { describe, expect, it, vi } from "vitest";
import React from "react";
import { PassThrough, Writable } from "node:stream";
import type { InkApprovalBus } from "../ink/ink-approval-bus.js";

let approvalBus: InkApprovalBus | undefined;
vi.mock("../ink/ink-approval-bus.js", async () => {
  const actual = await vi.importActual<typeof import("../ink/ink-approval-bus.js")>(
    "../ink/ink-approval-bus.js",
  );
  return {
    ...actual,
    createInkApprovalBus: (...args: Parameters<typeof actual.createInkApprovalBus>) => {
      approvalBus = actual.createInkApprovalBus(...args);
      return approvalBus;
    },
  };
});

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
const ANSI = /\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07]*(?:\x07|\x1b\\)|\x1b[=>]/g;
const strip = (s: string): string => s.replace(ANSI, "").replace(/\r/g, "");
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
      models: [
        { id: "mock/current", provider: "mock", label: "Current" },
        { id: "mock/alpha", provider: "mock", label: "Alpha" },
      ],
      slashCommands: [
        { name: "models", description: "Choose model", group: "config" },
        { name: "help", description: "Show help", group: "navigation" },
      ],
      slashRegistry: { dispatch: async () => ({ handled: false }) },
    } as never,
  );
}

function emptyCatalogTree(): React.JSX.Element {
  // The two-stage picker has nothing to choose when no providers exist.
  return React.cloneElement(testTree(), { models: [] });
}

async function mountApp(tree = testTree()) {
  const stdin = new FakeTtyInput();
  const stdout = new Capture();
  const stderr = new Capture();
  const ink = render(tree, {
    stdout: stdout as unknown as NodeJS.WriteStream,
    stderr: stderr as unknown as NodeJS.WriteStream,
    stdin: stdin as unknown as NodeJS.ReadStream,
    exitOnCtrlC: false,
    patchConsole: false,
    debug: true,
  });
  await sleep(180);

  const lastFrame = (): string =>
    stdout.frames
      .map(strip)
      .map((s) => s.replace(/\n+$/, ""))
      .filter((s) => s.trim())
      .at(-1) ?? "";

  async function waitFor(
    predicate: (frame: string) => boolean,
    label: string,
  ): Promise<string> {
    const started = Date.now();
    for (;;) {
      const frame = lastFrame();
      if (predicate(frame)) return frame;
      if (Date.now() - started > 2_500) {
        throw new Error(`timed out waiting for ${label}; last frame:\n${frame}`);
      }
      await sleep(25);
    }
  }

  async function key(ch: string): Promise<void> {
    stdin.write(ch);
    await sleep(45);
  }

  return {
    stdin,
    lastFrame,
    waitFor,
    key,
    bus: approvalBus,
    async close(): Promise<void> {
      ink.unmount();
      await sleep(100);
    },
  };
}

async function openProvider(app: Awaited<ReturnType<typeof mountApp>>): Promise<void> {
  for (const ch of "/models") await app.key(ch);
  await app.key("\r");
  await app.waitFor((f) => f.includes("Pick a provider"), "provider picker");
}

async function openModel(app: Awaited<ReturnType<typeof mountApp>>): Promise<void> {
  await openProvider(app);
  await app.key("\r");
  await app.waitFor((f) => f.includes("Select model"), "model picker");
}

describe("complete App modal keyboard routing", () => {
  it("blocks Ctrl-Y global YOLO behind the focused provider modal", async () => {
    const app = await mountApp();
    try {
      await openProvider(app);
      expect(app.bus).toBeDefined();
      expect(app.bus!.requiresApproval("fs_write")).toBe(true);

      await app.key("\u0019");

      expect(app.lastFrame()).toContain("Pick a provider");
      expect(app.lastFrame()).not.toContain("YOLO mode ON");
      expect(app.bus!.requiresApproval("fs_write")).toBe(true);
    } finally {
      await app.close();
    }
  });

  it("keeps an actual pending approval unchanged by Ctrl-Y", async () => {
    const app = await mountApp();
    let decision: string | undefined;
    try {
      expect(app.bus).toBeDefined();
      const pending = app.bus!.request({
        id: "round3-pending",
        tool: "fs_write",
        summary: "write pending.txt",
      });
      void pending.then((value) => {
        decision = value;
      });
      await app.waitFor((f) => f.includes("Approve fs_write?"), "approval prompt");

      await app.key("\u0019");

      expect(decision).toBeUndefined();
      expect(app.lastFrame()).toContain("Approve fs_write?");
      expect(app.lastFrame()).not.toContain("YOLO mode ON");
      expect(app.bus!.requiresApproval("fs_write")).toBe(true);

      // The original request, rather than a replacement, must remain actionable.
      await app.key("n");
      await expect(pending).resolves.toBe("deny_once");
      expect(decision).toBe("deny_once");
    } finally {
      app.bus?.resolve("round3-pending", "deny");
      await app.close();
    }
  });

  it("keeps Ctrl-U insert-only behind a provider modal", async () => {
    const app = await mountApp();
    try {
      await openProvider(app);
      await app.key("\u0015");
      expect(app.lastFrame()).toContain("Pick a provider");
      expect(app.lastFrame()).not.toContain("Upgrading");
    } finally {
      await app.close();
    }
  });

  it("uses first Esc to clear the model filter and second Esc to leave the picker", async () => {
    const app = await mountApp();
    try {
      await openModel(app);
      await app.key("a");
      await app.waitFor((f) => f.includes("❯ a") && f.includes("1 match"), "model filter");
      await app.key("\u001b");
      await app.waitFor((f) => f.includes("2 models"), "cleared model filter");
      expect(app.lastFrame()).toContain("Select model");
      expect(app.lastFrame()).not.toContain("❯ a");

      await app.key("\u001b");
      await app.waitFor((f) => f.includes("Pick a provider"), "provider picker after model cancel");
      expect(app.lastFrame()).not.toContain("Select model");
    } finally {
      await app.close();
    }
  });

  it("lets an empty model catalogue close its flat picker with Escape", async () => {
    const app = await mountApp(emptyCatalogTree());
    try {
      for (const ch of "/models") await app.key(ch);
      await app.key("\r");
      await app.waitFor((f) => f.includes("Select model") && f.includes("0 models"), "empty model picker");
      expect(app.lastFrame()).not.toContain("Pick a provider");

      await app.key("\u001b");
      await app.waitFor((f) => !f.includes("Select model"), "empty model picker closed");
    } finally {
      await app.close();
    }
  });

  it("preserves nonfiltered model navigation and help-overlay Esc", async () => {
    const app = await mountApp();
    try {
      await openModel(app);
      await app.key("\u001b");
      await app.waitFor((f) => f.includes("Pick a provider"), "unfiltered model cancel");

      await app.key("\u001b");
      await app.waitFor((f) => !f.includes("Pick a provider"), "model overlay closed");

      await app.key("?");
      await app.waitFor((f) => f.includes("Keyboard"), "help overlay");
      await app.key("\u001b");
      await app.waitFor((f) => !f.includes("Keyboard"), "help overlay closed");
    } finally {
      await app.close();
    }
  });
});
