import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import { rmSync, existsSync } from "node:fs";

const fake = vi.hoisted(() => {
  const fs = require("node:fs") as typeof import("node:fs");
  const os = require("node:os") as typeof import("node:os");
  const path = require("node:path") as typeof import("node:path");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dirgha-m1-"));
  const llama = path.join(dir, "llama-cli");
  const model = path.join(dir, "model.gguf");
  fs.writeFileSync(llama, "", { mode: 0o755 });
  fs.writeFileSync(model, "");
  process.env.LLAMA_CLI_PATH = llama;
  process.env.MACHINE1_MODEL_PATH = model;
  process.env.QDRANT_URL = "http://127.0.0.1:9";
  return { dir, llama, model };
});

vi.mock("child_process", () => ({ spawn: vi.fn() }));

import { spawn } from "child_process";
import { Machine1Provider } from "../machine1.js";
import type { AgentEvent } from "../../kernel/types.js";

const spawnMock = vi.mocked(spawn);

type FakeProc = EventEmitter & {
  stdout: Readable;
  stderr: EventEmitter;
  exitCode: number | null;
  kill: ReturnType<typeof vi.fn>;
};

function fakeProc(
  chunks: string[],
  opts: { exitCode?: number | null; error?: Error } = {}
): FakeProc {
  const proc = new EventEmitter() as FakeProc;
  proc.stdout = Readable.from(chunks.map((c) => Buffer.from(c)));
  proc.stderr = new EventEmitter();
  proc.exitCode = opts.exitCode === undefined ? 0 : opts.exitCode;
  proc.kill = vi.fn();
  if (opts.error) {
    setImmediate(() => {
      proc.emit("error", opts.error!);
      proc.exitCode = 1;
      proc.emit("close", 1);
    });
  } else if (proc.exitCode === null) {
    proc.stdout.on("end", () => setImmediate(() => proc.emit("close", 0)));
  }
  return proc;
}

async function collect(req: any, config: any = {}): Promise<AgentEvent[]> {
  const provider = new Machine1Provider({ timeoutMs: 5_000, ...config });
  const events: AgentEvent[] = [];
  for await (const event of provider.stream(req)) events.push(event);
  return events;
}

function textOf(events: AgentEvent[]): string {
  return events
    .filter((e: any) => e.type === "text_delta")
    .map((e: any) => e.delta)
    .join("");
}

function promptOf(): string {
  const args = spawnMock.mock.calls[0][1] as string[];
  return args[args.indexOf("-p") + 1];
}

const baseRequest = {
  model: "machine1",
  messages: [
    { role: "system", content: "Be terse." },
    { role: "user", content: "What is a CNC machine?" },
  ],
};

describe("Machine1Provider", () => {
  const savedFetch = globalThis.fetch;

  beforeEach(() => {
    spawnMock.mockReset();
    globalThis.fetch = vi.fn(async () => {
      throw new Error("qdrant offline");
    }) as any;
  });

  afterEach(() => {
    globalThis.fetch = savedFetch;
  });

  it("declares no tool or thinking support", () => {
    const provider = new Machine1Provider({});
    expect(provider.id).toBe("machine1");
    expect(provider.supportsTools("machine1")).toBe(false);
    expect(provider.supportsThinking("machine1")).toBe(false);
  });

  it("streams llama-cli output without duplicating chunk boundaries", async () => {
    spawnMock.mockReturnValue(
      fakeProc(["hello ", "world", "<|im_end|>ignored"]) as any
    );

    const events = await collect(baseRequest);
    expect(textOf(events)).toBe("[Machine 1] hello world");
    expect(events[0]).toEqual({ type: "text_start" });
    expect(events.at(-2)).toEqual({ type: "text_end" });

    const usage = events.at(-1) as any;
    expect(usage.type).toBe("usage");
    expect(usage.outputTokens).toBe(Math.ceil("hello world".length / 4));
    expect(usage.inputTokens).toBe(0);
  });

  it("does not repeat text for short chunks below the hold-back window", async () => {
    spawnMock.mockReturnValue(fakeProc(["a", "b", "c", "<|endoftext|>"]) as any);
    const events = await collect(baseRequest);
    expect(textOf(events)).toBe("[Machine 1] abc");
  });

  it("detects an end token that spans two chunks", async () => {
    spawnMock.mockReturnValue(
      fakeProc(["answer is 42<|im_", "end|>never shown"]) as any
    );
    const events = await collect(baseRequest);
    expect(textOf(events)).toBe("[Machine 1] answer is 42");
    expect(textOf(events)).not.toContain("never shown");
  });

  it("flushes the held-back tail when the stream ends without a token", async () => {
    spawnMock.mockReturnValue(fakeProc(["short reply"]) as any);
    const events = await collect(baseRequest);
    expect(textOf(events)).toBe("[Machine 1] short reply");
  });

  it("builds a ChatML prompt with the system default and history", async () => {
    spawnMock.mockReturnValue(fakeProc(["ok"]) as any);
    await collect(baseRequest);

    const args = spawnMock.mock.calls[0][1] as string[];
    expect(args).toContain("-m");
    expect(args).toContain(fake.model);
    expect(args).toContain("--no-display-prompt");

    const prompt = promptOf();
    expect(prompt.startsWith("<|im_start|>system\n")).toBe(true);
    expect(prompt).toContain("Machine 1, India's industrial intelligence model");
    expect(prompt).toContain("Be terse.");
    expect(prompt).toContain("<|im_start|>user\nWhat is a CNC machine?<|im_end|>");
    expect(prompt.endsWith("<|im_start|>assistant\n")).toBe(true);
    expect(prompt).not.toContain("Codex Context");
  });

  it("injects ranked Qdrant codex context when a collection exists", async () => {
    globalThis.fetch = vi.fn(async (url: any, init?: any) => {
      const target = String(url);
      if (target.endsWith("/collections")) {
        return new Response(
          JSON.stringify({
            result: { collections: [{ name: "codex" }, { name: "other" }] },
          }),
          { status: 200 }
        );
      }
      expect(init.method).toBe("POST");
      return new Response(
        JSON.stringify({
          result: {
            points: [
              {
                id: 1,
                payload: { title: "CNC lathe", text: "A CNC machine cuts metal." },
              },
              { id: 2, payload: { title: "Pump", text: "moves water" } },
            ],
          },
        }),
        { status: 200 }
      );
    }) as any;
    spawnMock.mockReturnValue(fakeProc(["ok"]) as any);

    await collect({
      model: "machine1",
      messages: [{ role: "user", content: "industrial CNC lathe cutting metal" }],
    });
    const prompt = promptOf();
    expect(prompt).toContain("--- Dirgha Codex Context (top matches) ---");
    expect(prompt).toContain("[Codex: CNC lathe]");
    expect(prompt).toContain("A CNC machine cuts metal.");
    expect(prompt).not.toContain("[Codex: Pump]");
    expect(prompt).toContain("--- End Codex Context ---");
  });

  it("skips retrieval when no keyword is long enough", async () => {
    const fetchMock = vi.fn(async (url: any) => {
      if (String(url).endsWith("/collections")) {
        return new Response(JSON.stringify({ result: { collections: [{ name: "codex" }] } }), {
          status: 200,
        });
      }
      throw new Error("scroll should not be called");
    });
    globalThis.fetch = fetchMock as any;
    spawnMock.mockReturnValue(fakeProc(["ok"]) as any);

    await collect({ model: "machine1", messages: [{ role: "user", content: "a b c" }] });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(promptOf()).not.toContain("Codex Context");
  });

  it("skips tool_result-free roles it cannot express and folds text parts", async () => {
    spawnMock.mockReturnValue(fakeProc(["ok"]) as any);
    await collect({
      model: "machine1",
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "part one" },
            { type: "thinking", text: "pondering" },
            { type: "tool_result", content: "42" },
          ],
        },
        { role: "tool", content: "ignored tool row" },
      ],
    });
    const prompt = promptOf();
    expect(prompt).toContain("part one\npondering\n[Tool result: 42]");
    expect(prompt).not.toContain("ignored tool row");
  });

  it("wraps spawn failures in a ProviderError after closing the stream", async () => {
    spawnMock.mockReturnValue(
      fakeProc([], { error: new Error("EACCES"), exitCode: null }) as any
    );

    const events: AgentEvent[] = [];
    const provider = new Machine1Provider({ timeoutMs: 5_000 });
    await expect(
      (async () => {
        for await (const event of provider.stream(baseRequest)) events.push(event);
      })()
    ).rejects.toThrow(/not found or not executable: EACCES/);

    expect(events[0]).toEqual({ type: "text_start" });
    expect(events.some((e: any) => e.type === "text_end")).toBe(true);
    expect(events.some((e: any) => e.type === "usage")).toBe(false);
  });

  it("kills the child process when the caller aborts", async () => {
    const proc = fakeProc([], { exitCode: null });
    spawnMock.mockReturnValue(proc as any);
    const controller = new AbortController();
    const provider = new Machine1Provider({ timeoutMs: 5_000 });

    const iterator = provider.stream({ ...baseRequest, signal: controller.signal } as any);
    const first = await iterator.next();
    expect(first.value).toEqual({ type: "text_start" });

    controller.abort();
    expect(proc.kill).toHaveBeenCalledWith("SIGTERM");

    proc.stdout.push(null);
    for await (const _ of iterator) break;
  });

  it("explains how to install the model when the GGUF is missing", async () => {
    const modelPath = process.env.MACHINE1_MODEL_PATH!;
    rmSync(modelPath, { force: true });
    try {
      expect(existsSync(modelPath)).toBe(false);
      const provider = new Machine1Provider({ timeoutMs: 1_000 });
      await expect(
        (async () => {
          for await (const _ of provider.stream(baseRequest)) break;
        })()
      ).rejects.toThrow(/Machine 1 model not found/);
    } finally {
      const fs = require("node:fs") as typeof import("node:fs");
      fs.writeFileSync(modelPath, "");
    }
  });
});
