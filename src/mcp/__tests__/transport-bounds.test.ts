import { describe, expect, it } from "vitest";
import { Readable } from "node:stream";

import { HttpTransport, StdioTransport } from "../transport.js";
import type { StreamConnectorFn } from "../../utils/safe-fetch.js";

function connector(status: number, body: string, contentType: string): StreamConnectorFn {
  return async () => ({
    status,
    headers: { "content-type": contentType },
    stream: Readable.from([Buffer.from(body)]),
  });
}

describe("MCP transport stream bounds", () => {
  it("kills a stdio child that streams a line with no end", async () => {
    let closed = false;
    const transport = new StdioTransport({
      command: process.execPath,
      args: ["-e", "process.stdout.write('x'.repeat(4096)); setInterval(() => {}, 1000);"],
      maxLineBytes: 1024,
    });
    transport.onClose(() => {
      closed = true;
    });
    const deadline = Date.now() + 5000;
    while (!closed && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    expect(closed).toBe(true);
    await transport.close();
  });

  it("refuses an oversized JSON response body without echoing it", async () => {
    const body = JSON.stringify({ jsonrpc: "2.0", id: 1, result: "y".repeat(4096) });
    const transport = new HttpTransport({
      url: "http://127.0.0.1:9999/mcp",
      streamConnector: connector(200, body, "application/json"),
      maxResponseBytes: 1024,
    });
    await expect(transport.send({ jsonrpc: "2.0", id: 1, method: "ping" })).rejects.toThrow(
      /size limit/,
    );
    await expect(transport.send({ jsonrpc: "2.0", id: 1, method: "ping" })).rejects.not.toThrow(
      /yyyy/,
    );
  });

  it("refuses an oversized SSE stream", async () => {
    const body = `data: ${"z".repeat(4096)}\n\n`;
    const transport = new HttpTransport({
      url: "http://127.0.0.1:9999/mcp",
      streamConnector: connector(200, body, "text/event-stream"),
      maxResponseBytes: 1024,
    });
    await expect(transport.send({ jsonrpc: "2.0", id: 1, method: "ping" })).rejects.toThrow(
      /size limit/,
    );
  });
});
