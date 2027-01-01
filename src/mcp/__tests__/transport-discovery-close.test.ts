/* Licensed under the Apache License, Version 2.0. */
import { describe, expect, it, vi } from "vitest";
import { HttpTransport, StdioTransport } from "../transport.js";

function pendingHttpFixture() {
  let dnsLookups = 0;
  let tokenRequests = 0;
  const transport = new HttpTransport({
    url: "https://example.com/mcp",
    timeoutMs: 10_000,
    bearerProvider: () => {
      tokenRequests += 1;
      return new Promise<string>(() => {});
    },
    lookupFn: () => {
      dnsLookups += 1;
      throw new Error("No DNS or network may follow closure");
    },
  });
  return { transport, lookups: () => dnsLookups, tokenRequests: () => tokenRequests };
}

describe("HTTP discovery pre-fetch cancellation", () => {
  it("does not resolve DNS or issue a request after close during token resolution", async () => {
    const fixture = pendingHttpFixture();
    const request = fixture.transport.send({ jsonrpc: "2.0", id: 1, method: "initialize" });
    await Promise.resolve();
    expect(fixture.tokenRequests()).toBe(1);
    await fixture.transport.close();
    await expect(request).rejects.toMatchObject({ code: "transport-error" });
    expect(fixture.lookups()).toBe(0);
  });

  it("cancels every concurrent pre-fetch operation on transport close", async () => {
    const fixture = pendingHttpFixture();
    const requests = [
      fixture.transport.send({ jsonrpc: "2.0", id: 1, method: "initialize" }),
      fixture.transport.send({ jsonrpc: "2.0", id: 2, method: "initialize" }),
    ];
    await Promise.resolve();
    expect(fixture.tokenRequests()).toBe(2);
    await fixture.transport.close();
    for (const request of requests) {
      await expect(request).rejects.toMatchObject({ code: "transport-error" });
    }
    expect(fixture.lookups()).toBe(0);
  });

  it("includes an unresolved token provider in the HTTP deadline", async () => {
    const fixture = pendingHttpFixture();
    const request = fixture.transport.send(
      { jsonrpc: "2.0", id: 1, method: "initialize" },
      20,
    );
    await expect(request).rejects.toMatchObject({
      code: "transport-error",
      message: expect.stringContaining("20ms"),
    });
    expect(fixture.lookups()).toBe(0);
    await fixture.transport.close();
  });
});

describe("bounded discovery child cleanup", () => {
  it("forces a child that ignores SIGTERM to exit within the shutdown bound", async () => {
    const diagnostics = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const transport = new StdioTransport({
      command: process.execPath,
      args: ["-e", "process.on('SIGTERM', () => process.stderr.write('ignored-termination\\n'));setTimeout(() => process.stderr.write('ready\\n'), 0);setInterval(() => {}, 1000)"],
      shutdownTimeoutMs: 25,
    });
    try {
      await vi.waitFor(() => expect(diagnostics.mock.calls.flat().join("")).toContain("ready"));
      const started = Date.now();
      await transport.close();
      expect(Date.now() - started).toBeLessThan(2_000);
      await vi.waitFor(() => expect(diagnostics.mock.calls.flat().join("")).toContain("ignored-termination"));
    } finally {
      await transport.close();
      diagnostics.mockRestore();
    }
  });

  it("keeps a child usable when the diagnostic stderr sink throws", async () => {
    const diagnostics = vi.spyOn(process.stderr, "write").mockImplementation(() => { throw new Error("stderr unavailable"); });
    const transport = new StdioTransport({
      command: process.execPath,
      args: ["-e", "process.stderr.write('diagnostic');process.stdout.write(JSON.stringify({jsonrpc:'2.0',method:'notifications/progress'})+'\\n');setInterval(() => {}, 1000)"],
    });
    const message = vi.fn();
    transport.onMessage(message);
    try {
      await transport.send({ jsonrpc: "2.0", id: 1, method: "ping" });
      await vi.waitFor(() => expect(message).toHaveBeenCalledWith({ jsonrpc: "2.0", method: "notifications/progress" }));
    } finally {
      await transport.close();
      diagnostics.mockRestore();
    }
  });

  it("preserves UTF-8 characters when the child splits their bytes across chunks", async () => {
    const transport = new StdioTransport({
      command: process.execPath,
      args: ["-e", "(async()=>{for(const byte of Buffer.from(JSON.stringify({jsonrpc:'2.0',method:'notifications/progress',params:{label:'逐バイト'}})+'\\n')){process.stdout.write(Buffer.from([byte]));await new Promise(resolve=>setImmediate(resolve))}setInterval(()=>{},1000)})()"],
    });
    const message = vi.fn();
    transport.onMessage(message);
    try {
      await vi.waitFor(() => expect(message).toHaveBeenCalledWith({
        jsonrpc: "2.0", method: "notifications/progress", params: { label: "逐バイト" },
      }));
    } finally {
      await transport.close();
    }
  });
});
