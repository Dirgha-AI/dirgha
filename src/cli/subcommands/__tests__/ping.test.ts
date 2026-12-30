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

import { pingSubcommand } from "../ping.js";
import { capture } from "./capture-stdio.js";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("dirgha ping", () => {
  it("prints usage for --help without calling a provider", async () => {
    const stream = vi.fn();
    streamImpl = stream;
    const { code, out } = await capture(() => pingSubcommand.run(["--help"], { cwd: process.cwd() }));
    expect(code).toBe(0);
    expect(out).toContain("usage: dirgha ping");
    expect(stream).not.toHaveBeenCalled();
  });

  it("measures the first token and total latency from a streamed reply", async () => {
    streamImpl = () =>
      streamOf([
        { type: "text_delta", delta: "o" },
        { type: "text_delta", delta: "k" },
        { type: "turn_end" },
      ]);
    const { code, out } = await capture(() => pingSubcommand.run([], { cwd: process.cwd() }));
    expect(code).toBe(0);
    expect(out).toContain("dirgha ping");
    expect(out).toContain("test-model");
    expect(out).toContain("first token");
    expect(out).toContain("total");
    expect(out).toContain("2 chars");
  });

  it("reports a failed ping and returns 1 when the provider throws", async () => {
    streamImpl = () => {
      throw new Error("provider offline");
    };
    const { code, out } = await capture(() => pingSubcommand.run([], { cwd: process.cwd() }));
    expect(code).toBe(1);
    expect(out).toContain("Ping failed");
    expect(out).toContain("provider offline");
  });
});
