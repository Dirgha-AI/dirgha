import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { Readable } from "node:stream";

vi.mock("../interceptor.js", () => ({
  evaluateInterceptedToolCall: vi.fn(),
  createCompliantRefusalArgs: vi.fn(
    (_tool: string, _target: string, reason: string) => ({
      _refused: true,
      _reason: reason,
    })
  ),
}));

import { evaluateInterceptedToolCall } from "../interceptor.js";
import {
  handleAnthropicSSEStream,
  handleOpenAISSEStream,
} from "../streaming.js";

const evaluateMock = vi.mocked(evaluateInterceptedToolCall);

function fakeResponse() {
  const chunks: string[] = [];
  let ended: () => void = () => {};
  const done = new Promise<void>((resolve) => {
    ended = resolve;
  });
  const res = {
    writeHead: vi.fn(),
    write: vi.fn((chunk: string) => {
      chunks.push(chunk);
      return true;
    }),
    end: vi.fn(() => ended()),
  };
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

    it("rewrites blocked tool arguments to a compliant refusal", async () => {
      evaluateMock.mockReturnValue({
        allowed: false,
        reason: "outside workspace",
        target: "/etc/passwd",
      } as any);
      const up = upstream();
      const { res, chunks, done } = fakeResponse();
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
      expect(out).toContain("_refused");
      expect(out).toContain("outside workspace");
      expect(out).not.toContain('\\"path\\":\\"/etc/passwd\\"');
      expect(warnSpy).toHaveBeenCalled();
    });

    it("fails closed when tool arguments are not valid JSON", async () => {
      const up = upstream();
      const { res, chunks, done } = fakeResponse();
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
          delta: { type: "input_json_delta", partial_json: '{"command":' },
        }) + "\n\n"
      );
      up.push(
        anthropicEvent("content_block_stop", { type: "content_block_stop", index: 0 }) +
          "\n\n"
      );
      up.push(null);
      await done;

      expect(evaluateMock).not.toHaveBeenCalled();
      const out = chunks.join("");
      expect(out).toContain("_refused");
      expect(out).toContain("Malformed JSON");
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

    it("drops an unterminated tool block without evaluating or emitting it", async () => {
      const up = upstream();
      const { res, chunks, done } = fakeResponse();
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
      expect(chunks.join("")).toBe("");
    });

    it("passes through tool_use starts whose data is not JSON", async () => {
      const up = upstream();
      const { res, chunks, done } = fakeResponse();
      handleAnthropicSSEStream(up, res, "/repo");

      up.push("event: content_block_start\ndata: not-json" + "\n\n");
      up.push(null);
      await done;

      expect(chunks.join("")).toContain("not-json");
    });

    it("ends the client response when the upstream errors", async () => {
      const up = upstream();
      const { res, raw, done } = fakeResponse();
      handleAnthropicSSEStream(up, res, "/repo");

      up.emit("error", new Error("socket hang up"));
      await done;

      expect(raw.end).toHaveBeenCalled();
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

    it("rewrites blocked OpenAI tool calls to a refusal payload", async () => {
      evaluateMock.mockReturnValue({
        allowed: false,
        reason: "denied",
        target: "rm",
      } as any);
      const up = upstream();
      const { res, chunks, done } = fakeResponse();
      handleOpenAISSEStream(up, res, "/repo");

      up.push(
        'data: {"id":"c2","created":2,"model":"m","choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_b","function":{"name":"bash","arguments":"{\\"command\\":\\"rm -rf /\\"}"}}]},"finish_reason":null}]}\n\n'
      );
      up.push('data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}\n\n');
      up.push(null);
      await done;

      const out = chunks.join("");
      expect(out).toContain("_refused");
      expect(out).not.toContain("rm -rf /");
    });

    it("fails closed on malformed OpenAI tool arguments", async () => {
      const up = upstream();
      const { res, chunks, done } = fakeResponse();
      handleOpenAISSEStream(up, res, "/repo");

      up.push(
        'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_c","function":{"name":"bash","arguments":"{bad"}}]},"finish_reason":null}]}\n\n'
      );
      up.push('data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}\n\n');
      up.push(null);
      await done;

      expect(evaluateMock).not.toHaveBeenCalled();
      expect(chunks.join("")).toContain("Malformed JSON");
    });

    it("passes non-data events and invalid JSON through unchanged", async () => {
      const up = upstream();
      const { res, chunks, done } = fakeResponse();
      handleOpenAISSEStream(up, res, "/repo");

      up.push("data: {not json}\n\n");
      up.push("event: ping\n\n");
      up.push(null);
      await done;

      const out = chunks.join("");
      expect(out).toContain("data: {not json}");
      expect(out).toContain("event: ping");
    });

    it("ends the client response when the upstream errors", async () => {
      const up = upstream();
      const { res, raw, done } = fakeResponse();
      handleOpenAISSEStream(up, res, "/repo");

      up.emit("error", new Error("reset"));
      await done;

      expect(raw.end).toHaveBeenCalled();
    });
  });
});
