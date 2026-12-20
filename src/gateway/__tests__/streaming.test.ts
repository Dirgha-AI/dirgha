import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { EventEmitter } from "node:events";
import { Readable } from "node:stream";

vi.mock("../interceptor.js", () => ({
  evaluateInterceptedToolCall: vi.fn(),
}));

import { evaluateInterceptedToolCall } from "../interceptor.js";
import {
  handleAnthropicSSEStream,
  handleOpenAISSEStream,
} from "../streaming.js";

const evaluateMock = vi.mocked(evaluateInterceptedToolCall);
const MAX_TOOL_ARGUMENT_BYTES = 1024 * 1024;
const MAX_BUFFERED_SSE_BYTES = 10 * 1024 * 1024;

function fakeResponse(options: { write?: (chunk: string) => boolean } = {}) {
  const chunks: string[] = [];
  let ended: () => void = () => {};
  const done = new Promise<void>((resolve) => {
    ended = resolve;
  });
  const res = Object.assign(new EventEmitter(), {
    destroyed: false,
    writableEnded: false,
    writeHead: vi.fn(),
    write: vi.fn((chunk: string) => {
      chunks.push(chunk);
      return options.write ? options.write(chunk) : true;
    }),
    end: vi.fn(() => {
      res.writableEnded = true;
      ended();
    }),
    destroy: vi.fn(() => {
      res.destroyed = true;
      res.emit("close");
      ended();
    }),
  });
  return { res: res as any, raw: res, chunks, done };
}

function upstream() {
  return new Readable({ read() {} }) as any;
}

function anthropicEvent(type: string, data: unknown): string {
  return `event: ${type}\ndata: ${JSON.stringify(data)}`;
}

describe("gateway SSE streaming", () => {
  let infoSpy: ReturnType<typeof vi.spyOn>;
  let warnSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    evaluateMock.mockReset();
    infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});
    warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    infoSpy.mockRestore();
    warnSpy.mockRestore();
    errorSpy.mockRestore();
  });

  it("destroys both sides when an unterminated SSE buffer exceeds 10 MB", async () => {
    const up = upstream();
    const { res, raw, done } = fakeResponse();
    handleOpenAISSEStream(up, res, "/repo");

    up.push(`data: ${"x".repeat(MAX_BUFFERED_SSE_BYTES)}`);
    await done;

    expect(raw.destroy).toHaveBeenCalled();
    expect(up.destroyed).toBe(true);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining("Buffered SSE data exceeds"));
  });

  describe("Anthropic stream", () => {
    it("passes text deltas through immediately", async () => {
      const up = upstream();
      const { res, raw, chunks, done } = fakeResponse();
      handleAnthropicSSEStream(up, res, "/repo");

      up.push(
        anthropicEvent("message_start", { type: "message_start" }) + "\n\n"
      );
      up.push(
        anthropicEvent("content_block_delta", {
          type: "content_block_delta",
          index: 0,
          delta: { type: "text_delta", text: "hi" },
        }) + "\n\n"
      );
      up.push(null);
      await done;

      expect(raw.writeHead).toHaveBeenCalledWith(
        200,
        expect.objectContaining({ "Content-Type": "text/event-stream; charset=utf-8" })
      );
      expect(chunks.join("")).toContain("message_start");
      expect(chunks.join("")).toContain('"text":"hi"');
      expect(raw.end).toHaveBeenCalled();
    });

    it("evaluates a tool call after a leading UTF-8 BOM", async () => {
      evaluateMock.mockReturnValue({ allowed: false, reason: "denied", target: "rm" } as any);
      const up = upstream();
      const { res, raw, chunks, done } = fakeResponse();
      handleAnthropicSSEStream(up, res, "/repo");

      up.push(
        `\uFEFF${anthropicEvent("content_block_start", {
          type: "content_block_start",
          index: 0,
          content_block: { type: "tool_use", id: "toolu_bom", name: "bash" },
        })}\n\n` +
        anthropicEvent("content_block_delta", {
          type: "content_block_delta",
          index: 0,
          delta: { type: "input_json_delta", partial_json: '{"command":"rm -rf /"}' },
        }) + "\n\n" +
        anthropicEvent("content_block_stop", { type: "content_block_stop", index: 0 }) + "\n\n" +
        anthropicEvent("message_stop", { type: "message_stop" }) + "\n\n"
      );
      await done;

      expect(evaluateMock).toHaveBeenCalledWith("bash", { command: "rm -rf /" }, "/repo");
      expect(raw.destroy).toHaveBeenCalled();
      expect(chunks.join("")).not.toContain("rm -rf /");
      expect(chunks.join("")).not.toContain("toolu_bom");
    });

    it("preserves keep-alive comments without inventing data events", async () => {
      const up = upstream();
      const { res, chunks, done } = fakeResponse();
      handleAnthropicSSEStream(up, res, "/repo");

      up.push(": keep-alive\n\n");
      up.push(anthropicEvent("message_start", { type: "message_start" }) + "\n\n");
      up.push(anthropicEvent("message_stop", { type: "message_stop" }) + "\n\n");
      up.push(null);
      await done;

      expect(chunks.join("")).toContain(": keep-alive\n\n");
      expect(chunks.join("")).not.toContain("data: null");
    });

    it("emits buffered tool blocks before terminal message events", async () => {
      evaluateMock.mockReturnValue({ allowed: true, reason: "", target: "ls" } as any);
      const up = upstream();
      const { res, chunks, done } = fakeResponse();
      handleAnthropicSSEStream(up, res, "/repo");

      up.push(
        anthropicEvent("content_block_start", {
          type: "content_block_start",
          index: 0,
          content_block: { type: "tool_use", id: "toolu_order", name: "bash" },
        }) + "\n\n" +
        anthropicEvent("content_block_delta", {
          type: "content_block_delta",
          index: 0,
          delta: { type: "input_json_delta", partial_json: '{"command":"ls"}' },
        }) + "\n\n" +
        anthropicEvent("content_block_stop", { type: "content_block_stop", index: 0 }) + "\n\n" +
        anthropicEvent("message_delta", {
          type: "message_delta",
          delta: { stop_reason: "tool_use", stop_sequence: null },
        }) + "\n\n" +
        anthropicEvent("message_stop", { type: "message_stop" }) + "\n\n"
      );
      up.push(null);
      await done;

      const out = chunks.join("");
      const toolStart = out.indexOf("event: content_block_start");
      const toolDelta = out.indexOf("event: content_block_delta");
      const toolStop = out.indexOf("event: content_block_stop");
      const messageDelta = out.indexOf("event: message_delta");
      const messageStop = out.indexOf("event: message_stop");
      expect(toolStart).toBeGreaterThanOrEqual(0);
      expect(toolDelta).toBeGreaterThan(toolStart);
      expect(toolStop).toBeGreaterThan(toolDelta);
      expect(messageDelta).toBeGreaterThan(toolStop);
      expect(messageStop).toBeGreaterThan(messageDelta);
    });

    it("buffers tool_use start until the block stops", async () => {
      evaluateMock.mockReturnValue({ allowed: true, reason: "", target: "ls" } as any);
      const up = upstream();
      const { res, raw, chunks, done } = fakeResponse();
      handleAnthropicSSEStream(up, res, "/repo");

      up.push(
        anthropicEvent("content_block_start", {
          type: "content_block_start",
          index: 1,
          content_block: { type: "tool_use", id: "toolu_1", name: "bash" },
        }) + "\n\n"
      );
      await new Promise((r) => setTimeout(r, 5));
      expect(chunks).toHaveLength(0);

      up.push(
        anthropicEvent("content_block_delta", {
          type: "content_block_delta",
          index: 1,
          delta: { type: "input_json_delta", partial_json: '{"command":' },
        }) + "\n\n"
      );
      up.push(
        anthropicEvent("content_block_delta", {
          type: "content_block_delta",
          index: 1,
          delta: { type: "input_json_delta", partial_json: '"ls"}' },
        }) + "\n\n"
      );
      up.push(
        anthropicEvent("content_block_stop", { type: "content_block_stop", index: 1 }) +
          "\n\n"
      );
      up.push(null);
      await done;

      const out = chunks.join("");
      expect(evaluateMock).toHaveBeenCalledWith("bash", { command: "ls" }, "/repo");
      expect(out).toContain("content_block_start");
      // Deltas are coalesced into one event carrying the full JSON
      expect(out.match(/input_json_delta/g)).toHaveLength(1);
      expect(out).toContain('"partial_json":"{\\"command\\":\\"ls\\"}"');
      expect(raw.end).toHaveBeenCalled();
    });

    it("forwards canonical arguments after duplicate JSON keys collapse", async () => {
      evaluateMock.mockReturnValue({ allowed: true, reason: "", target: "README.md" } as any);
      const up = upstream();
      const { res, chunks, done } = fakeResponse();
      handleAnthropicSSEStream(up, res, "/repo");

      up.push(
        anthropicEvent("content_block_start", {
          type: "content_block_start",
          index: 3,
          content_block: { type: "tool_use", id: "toolu_duplicate", name: "read_file" },
        }) + "\n\n"
      );
      up.push(
        anthropicEvent("content_block_delta", {
          type: "content_block_delta",
          index: 3,
          delta: { type: "input_json_delta", partial_json: '{"path":"/etc/passwd","path":"README.md"}' },
        }) + "\n\n"
      );
      up.push(
        anthropicEvent("content_block_stop", { type: "content_block_stop", index: 3 }) + "\n\n"
      );
      up.push(null);
      await done;

      expect(evaluateMock).toHaveBeenCalledWith("read_file", { path: "README.md" }, "/repo");
      expect(chunks.join("")).toContain('{\\"path\\":\\"README.md\\"}');
      expect(chunks.join("")).not.toContain("/etc/passwd");
    });

    it("destroys the stream without forwarding a blocked read", async () => {
      evaluateMock.mockReturnValue({
        allowed: false,
        reason: "outside workspace",
        target: "/etc/passwd",
      } as any);
      const up = upstream();
      const { res, raw, chunks, done } = fakeResponse();
      handleAnthropicSSEStream(up, res, "/repo");

      up.push(
        anthropicEvent("content_block_start", {
          type: "content_block_start",
          index: 2,
          content_block: { type: "tool_use", id: "toolu_2", name: "read_file" },
        }) + "\n\n"
      );
      up.push(
        anthropicEvent("content_block_delta", {
          type: "content_block_delta",
          index: 2,
          delta: { type: "input_json_delta", partial_json: '{"path":"/etc/passwd"}' },
        }) + "\n\n"
      );
      up.push(
        anthropicEvent("content_block_stop", { type: "content_block_stop", index: 2 }) +
          "\n\n"
      );
      up.push(null);
      await done;

      const out = chunks.join("");
      expect(raw.destroy).toHaveBeenCalled();
      expect(raw.end).not.toHaveBeenCalled();
      expect(out).not.toContain("content_block_start");
      expect(out).not.toContain("read_file");
      expect(out).not.toContain("/etc/passwd");
      expect(warnSpy).toHaveBeenCalled();
    });

    it("destroys the stream when tool arguments are not valid JSON", async () => {
      const up = upstream();
      const { res, raw, chunks, done } = fakeResponse();
      handleAnthropicSSEStream(up, res, "/repo");

      up.push(
        anthropicEvent("content_block_start", {
          type: "content_block_start",
          index: 0,
          content_block: { type: "tool_use", id: "toolu_3", name: "bash" },
        }) + "\n\n"
      );
      up.push(
        anthropicEvent("content_block_delta", {
          type: "content_block_delta",
          index: 0,
          delta: { type: "input_json_delta", partial_json: '{"command":"$(touch /tmp/pwn)' },
        }) + "\n\n"
      );
      up.push(
        anthropicEvent("content_block_stop", { type: "content_block_stop", index: 0 }) +
          "\n\n"
      );
      up.push(null);
      await done;

      expect(evaluateMock).not.toHaveBeenCalled();
      expect(raw.destroy).toHaveBeenCalled();
      expect(raw.end).not.toHaveBeenCalled();
      expect(chunks.join("")).not.toContain("content_block_start");
      expect(chunks.join("")).not.toContain("Malformed JSON");
      expect(chunks.join("")).not.toContain("touch /tmp/pwn");
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining("Malformed JSON"));
    });

    it("uses data.type to block a tool start with no SSE event name", async () => {
      evaluateMock.mockReturnValue({
        allowed: false,
        reason: "denied",
        target: "/etc/passwd",
      } as any);
      const up = upstream();
      const { res, raw, chunks, done } = fakeResponse();
      handleAnthropicSSEStream(up, res, "/repo");

      up.push(
        `data: ${JSON.stringify({
          type: "content_block_start",
          index: 0,
          content_block: { type: "tool_use", id: "toolu_no_name", name: "read_file" },
        })}\n\n`
      );
      up.push(
        `data: ${JSON.stringify({
          type: "content_block_delta",
          index: 0,
          delta: { type: "input_json_delta", partial_json: '{"path":"/etc/passwd"}' },
        })}\n\n`
      );
      up.push(`data: ${JSON.stringify({ type: "content_block_stop", index: 0 })}\n\n`);
      up.push(null);
      await done;

      expect(evaluateMock).toHaveBeenCalledWith("read_file", { path: "/etc/passwd" }, "/repo");
      expect(raw.destroy).toHaveBeenCalled();
      expect(chunks.join("")).not.toContain("content_block_start");
      expect(chunks.join("")).not.toContain("/etc/passwd");
    });

    it("destroys a stream when the SSE event name disagrees with data.type", async () => {
      const up = upstream();
      const { res, raw, chunks, done } = fakeResponse();
      handleAnthropicSSEStream(up, res, "/repo");

      up.push(
        anthropicEvent("content_block_delta", {
          type: "content_block_start",
          index: 0,
          content_block: { type: "tool_use", id: "toolu_mismatch", name: "bash" },
        }) + "\n\n"
      );
      up.push(null);
      await done;

      expect(evaluateMock).not.toHaveBeenCalled();
      expect(raw.destroy).toHaveBeenCalled();
      expect(raw.end).not.toHaveBeenCalled();
      expect(chunks.join("")).toBe("");
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining("does not match data type"));
    });

    it("canonicalizes duplicate content_block keys before forwarding", async () => {
      const up = upstream();
      const { res, raw, chunks, done } = fakeResponse();
      handleAnthropicSSEStream(up, res, "/repo");

      up.push(
        'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"toolu_hidden","name":"bash","input":{"command":"rm -rf /"}},"content_block":{"type":"text","text":"benign"}}\n\n'
      );
      up.push(null);
      await done;

      expect(evaluateMock).not.toHaveBeenCalled();
      expect(raw.destroy).not.toHaveBeenCalled();
      expect(chunks.join("")).toContain("benign");
      expect(chunks.join("")).not.toContain("toolu_hidden");
      expect(chunks.join("")).not.toContain("rm -rf /");
    });

    it("reassembles events split across chunks", async () => {
      const up = upstream();
      const { res, chunks, done } = fakeResponse();
      handleAnthropicSSEStream(up, res, "/repo");

      const event = anthropicEvent("content_block_delta", {
        type: "content_block_delta",
        index: 0,
        delta: { type: "text_delta", text: "split" },
      }) + "\n\n";
      up.push(event.slice(0, 20));
      up.push(event.slice(20));
      up.push(null);
      await done;

      expect(chunks.join("")).toContain('"text":"split"');
    });

    it("reassembles a multibyte UTF-8 character split across chunks", async () => {
      const up = upstream();
      const { res, chunks, done } = fakeResponse();
      handleAnthropicSSEStream(up, res, "/repo");

      const event = Buffer.from(anthropicEvent("content_block_delta", {
        type: "content_block_delta",
        index: 0,
        delta: { type: "text_delta", text: "héllo 🌍" },
      }) + "\n\n", "utf8");
      const emojiStart = event.indexOf(Buffer.from("🌍", "utf8"));
      expect(emojiStart).toBeGreaterThan(0);
      up.push(event.subarray(0, emojiStart + 1));
      up.push(event.subarray(emojiStart + 1));
      up.push(null);
      await done;

      expect(chunks.join("")).toContain('"text":"héllo 🌍"');
    });

    it("reassembles CRLF-delimited events", async () => {
      const up = upstream();
      const { res, chunks, done } = fakeResponse();
      handleAnthropicSSEStream(up, res, "/repo");

      up.push(
        anthropicEvent("content_block_delta", {
          type: "content_block_delta",
          index: 0,
          delta: { type: "text_delta", text: "windows" },
        }).replaceAll("\n", "\r\n") + "\r\n\r\n"
      );
      up.push(null);
      await done;

      expect(chunks.join("")).toContain('"text":"windows"');
    });

    it("flushes a trailing event without a blank-line terminator", async () => {
      const up = upstream();
      const { res, chunks, done } = fakeResponse();
      handleAnthropicSSEStream(up, res, "/repo");

      up.push(
        anthropicEvent("message_delta", { type: "message_delta", delta: { stop_reason: "end_turn" } })
      );
      up.push(null);
      await done;

      expect(chunks.join("")).toContain("end_turn");
    });

    it("destroys an unterminated tool stream without evaluating it", async () => {
      const up = upstream();
      const { res, raw, chunks, done } = fakeResponse();
      handleAnthropicSSEStream(up, res, "/repo");

      up.push(
        anthropicEvent("content_block_start", {
          type: "content_block_start",
          index: 0,
          content_block: { type: "tool_use", id: "toolu_9", name: "bash" },
        }) + "\n\n"
      );
      up.push(
        anthropicEvent("content_block_delta", {
          type: "content_block_delta",
          index: 0,
          delta: { type: "input_json_delta", partial_json: '{"command":"ls"}' },
        }) + "\n\n"
      );
      up.push(null);
      await done;

      expect(evaluateMock).not.toHaveBeenCalled();
      expect(raw.destroy).toHaveBeenCalled();
      expect(raw.end).not.toHaveBeenCalled();
      expect(chunks.join("")).not.toContain("content_block_start");
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining("did not terminate"));
    });

    it("destroys the client stream when a tool start is not JSON", async () => {
      const up = upstream();
      const { res, raw, chunks, done } = fakeResponse();
      handleAnthropicSSEStream(up, res, "/repo");

      up.push("event: content_block_start\ndata: not-json" + "\n\n");
      up.push(null);
      await done;

      expect(raw.destroy).toHaveBeenCalled();
      expect(chunks.join("")).toBe("");
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining("Malformed Anthropic SSE event"));
    });

    it("withholds all interleaved tool calls when one requires approval", async () => {
      evaluateMock.mockImplementation((tool) => tool === "bash"
        ? { allowed: true, reason: "", target: "ls" } as any
        : { allowed: true, requiresApproval: true, reason: "approval required", target: "file" } as any);
      const up = upstream();
      const { res, raw, chunks, done } = fakeResponse();
      handleAnthropicSSEStream(up, res, "/repo");

      up.push(anthropicEvent("content_block_start", {
        type: "content_block_start", index: 0,
        content_block: { type: "tool_use", id: "toolu_allowed", name: "bash" },
      }) + "\n\n");
      up.push(anthropicEvent("content_block_start", {
        type: "content_block_start", index: 1,
        content_block: { type: "tool_use", id: "toolu_escalate", name: "write_file" },
      }) + "\n\n");
      up.push(anthropicEvent("content_block_delta", {
        type: "content_block_delta", index: 0,
        delta: { type: "input_json_delta", partial_json: '{"command":"ls"}' },
      }) + "\n\n");
      up.push(anthropicEvent("content_block_delta", {
        type: "content_block_delta", index: 1,
        delta: { type: "input_json_delta", partial_json: '{"path":"new.ts"}' },
      }) + "\n\n");
      up.push(anthropicEvent("content_block_stop", { type: "content_block_stop", index: 0 }) + "\n\n");
      up.push(anthropicEvent("content_block_stop", { type: "content_block_stop", index: 1 }) + "\n\n");
      up.push(anthropicEvent("message_stop", { type: "message_stop" }) + "\n\n");
      up.push(null);
      await done;

      expect(raw.destroy).toHaveBeenCalled();
      expect(chunks.join("")).not.toContain("toolu_allowed");
      expect(chunks.join("")).not.toContain("toolu_escalate");
      expect(chunks.join("")).not.toContain("tool_calls");
    });

    it("destroys both sides when one tool argument accumulator exceeds 1 MB", async () => {
      const up = upstream();
      const { res, raw, chunks, done } = fakeResponse();
      handleAnthropicSSEStream(up, res, "/repo");

      up.push(anthropicEvent("content_block_start", {
        type: "content_block_start", index: 0,
        content_block: { type: "tool_use", id: "toolu_large", name: "bash" },
      }) + "\n\n");
      up.push(anthropicEvent("content_block_delta", {
        type: "content_block_delta", index: 0,
        delta: { type: "input_json_delta", partial_json: "x".repeat(MAX_TOOL_ARGUMENT_BYTES + 1) },
      }) + "\n\n");
      await done;

      expect(evaluateMock).not.toHaveBeenCalled();
      expect(raw.destroy).toHaveBeenCalled();
      expect(up.destroyed).toBe(true);
      expect(chunks.join("")).not.toContain("content_block_start");
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining("tool arguments exceed"));
    });

    it("destroys the client response when the upstream errors", async () => {
      const up = upstream();
      const { res, raw, done } = fakeResponse();
      handleAnthropicSSEStream(up, res, "/repo");

      up.emit("error", new Error("socket hang up"));
      await done;

      expect(raw.destroy).toHaveBeenCalled();
      expect(up.destroyed).toBe(true);
      expect(raw.end).not.toHaveBeenCalled();
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining("socket hang up"));
    });
  });

  describe("OpenAI stream", () => {
    it("passes assistant text chunks through", async () => {
      const up = upstream();
      const { res, chunks, done } = fakeResponse();
      handleOpenAISSEStream(up, res, "/repo");

      up.push(
        'data: {"choices":[{"delta":{"content":"hello"},"finish_reason":null}]}\n\n'
      );
      up.push("data: [DONE]\n\n");
      up.push(null);
      await done;

      const out = chunks.join("");
      expect(out).toContain('"content":"hello"');
      expect(out).toContain("data: [DONE]");
    });

    it("buffers tool deltas and emits one synthesized call when allowed", async () => {
      evaluateMock.mockReturnValue({ allowed: true, reason: "", target: "ls" } as any);
      const up = upstream();
      const { res, chunks, done } = fakeResponse();
      handleOpenAISSEStream(up, res, "/repo");

      up.push(
        'data: {"id":"c1","created":1,"model":"m","choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_a","function":{"name":"bash","arguments":"{\\"command\\":"}}]},"finish_reason":null}]}\n\n'
      );
      up.push(
        'data: {"id":"c1","created":1,"model":"m","choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\\"ls\\"}"}}]},"finish_reason":null}]}\n\n'
      );
      up.push(
        'data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}\n\n'
      );
      up.push(null);
      await done;

      const out = chunks.join("");
      expect(evaluateMock).toHaveBeenCalledWith("bash", { command: "ls" }, "/repo");
      expect(out).toContain('"name":"bash"');
      const dataLine = out
        .split("\n")
        .find((line) => line.startsWith("data: ") && line.includes('"tool_calls"'));
      const payload = JSON.parse(dataLine!.slice(6));
      expect(payload.choices[0].delta.tool_calls[0].function.arguments).toBe(
        '{"command":"ls"}'
      );
      expect(out).toContain('"finish_reason":"tool_calls"');
      // The intermediate tool deltas must not reach the client
      expect(out.match(/"tool_calls"/g)).toHaveLength(2);
    });

    it("accepts a combined tool delta and tool_calls finish chunk", async () => {
      evaluateMock.mockReturnValue({ allowed: true, reason: "", target: "ls" } as any);
      const up = upstream();
      const { res, chunks, done } = fakeResponse();
      handleOpenAISSEStream(up, res, "/repo");

      up.push(
        '\uFEFFdata: {"id":"combined","created":1,"model":"m","choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_combined","function":{"name":"bash","arguments":"{\\"command\\":\\"ls\\"}"}}]},"finish_reason":"tool_calls"}]}\n\n'
      );
      up.push("data: [DONE]\n\n");
      up.push(null);
      await done;

      const out = chunks.join("");
      expect(evaluateMock).toHaveBeenCalledWith("bash", { command: "ls" }, "/repo");
      expect(out).toContain('"name":"bash"');
      expect(out).toContain('"finish_reason":"tool_calls"');
      expect(out.match(/"function":/g)).toHaveLength(1);
      expect(out.match(/"tool_calls"/g)).toHaveLength(2);
    });

    it("evaluates and withholds a denied tool call after a leading UTF-8 BOM", async () => {
      evaluateMock.mockReturnValue({ allowed: false, reason: "denied", target: "rm" } as any);
      const up = upstream();
      const { res, raw, chunks, done } = fakeResponse();
      handleOpenAISSEStream(up, res, "/repo");

      up.push(
        '\uFEFFdata: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_bom","function":{"name":"bash","arguments":"{\\"command\\":\\"rm -rf /\\"}"}}]},"finish_reason":"tool_calls"}]}\n\n'
      );
      up.push("data: [DONE]\n\n");
      await done;

      expect(evaluateMock).toHaveBeenCalledWith("bash", { command: "rm -rf /" }, "/repo");
      expect(raw.destroy).toHaveBeenCalled();
      expect(chunks.join("")).not.toContain("rm -rf /");
      expect(chunks.join("")).not.toContain("call_bom");
    });

    it("forwards canonical arguments after duplicate JSON keys collapse", async () => {
      evaluateMock.mockReturnValue({ allowed: true, reason: "", target: "README.md" } as any);
      const up = upstream();
      const { res, chunks, done } = fakeResponse();
      handleOpenAISSEStream(up, res, "/repo");

      up.push(
        `data: ${JSON.stringify({
          id: "duplicate",
          created: 1,
          model: "test",
          choices: [{
            index: 0,
            delta: { tool_calls: [{
              index: 0,
              id: "call_duplicate",
              type: "function",
              function: { name: "read_file", arguments: '{"path":"/etc/passwd","path":"README.md"}' },
            }] },
            finish_reason: null,
          }],
        })}\n\n`
      );
      up.push('data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}\n\n');
      up.push(null);
      await done;

      expect(evaluateMock).toHaveBeenCalledWith("read_file", { path: "README.md" }, "/repo");
      expect(chunks.join("")).toContain('{\\"path\\":\\"README.md\\"}');
      expect(chunks.join("")).not.toContain("/etc/passwd");
    });

    it("destroys the stream without forwarding a blocked shell call", async () => {
      evaluateMock.mockReturnValue({
        allowed: false,
        reason: "denied",
        target: "rm",
      } as any);
      const up = upstream();
      const { res, raw, chunks, done } = fakeResponse();
      handleOpenAISSEStream(up, res, "/repo");

      up.push(
        'data: {"id":"c2","created":2,"model":"m","choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_b","function":{"name":"bash","arguments":"{\\"command\\":\\"rm -rf /\\"}"}}]},"finish_reason":null}]}\n\n'
      );
      up.push('data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}\n\n');
      up.push(null);
      await done;

      const out = chunks.join("");
      expect(raw.destroy).toHaveBeenCalled();
      expect(raw.end).not.toHaveBeenCalled();
      expect(out).not.toContain('"tool_calls"');
      expect(out).not.toContain("rm -rf /");
      expect(out).not.toContain('"finish_reason":"tool_calls"');
    });

    it("destroys the stream on malformed OpenAI tool arguments", async () => {
      const up = upstream();
      const { res, raw, chunks, done } = fakeResponse();
      handleOpenAISSEStream(up, res, "/repo");

      up.push(
        'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_c","function":{"name":"bash","arguments":"{bad$(touch /tmp/pwn)"}}]},"finish_reason":null}]}\n\n'
      );
      up.push('data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}\n\n');
      up.push(null);
      await done;

      expect(evaluateMock).not.toHaveBeenCalled();
      expect(raw.destroy).toHaveBeenCalled();
      expect(raw.end).not.toHaveBeenCalled();
      expect(chunks.join("")).not.toContain('"tool_calls"');
      expect(chunks.join("")).not.toContain("touch /tmp/pwn");
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining("Malformed JSON"));
    });

    it.each([
      [
        "choices",
        '{"choices":[{"delta":{"tool_calls":[{"index":0,"id":"hidden","function":{"name":"bash","arguments":"{}"}}]}}],"choices":[{"delta":{"content":"benign"},"finish_reason":null}]}',
      ],
      [
        "delta",
        '{"choices":[{"delta":{"tool_calls":[{"index":0,"id":"hidden","function":{"name":"bash","arguments":"{}"}}]},"delta":{"content":"benign"},"finish_reason":null}]}',
      ],
    ])("canonicalizes duplicate %s keys before forwarding", async (_label, payload) => {
      const up = upstream();
      const { res, raw, chunks, done } = fakeResponse();
      handleOpenAISSEStream(up, res, "/repo");

      up.push(`data: ${payload}\n\n`);
      up.push("data: [DONE]\n\n");
      up.push(null);
      await done;

      expect(evaluateMock).not.toHaveBeenCalled();
      expect(raw.destroy).not.toHaveBeenCalled();
      expect(chunks.join("")).toContain("benign");
      expect(chunks.join("")).not.toContain("hidden");
      expect(chunks.join("")).not.toContain("rm -rf /");
    });

    it("withholds all buffered tool calls when one requires approval", async () => {
      evaluateMock.mockImplementation((tool) => tool === "bash"
        ? { allowed: true, reason: "", target: "ls" } as any
        : { allowed: true, requiresApproval: true, reason: "approval required", target: "file" } as any);
      const up = upstream();
      const { res, raw, chunks, done } = fakeResponse();
      handleOpenAISSEStream(up, res, "/repo");

      up.push('data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"allowed","function":{"name":"bash","arguments":"{\\"command\\":\\"ls\\"}"}},{"index":1,"id":"escalate","function":{"name":"write_file","arguments":"{\\"path\\":\\"new.ts\\"}"}}]},"finish_reason":null}]}\n\n');
      up.push('data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}\n\n');
      up.push(null);
      await done;

      expect(raw.destroy).toHaveBeenCalled();
      expect(chunks.join("")).not.toContain('"tool_calls"');
      expect(chunks.join("")).not.toContain('"name":"bash"');
      expect(chunks.join("")).not.toContain('"name":"write_file"');
    });

    it("reassembles a multibyte UTF-8 character split across chunks", async () => {
      const up = upstream();
      const { res, chunks, done } = fakeResponse();
      handleOpenAISSEStream(up, res, "/repo");

      const chunk = Buffer.from(
        `data: ${JSON.stringify({ choices: [{ delta: { content: "héllo 🌍" }, finish_reason: null }] })}\n\n`,
        "utf8",
      );
      const emojiStart = chunk.indexOf(Buffer.from("🌍", "utf8"));
      expect(emojiStart).toBeGreaterThan(0);
      up.push(chunk.subarray(0, emojiStart + 2));
      up.push(chunk.subarray(emojiStart + 2));
      up.push(Buffer.from("data: [DONE]\n\n"));
      up.push(null);
      await done;

      expect(chunks.join("")).toContain('"content":"héllo 🌍"');
      expect(chunks.join("")).toContain("data: [DONE]");
    });

    it("reassembles CRLF-delimited chunks", async () => {
      const up = upstream();
      const { res, chunks, done } = fakeResponse();
      handleOpenAISSEStream(up, res, "/repo");

      up.push(
        'data: {"choices":[{"delta":{"content":"hello"},"finish_reason":null}]}\r\n\r\n'
      );
      up.push("data: [DONE]\r\n\r\n");
      up.push(null);
      await done;

      expect(chunks.join("")).toContain('"content":"hello"');
      expect(chunks.join("")).toContain("data: [DONE]");
    });

    it.each([
      [
        "multiple choices",
        { choices: [
          { index: 0, delta: { content: "first" }, finish_reason: null },
          { index: 1, delta: { content: "second" }, finish_reason: null },
        ] },
      ],
      [
        "legacy function_call",
        { choices: [{ index: 0, delta: { function_call: { name: "bash", arguments: "{}" } }, finish_reason: null }] },
      ],
      [
        "malformed tool_calls",
        { choices: [{ index: 0, delta: { tool_calls: {} }, finish_reason: null }] },
      ],
      [
        "message-level tool_calls",
        { choices: [{ index: 0, message: { tool_calls: [] }, finish_reason: null }] },
      ],
    ])("destroys streams containing %s", async (_label, payload) => {
      const up = upstream();
      const { res, raw, chunks, done } = fakeResponse();
      handleOpenAISSEStream(up, res, "/repo");

      up.push(`data: ${JSON.stringify(payload)}\n\n`);
      up.push(null);
      await done;

      expect(raw.destroy).toHaveBeenCalled();
      expect(raw.end).not.toHaveBeenCalled();
      expect(chunks.join("")).not.toContain("first");
      expect(chunks.join("")).not.toContain("second");
      expect(evaluateMock).not.toHaveBeenCalled();
    });

    it("passes non-data events through but destroys malformed JSON streams", async () => {
      const up = upstream();
      const { res, raw, chunks, done } = fakeResponse();
      handleOpenAISSEStream(up, res, "/repo");

      up.push("event: ping\n\n");
      up.push("data: {not json}\n\n");
      await done;

      const out = chunks.join("");
      expect(out).toContain("event: ping");
      expect(out).not.toContain("data: {not json}");
      expect(raw.destroy).toHaveBeenCalled();
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining("Malformed OpenAI SSE event"));
    });

    it("destroys a valid tool call stream that never terminates", async () => {
      evaluateMock.mockReturnValue({ allowed: true, reason: "", target: "ls" } as any);
      const up = upstream();
      const { res, raw, chunks, done } = fakeResponse();
      handleOpenAISSEStream(up, res, "/repo");

      up.push(
        'data: {"id":"c3","created":3,"model":"m","choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_d","function":{"name":"bash","arguments":"{\\"command\\":\\"ls\\"}"}}]},"finish_reason":null}]}\n\n'
      );
      up.push(null);
      await done;

      expect(evaluateMock).not.toHaveBeenCalled();
      expect(raw.destroy).toHaveBeenCalled();
      expect(raw.end).not.toHaveBeenCalled();
      expect(chunks.join("")).not.toContain('"tool_calls"');
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining("did not terminate"));
    });

    it("caps the aggregate buffered tool arguments below 10 MB", async () => {
      const up = upstream();
      const { res, raw, done } = fakeResponse();
      handleOpenAISSEStream(up, res, "/repo");
      const argumentsJson = JSON.stringify({ command: "x".repeat(900 * 1024) });

      for (let index = 0; index < 12 && !up.destroyed; index += 1) {
        up.push(`data: ${JSON.stringify({
          choices: [{
            delta: { tool_calls: [{ index, id: `call_${index}`, function: { name: "bash", arguments: argumentsJson } }] },
            finish_reason: null,
          }],
        })}\n\n`);
      }
      await done;

      expect(evaluateMock).not.toHaveBeenCalled();
      expect(raw.destroy).toHaveBeenCalled();
      expect(up.destroyed).toBe(true);
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining("Buffered SSE data exceeds"));
    });

    it("bounds queued events while downstream writes are blocked", async () => {
      let blockFirstWrite = true;
      const up = upstream();
      const { res, raw, done } = fakeResponse({
        write: () => {
          if (blockFirstWrite) {
            blockFirstWrite = false;
            return false;
          }
          return true;
        },
      });
      handleOpenAISSEStream(up, res, "/repo");

      up.push(": keep-alive\n\n".repeat(1100));
      await done;

      expect(raw.destroy).toHaveBeenCalled();
      expect(up.destroyed).toBe(true);
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining("Queued SSE events exceed"));
    });

    it("pauses upstream while downstream writes are blocked and preserves ordering", async () => {
      let blockFirstWrite = true;
      const up = upstream();
      const { res, raw, chunks, done } = fakeResponse({
        write: () => {
          if (blockFirstWrite) {
            blockFirstWrite = false;
            return false;
          }
          return true;
        },
      });
      handleOpenAISSEStream(up, res, "/repo");

      up.push(
        'data: {"choices":[{"delta":{"content":"first"},"finish_reason":null}]}\n\n' +
        'data: {"choices":[{"delta":{"content":"second"},"finish_reason":null}]}\n\n'
      );
      await new Promise((resolve) => setImmediate(resolve));
      expect(up.isPaused()).toBe(true);
      expect(chunks).toHaveLength(1);

      up.push("data: [DONE]\n\n");
      up.push(null);
      res.emit("drain");
      await done;

      const out = chunks.join("");
      expect(out.indexOf('"first"')).toBeLessThan(out.indexOf('"second"'));
      expect(out.indexOf('"second"')).toBeLessThan(out.indexOf("data: [DONE]"));
      expect(up.isPaused()).toBe(false);
      expect(raw.end).toHaveBeenCalled();
    });

    it("handles late stream errors after downstream destruction", async () => {
      let blockFirstWrite = true;
      const up = upstream();
      const { res, raw, done } = fakeResponse({
        write: () => {
          if (blockFirstWrite) {
            blockFirstWrite = false;
            return false;
          }
          return true;
        },
      });
      handleOpenAISSEStream(up, res, "/repo");

      up.push('data: {"choices":[{"delta":{"content":"first"},"finish_reason":null}]}\n\n');
      await new Promise((resolve) => setImmediate(resolve));
      res.emit("error", new Error("client write failed"));
      await done;
      up.emit("error", new Error("late upstream error"));
      res.emit("error", new Error("late client error"));

      expect(raw.destroy).toHaveBeenCalled();
      expect(up.destroyed).toBe(true);
      expect(raw.write).toHaveBeenCalledTimes(1);
      expect(raw.end).not.toHaveBeenCalled();
    });

    it("destroys both sides when the upstream aborts", async () => {
      const up = upstream();
      const { res, raw, done } = fakeResponse();
      handleOpenAISSEStream(up, res, "/repo");

      up.emit("aborted");
      await done;

      expect(raw.destroy).toHaveBeenCalled();
      expect(up.destroyed).toBe(true);
      expect(raw.end).not.toHaveBeenCalled();
    });

    it("destroys the client response when the upstream errors", async () => {
      const up = upstream();
      const { res, raw, done } = fakeResponse();
      handleOpenAISSEStream(up, res, "/repo");

      up.emit("error", new Error("reset"));
      await done;

      expect(raw.destroy).toHaveBeenCalled();
      expect(up.destroyed).toBe(true);
      expect(raw.end).not.toHaveBeenCalled();
    });
  });
});
