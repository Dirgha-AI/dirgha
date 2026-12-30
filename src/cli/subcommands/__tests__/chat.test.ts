import { afterEach, describe, expect, it, vi } from "vitest";

const streamOf = (events: unknown[]) =>
  (async function* () {
    for (const event of events) yield event;
  })();

let streamImpl: () => Promise<unknown> | unknown;

vi.mock("../../config.js", () => ({
  loadConfig: vi.fn(async () => ({ model: "test-model" })),
}));

vi.mock("../../../providers/index.js", () => ({
  ProviderRegistry: class {
    forModel() {
      return {
        stream: () => streamImpl(),
      };
    }
  },
}));

import { chatSubcommand } from "../chat.js";
import { capture } from "./capture-stdio.js";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("dirgha chat", () => {
  it("prints usage for --help and errors without a prompt", async () => {
    const help = await capture(() => chatSubcommand.run(["--help"], { cwd: process.cwd() }));
    expect(help.code).toBe(0);
    expect(help.out).toContain('usage: dirgha chat "your prompt"');

    const empty = await capture(() => chatSubcommand.run([], { cwd: process.cwd() }));
    expect(empty.code).toBe(1);
    expect(empty.err).toContain('usage: dirgha chat "your prompt"');
  });

  it("streams text deltas to stdout", async () => {
    streamImpl = () =>
      streamOf([
        { type: "text_delta", delta: "Hello" },
        { type: "text_delta", delta: " world" },
        { type: "text_end" },
        { type: "turn_end" },
      ]);
    const { code, out } = await capture(() =>
      chatSubcommand.run(["say hello"], { cwd: process.cwd() }),
    );
    expect(code).toBe(0);
    expect(out).toContain("Hello world");
  });

  it("emits one JSON event per line with --json", async () => {
    streamImpl = () =>
      streamOf([
        { type: "text_delta", delta: "Hi" },
        { type: "turn_end" },
      ]);
    const { code, out } = await capture(() =>
      chatSubcommand.run(["hi", "--json"], { cwd: process.cwd() }),
    );
    expect(code).toBe(0);
    const events = out
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { type: string });
    expect(events.map((event) => event.type)).toEqual(["text_delta", "turn_end"]);
  });

  it("returns 2 and reports the error when the provider fails", async () => {
    streamImpl = () => {
      throw new Error("model unavailable");
    };
    const { code, err } = await capture(() =>
      chatSubcommand.run(["hello"], { cwd: process.cwd() }),
    );
    expect(code).toBe(2);
    expect(err).toContain("model unavailable");
  });
});
