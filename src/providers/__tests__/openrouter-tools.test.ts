import { afterEach, describe, expect, it, vi } from "vitest";
import { OpenRouterProvider } from "../openrouter.js";
import type { ToolDefinition } from "../../kernel/types.js";

const tools: ToolDefinition[] = [
  {
    name: "fs_edit",
    description: "edit a file",
    inputSchema: { type: "object", properties: { path: { type: "string" } } },
  },
];

function stubSSE() {
  const fetchMock = vi.fn().mockResolvedValue(
    new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(
            new TextEncoder().encode(
              'data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
            ),
          );
          controller.close();
        },
      }),
      { status: 200 },
    ),
  );
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

describe("OpenRouter tool-call delivery", () => {
  afterEach(() => vi.unstubAllGlobals());

  const provider = new OpenRouterProvider({ apiKey: "sk-or-test" });

  it.each([
    "nvidia/nemotron-3.5-lightning:free",
    "openai/gpt-5-mini",
    "anthropic/claude-sonnet-4.5",
    "qwen/qwen3-coder:free",
    "brand-new-vendor/some-model:free",
  ])("sends the tools array for %s", (model) => {
    expect(provider.supportsTools(model)).toBe(true);
  });

  it("still refuses providers that cannot speak delta.tool_calls", () => {
    expect(provider.supportsTools("minimaxai/minimax-m2.7")).toBe(false);
  });

  it("actually posts tools for the model from the production bug report", async () => {
    const fetchMock = stubSSE();
    for await (const _ of provider.stream({
      model: "nvidia/nemotron-3.5-lightning:free",
      messages: [{ role: "user", content: "hi" }],
      tools,
    })) {
      // drain
    }
    const body = JSON.parse(String(fetchMock.mock.calls[0][1].body));
    expect(body.tools).toHaveLength(1);
    expect(body.tools[0].function.name).toBe("fs_edit");
  });
});
