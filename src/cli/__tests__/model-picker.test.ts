import { describe, expect, it } from "vitest";
import { PassThrough, Writable } from "node:stream";
import {
  buildPickerLines,
  runModelPicker,
  runModelPickerDetached,
  stripPickerAnsi,
} from "../model-picker.js";
import { ModelPickerController } from "../model-picker-state.js";
import type { ModelChoice } from "../../intelligence/model-search.js";

function model(id: string, overrides: Partial<ModelChoice> = {}): ModelChoice {
  return {
    id,
    provider: "test",
    inputPerM: 1,
    outputPerM: 2,
    free: false,
    ...overrides,
  };
}

const MODELS: ModelChoice[] = [
  model("claude-opus-4-7", { provider: "anthropic", label: "Claude Opus 4.7", inputPerM: 15, outputPerM: 75 }),
  model("claude-sonnet-4-6", { provider: "anthropic", label: "Claude Sonnet 4.6", inputPerM: 3, outputPerM: 15 }),
  model("moonshotai/kimi-k2.6", { provider: "nvidia", label: "Kimi K2.6", inputPerM: 0.6, outputPerM: 2.5 }),
  model("moonshotai/kimi-k2-thinking", { provider: "nvidia", label: "Kimi K2 Thinking", inputPerM: 0.6, outputPerM: 2.5 }),
  model("deepseek-ai/deepseek-v4-pro", { provider: "nvidia", label: "DeepSeek V4 Pro", inputPerM: 0.5, outputPerM: 2 }),
  model("deepseek-ai/deepseek-v4-flash", { provider: "nvidia", label: "DeepSeek V4 Flash", inputPerM: 0.15, outputPerM: 0.6 }),
  model("inclusionai/ring-2.6-1t:free", { provider: "openrouter", label: "Ring 2.6 1T", inputPerM: 0, outputPerM: 0, free: true }),
];

class FakeInput extends PassThrough {
  isTTY = true;
  isRaw = false;
  setRawMode(mode: boolean): this {
    this.isRaw = mode;
    return this;
  }
  ref(): this {
    return this;
  }
  unref(): this {
    return this;
  }
}

class FakeOutput extends Writable {
  columns = 100;
  rows = 30;
  isTTY = true;
  frames: string[] = [];
  _write(chunk: Buffer, _enc: string, cb: () => void): void {
    this.frames.push(chunk.toString("utf8"));
    cb();
  }
  getWindowSize(): [number, number] {
    return [this.columns, this.rows];
  }
  text(): string {
    return stripPickerAnsi(this.frames.join(""));
  }
  lastText(): string {
    return stripPickerAnsi(this.frames.at(-1) ?? "");
  }
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function press(input: FakeInput, sequence: string, ms = 25): Promise<void> {
  input.write(sequence);
  await sleep(ms);
}

describe("readline model picker", () => {
  it("renders provider, price, free tag, default and recent markers", async () => {
    const input = new FakeInput();
    const output = new FakeOutput();
    const promise = runModelPicker({
      models: MODELS,
      input: input as unknown as NodeJS.ReadStream,
      output: output as unknown as NodeJS.WriteStream,
      defaultModel: "claude-sonnet-4-6",
      recentModels: ["moonshotai/kimi-k2.6"],
      currentModel: "claude-sonnet-4-6",
      escapeCodeTimeout: 20,
    });
    await sleep(20);
    const text = output.text();
    expect(text).toContain("Select model");
    expect(text).toContain("★ default");
    expect(text).toContain("↺ recent");
    expect(text).toContain("claude-sonnet-4-6");
    expect(text).toContain("anthropic");
    expect(text).toContain("$3.00/$15.00");
    expect(text).toContain("moonshotai/kimi-k2.6");
    expect(text).toContain("nvidia");
    expect(text).toContain("$0.60/$2.50");
    expect(text).toContain("inclusionai/ring-2.6-1t:free");
    expect(text).toContain("$0/$0");
    expect(text).toContain("free");
    // Default first, recent second.
    const lines = text.split(/\r?\n/);
    const defaultLine = lines.findIndex((l) => l.includes("claude-sonnet-4-6"));
    const recentLine = lines.findIndex((l) => l.includes("moonshotai/kimi-k2.6"));
    expect(defaultLine).toBeGreaterThanOrEqual(0);
    expect(recentLine).toBeGreaterThan(defaultLine);
    await press(input, "\x1b");
    await expect(promise).resolves.toEqual({ id: null, cancelled: true });
  });

  it("filters live, moves with arrows and j/k, and picks with Enter", async () => {
    const input = new FakeInput();
    const output = new FakeOutput();
    const promise = runModelPicker({
      models: MODELS,
      input: input as unknown as NodeJS.ReadStream,
      output: output as unknown as NodeJS.WriteStream,
      escapeCodeTimeout: 20,
    });
    await sleep(20);
    for (const ch of "kimi") await press(input, ch, 10);
    let text = output.lastText();
    expect(text).toContain("❯ kimi");
    expect(text).toContain("2 matches");
    expect(text).toContain("moonshotai/kimi-k2.6");
    expect(text).toContain("moonshotai/kimi-k2-thinking");
    expect(text).not.toContain("claude-opus-4-7");

    await press(input, "\x1b[B"); // down arrow
    await press(input, "\r");
    await expect(promise).resolves.toEqual({
      id: "moonshotai/kimi-k2-thinking",
      cancelled: false,
    });
    expect(output.frames.join("")).toContain("\x1b[?25h");
  });

  it("moves with j/k while the query is empty", async () => {
    const input = new FakeInput();
    const output = new FakeOutput();
    const promise = runModelPicker({
      models: MODELS,
      input: input as unknown as NodeJS.ReadStream,
      output: output as unknown as NodeJS.WriteStream,
      escapeCodeTimeout: 20,
    });
    await sleep(20);
    await press(input, "j");
    await press(input, "j");
    await press(input, "k");
    await press(input, "\r");
    await expect(promise).resolves.toEqual({
      id: "claude-sonnet-4-6",
      cancelled: false,
    });
  });

  it("shows no matches with the query and lets Backspace recover", async () => {
    const input = new FakeInput();
    const output = new FakeOutput();
    const promise = runModelPicker({
      models: MODELS,
      input: input as unknown as NodeJS.ReadStream,
      output: output as unknown as NodeJS.WriteStream,
      escapeCodeTimeout: 20,
    });
    await sleep(20);
    for (const ch of "zzz") await press(input, ch, 10);
    let text = output.lastText();
    expect(text).toContain('No models match "zzz".');
    expect(text).toContain("no matches");
    await press(input, "\x7f"); // backspace
    await press(input, "\x7f");
    await press(input, "\x7f");
    text = output.lastText();
    expect(text).toContain("7 models");
    await press(input, "\r");
    await expect(promise).resolves.toEqual({
      id: "claude-opus-4-7",
      cancelled: false,
    });
  });

  it("supports Ctrl-U to clear and Tab to complete", async () => {
    const input = new FakeInput();
    const output = new FakeOutput();
    const promise = runModelPicker({
      models: MODELS,
      input: input as unknown as NodeJS.ReadStream,
      output: output as unknown as NodeJS.WriteStream,
      escapeCodeTimeout: 20,
    });
    await sleep(20);
    for (const ch of "kimi") await press(input, ch, 10);
    await press(input, "\t");
    expect(output.lastText()).toContain("❯ moonshotai/kimi-k2.6");
    await press(input, "\x15"); // Ctrl-U
    expect(output.lastText()).toContain("7 models");
    for (const ch of "deepseek-v4-flash") await press(input, ch, 5);
    await press(input, "\r");
    await expect(promise).resolves.toEqual({
      id: "deepseek-ai/deepseek-v4-flash",
      cancelled: false,
    });
  });

  it("clears a non-empty query on Esc before cancelling", async () => {
    const input = new FakeInput();
    const output = new FakeOutput();
    const promise = runModelPicker({
      models: MODELS,
      input: input as unknown as NodeJS.ReadStream,
      output: output as unknown as NodeJS.WriteStream,
      escapeCodeTimeout: 20,
    });
    await sleep(20);
    for (const ch of "kimi") await press(input, ch, 10);
    await press(input, "\x1b", 60);
    expect(output.lastText()).toContain("7 models");
    await press(input, "\x1b", 60);
    await expect(promise).resolves.toEqual({ id: null, cancelled: true });
  });

  it("scrolls when the list is longer than the terminal", async () => {
    const input = new FakeInput();
    const output = new FakeOutput();
    output.rows = 10; // pageSize = 4
    const promise = runModelPicker({
      models: MODELS,
      input: input as unknown as NodeJS.ReadStream,
      output: output as unknown as NodeJS.WriteStream,
      escapeCodeTimeout: 20,
    });
    await sleep(20);
    expect(output.lastText()).toContain("1-4 of 7");
    for (let i = 0; i < 4; i++) await press(input, "\x1b[B", 10);
    expect(output.lastText()).toContain("2-5 of 7");
    expect(output.lastText()).toContain("deepseek-ai/deepseek-v4-pro");
    await press(input, "\r");
    await expect(promise).resolves.toEqual({
      id: "deepseek-ai/deepseek-v4-pro",
      cancelled: false,
    });
  });

  it("restores raw mode and cursor visibility on exit", async () => {
    const input = new FakeInput();
    const output = new FakeOutput();
    const promise = runModelPicker({
      models: MODELS,
      input: input as unknown as NodeJS.ReadStream,
      output: output as unknown as NodeJS.WriteStream,
      escapeCodeTimeout: 20,
    });
    await sleep(20);
    expect(input.isRaw).toBe(true);
    await press(input, "\r");
    await promise;
    expect(input.isRaw).toBe(false);
    expect(output.frames.join("")).toContain("\x1b[?25h");
  });

  it("detaches and restores the caller's keypress listeners", async () => {
    const input = new FakeInput();
    const output = new FakeOutput();
    const seen: string[] = [];
    const callerListener = (str: string | undefined): void => {
      seen.push(String(str));
    };
    input.on("keypress", callerListener);
    const promise = runModelPickerDetached({
      models: MODELS,
      input: input as unknown as NodeJS.ReadStream,
      output: output as unknown as NodeJS.WriteStream,
      escapeCodeTimeout: 20,
    });
    await sleep(20);
    await press(input, "j");
    await press(input, "\r");
    await expect(promise).resolves.toEqual({
      id: "claude-sonnet-4-6",
      cancelled: false,
    });
    expect(seen).toEqual([]);
    expect(input.listeners("keypress")).toContain(callerListener);
  });
});

describe("buildPickerLines", () => {
  it("renders a fixed-height frame with a scroll indicator", () => {
    const controller = new ModelPickerController(MODELS, { pageSize: 3 });
    const lines = buildPickerLines(controller, { width: 80, color: false, currentModel: "claude-opus-4-7" });
    expect(lines).toHaveLength(3 + 3 + 2);
    expect(lines[0]).toContain("Select model");
    expect(lines[0]).toContain("1-3 of 7");
    expect(lines[1]).toContain("❯");
    expect(lines[2]).toContain("─");
    expect(lines[3]).toContain("▸");
    expect(lines[3]).toContain("claude-opus-4-7");
    expect(lines[3]).toContain("$15.00/$75.00");
    expect(lines.at(-1)).toContain("tab complete");
  });

  it("shows the query in the no-matches message", () => {
    const controller = new ModelPickerController(MODELS, { pageSize: 4 });
    for (const ch of "zzz") controller.handle({ ch, key: {} });
    const lines = buildPickerLines(controller, { width: 80, color: false });
    expect(lines.join("\n")).toContain('No models match "zzz".');
    expect(lines[0]).toContain("no matches");
  });

  it("truncates long ids to the terminal width", () => {
    const long = [model("a".repeat(120), { provider: "p" })];
    const controller = new ModelPickerController(long, { pageSize: 2 });
    const lines = buildPickerLines(controller, { width: 60, color: false });
    const row = lines.find((l) => l.includes("▸"))!;
    expect(row.length).toBeLessThanOrEqual(60);
    expect(row).toContain("…");
  });

  it("cycles reasoning variants with Ctrl+T and returns the chosen variant", async () => {
    const withVariants = [
      { ...model("claude-sonnet-4-6", { provider: "anthropic", label: "Claude Sonnet 4.6" }), variants: ["low", "medium", "high"] },
      model("gpt-5", { provider: "openai" }),
    ];
    const input = new FakeInput();
    const output = new FakeOutput();
    const promise = runModelPicker({
      models: withVariants as unknown as ModelChoice[],
      input: input as unknown as NodeJS.ReadStream,
      output: output as unknown as NodeJS.WriteStream,
      escapeCodeTimeout: 20,
    });
    await sleep(20);
    // Cursor starts on the default (first) row; Ctrl+T cycles low → medium → high.
    await press(input, "\x14");
    expect(output.lastText()).toContain("claude-sonnet-4-6#low");
    await press(input, "\x14");
    expect(output.lastText()).toContain("claude-sonnet-4-6#medium");
    // Move to a model with no variants: Ctrl+T is a no-op there.
    await press(input, "\x1b[B");
    await press(input, "\x14");
    expect(output.lastText()).not.toContain("gpt-5#");
    // Back up and pick: the medium variant comes back with the selection.
    await press(input, "\x1b[A");
    await press(input, "\r");
    await expect(promise).resolves.toEqual({
      id: "claude-sonnet-4-6",
      cancelled: false,
      variant: "medium",
    });
  });

  it("cycles user-defined variant names from the model metadata", async () => {
    const withVariants = [
      { ...model("claude-sonnet-4-6", { provider: "anthropic" }), variants: ["fast", "deep"] },
    ];
    const input = new FakeInput();
    const output = new FakeOutput();
    const promise = runModelPicker({
      models: withVariants as unknown as ModelChoice[],
      input: input as unknown as NodeJS.ReadStream,
      output: output as unknown as NodeJS.WriteStream,
      escapeCodeTimeout: 20,
    });
    await sleep(20);
    await press(input, "\x14");
    expect(output.lastText()).toContain("claude-sonnet-4-6#fast");
    await press(input, "\x14");
    expect(output.lastText()).toContain("claude-sonnet-4-6#deep");
    await press(input, "\r");
    await expect(promise).resolves.toEqual({
      id: "claude-sonnet-4-6",
      cancelled: false,
      variant: "deep",
    });
  });

  it("clears the variant after the last one on another Ctrl+T", async () => {
    const withVariants = [
      { ...model("claude-sonnet-4-6", { provider: "anthropic" }), variants: ["low", "high"] },
    ];
    const input = new FakeInput();
    const output = new FakeOutput();
    const promise = runModelPicker({
      models: withVariants as unknown as ModelChoice[],
      input: input as unknown as NodeJS.ReadStream,
      output: output as unknown as NodeJS.WriteStream,
      escapeCodeTimeout: 20,
    });
    await sleep(20);
    await press(input, "\x14"); // low
    await press(input, "\x14"); // high
    await press(input, "\x14"); // back to default (no suffix)
    expect(output.lastText()).not.toContain("#high");
    await press(input, "\r");
    await expect(promise).resolves.toEqual({ id: "claude-sonnet-4-6", cancelled: false });
  });
});
