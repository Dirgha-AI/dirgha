import { describe, expect, it } from "vitest";
import * as React from "react";
import { render } from "ink";
import { ToolBox } from "../ToolBox.js";
import { ToolGroup, type ToolItem } from "../ToolGroup.js";
import { CaptureStream, FakeStdin, settle, stripAnsi } from "./fake-terminal.js";

async function mount(node: React.ReactElement): Promise<{ frame: () => string; cleanup: () => Promise<void> }> {
  const stdout = new CaptureStream();
  const ink = render(node, {
    stdout: stdout as unknown as NodeJS.WriteStream,
    stdin: new FakeStdin() as unknown as NodeJS.ReadStream,
    exitOnCtrlC: false,
    patchConsole: false,
    debug: true,
  });
  await settle();
  return {
    frame: () => stripAnsi(stdout.frames.at(-1) ?? ""),
    cleanup: async () => {
      ink.unmount();
      await settle(10);
    },
  };
}

const tool: ToolItem = {
  id: "mcp-call-1",
  name: "shop_lookup_price",
  status: "done",
  argSummary: "sku=ABC",
  outputPreview: "$10",
  startedAt: Date.now(),
  durationMs: 7,
};

describe("MCP tool captions", () => {
  it("keeps the MCP server and tool name in committed transcript boxes", async () => {
    const m = await mount(
      React.createElement(ToolBox, {
        name: tool.name,
        status: tool.status,
        argSummary: tool.argSummary,
        outputPreview: tool.outputPreview,
        startedAt: tool.startedAt,
        durationMs: tool.durationMs,
      }),
    );
    try {
      expect(m.frame()).toContain("shop_lookup_price");
      expect(m.frame()).not.toContain("shop lookup price");
    } finally {
      await m.cleanup();
    }
  });

  it("keeps the MCP server and tool name in grouped transcript rows", async () => {
    const m = await mount(React.createElement(ToolGroup, { tools: [tool] }));
    try {
      expect(m.frame()).toContain("shop_lookup_price");
      expect(m.frame()).not.toContain("shop lookup price");
    } finally {
      await m.cleanup();
    }
  });

  it("keeps friendly labels for built-in tools", async () => {
    const m = await mount(
      React.createElement(ToolGroup, {
        tools: [{ ...tool, id: "builtin-1", name: "fs_read", argSummary: "README.md", outputPreview: "hello" }],
      }),
    );
    try {
      expect(m.frame()).toContain("Read");
      expect(m.frame()).not.toContain("fs read");
    } finally {
      await m.cleanup();
    }
  });
});
