/**
 * Rendered ModelPicker integration test: mounts the real Ink component and
 * drives terminal byte sequences through Ink's stdin, asserting on captured
 * frames and on the ids passed to onPick/onCancel.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { describe, expect, it } from "vitest";
import * as React from "react";
import { render } from "ink";
import { ModelPicker, type ModelEntry } from "../ModelPicker.js";
import { CaptureStream, FakeStdin, settle, stripAnsi } from "./fake-terminal.js";

const ESC = "\x1b";
const ENTER = "\r";
const DOWN = "\x1b[B";
const UP = "\x1b[A";

const MODELS: ModelEntry[] = [
  { id: "claude-opus-4-7", provider: "anthropic", label: "Claude Opus 4.7", inputPerM: 15, outputPerM: 75, free: false },
  { id: "claude-sonnet-4-6", provider: "anthropic", label: "Claude Sonnet 4.6", inputPerM: 3, outputPerM: 15, free: false },
  { id: "moonshotai/kimi-k2.6", provider: "nvidia", label: "Kimi K2.6", inputPerM: 0.6, outputPerM: 2.5, free: false },
  { id: "moonshotai/kimi-k2-thinking", provider: "nvidia", label: "Kimi K2 Thinking", inputPerM: 0.6, outputPerM: 2.5, free: false },
  { id: "deepseek-ai/deepseek-v4-pro", provider: "nvidia", label: "DeepSeek V4 Pro", inputPerM: 0.5, outputPerM: 2, free: false },
  { id: "deepseek-ai/deepseek-v4-flash", provider: "nvidia", label: "DeepSeek V4 Flash", inputPerM: 0.15, outputPerM: 0.6, free: false },
  { id: "inclusionai/ring-2.6-1t:free", provider: "openrouter", label: "Ring 2.6 1T", inputPerM: 0, outputPerM: 0, free: true },
];

interface Mounted {
  stdin: FakeStdin;
  stdout: CaptureStream;
  picked: string[];
  cancelled: number;
  frame: () => string;
  cleanup: () => Promise<void>;
}

function mountPicker(overrides: Partial<React.ComponentProps<typeof ModelPicker>> = {}): Mounted {
  const stdout = new CaptureStream();
  const stderr = new CaptureStream();
  const stdin = new FakeStdin();
  const picked: string[] = [];
  let cancelled = 0;
  const props: React.ComponentProps<typeof ModelPicker> = {
    models: MODELS,
    current: "claude-sonnet-4-6",
    defaultModel: "claude-sonnet-4-6",
    recentModels: ["moonshotai/kimi-k2.6"],
    onPick: (id: string): void => {
      picked.push(id);
    },
    onCancel: (): void => {
      cancelled += 1;
    },
    ...overrides,
  };
  const ink = render(React.createElement(ModelPicker, props), {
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
    picked,
    get cancelled(): number {
      return cancelled;
    },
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

describe("ModelPicker (rendered Ink component)", () => {
  it("shows provider, price, free tag, and default/recent markers with the default first", async () => {
    const m = mountPicker();
    try {
      const frame = m.frame();
      expect(frame).toContain("Select model");
      expect(frame).toContain("★ default");
      expect(frame).toContain("↺ recent");
      expect(frame).toContain("claude-sonnet-4-6");
      expect(frame).toContain("anthropic");
      expect(frame).toContain("$3.00/$15.00");
      expect(frame).toContain("moonshotai/kimi-k2.6");
      expect(frame).toContain("nvidia");
      expect(frame).toContain("$0.60/$2.50");
      expect(frame).toContain("inclusionai/ring-2.6-1t:free");
      expect(frame).toContain("free");
      const lines = frame.split("\n");
      const defaultLine = lines.findIndex((l) => l.includes("claude-sonnet-4-6"));
      const recentLine = lines.findIndex((l) => l.includes("moonshotai/kimi-k2.6"));
      expect(defaultLine).toBeGreaterThanOrEqual(0);
      expect(recentLine).toBeGreaterThan(defaultLine);
    } finally {
      await m.cleanup();
    }
  });

  it("filters live as the user types and picks the highlighted match with Enter", async () => {
    const m = mountPicker();
    try {
      await type(m, "kimi");
      let frame = m.frame();
      expect(frame).toContain("❯ kimi");
      expect(frame).toContain("2 matches");
      expect(frame).toContain("moonshotai/kimi-k2.6");
      expect(frame).toContain("moonshotai/kimi-k2-thinking");
      expect(frame).not.toContain("claude-opus-4-7");

      await press(m, DOWN);
      await press(m, ENTER);
      expect(m.picked).toEqual(["moonshotai/kimi-k2-thinking"]);
    } finally {
      await m.cleanup();
    }
  });

  it("moves with j/k and arrow keys while the filter is empty", async () => {
    const m = mountPicker();
    try {
      await press(m, "j");
      await press(m, "j");
      await press(m, "k");
      await press(m, UP);
      await press(m, DOWN);
      await press(m, ENTER);
      expect(m.picked).toEqual(["moonshotai/kimi-k2.6"]);
    } finally {
      await m.cleanup();
    }
  });

  it("shows no matches with the query and recovers on Backspace", async () => {
    const m = mountPicker();
    try {
      await type(m, "zzz");
      expect(m.frame()).toContain('No models match "zzz".');
      expect(m.frame()).toContain("no matches");
      await press(m, "\x7f");
      await press(m, "\x7f");
      await press(m, "\x7f");
      expect(m.frame()).toContain("7 models");
      await press(m, ENTER);
      expect(m.picked).toEqual(["claude-sonnet-4-6"]);
    } finally {
      await m.cleanup();
    }
  });

  it("completes with Tab and clears with Ctrl-U", async () => {
    const m = mountPicker();
    try {
      await type(m, "kimi");
      await press(m, "\t");
      expect(m.frame()).toContain("❯ moonshotai/kimi-k2.6");
      await press(m, "\x15");
      expect(m.frame()).toContain("7 models");
      await type(m, "deepseek-v4-flash");
      await press(m, ENTER);
      expect(m.picked).toEqual(["deepseek-ai/deepseek-v4-flash"]);
    } finally {
      await m.cleanup();
    }
  });

  it("clears a non-empty filter on Esc, then cancels on the second Esc", async () => {
    const m = mountPicker();
    try {
      await type(m, "kimi");
      await press(m, ESC, 60);
      expect(m.frame()).toContain("7 models");
      expect(m.frame()).not.toContain("❯ kimi");
      expect(m.cancelled).toBe(0);
      await press(m, ESC, 60);
      expect(m.cancelled).toBe(1);
    } finally {
      await m.cleanup();
    }
  });

  it("scrolls when the list is longer than the terminal window", async () => {
    const many: ModelEntry[] = Array.from({ length: 30 }, (_, i) => ({
      id: `model-${String(i).padStart(2, "0")}`,
      provider: "test",
      inputPerM: 1,
      outputPerM: 2,
      free: false,
    }));
    const m = mountPicker({ models: many, current: "model-00", defaultModel: "model-00", recentModels: [] });
    try {
      expect(m.frame()).toContain("1-12 of 30");
      expect(m.frame()).toContain("model-00");
      expect(m.frame()).not.toContain("model-29");
      await press(m, "\x1b[F"); // End
      expect(m.frame()).toContain("19-30 of 30");
      expect(m.frame()).toContain("model-29");
      await press(m, ENTER);
      expect(m.picked).toEqual(["model-29"]);
    } finally {
      await m.cleanup();
    }
  });

  it("shows the empty-catalogue message", async () => {
    const m = mountPicker({ models: [], current: "x", defaultModel: undefined, recentModels: [] });
    try {
      expect(m.frame()).toContain("0 models");
      expect(m.frame()).toContain("No models available.");
      await press(m, ESC, 60);
      expect(m.cancelled).toBe(1);
    } finally {
      await m.cleanup();
    }
  });
});
