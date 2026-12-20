import { describe, expect, it } from "vitest";

import { LspClient } from "../client";
import { createProcessTransport } from "../processAdapter";
import {
  LspCapabilityError,
  LspError,
  type ServerCapabilities,
} from "../protocol";
import {
  DEFAULT_FAKE_CAPABILITIES,
  FakeLspServer,
  type FakeServerProcess,
} from "./fakeLspServer";

const range = {
  start: { line: 2, character: 4 },
  end: { line: 2, character: 9 },
};

async function connect(
  server: FakeLspServer,
  workspaceRoot = "/repo/ws",
): Promise<{ client: LspClient; process: FakeServerProcess }> {
  const process = (await server.spawn({
    command: "fake-lsp",
    args: ["--stdio"],
    cwd: workspaceRoot,
  })) as FakeServerProcess;
  const client = new LspClient(createProcessTransport(process), {
    workspaceRoot,
    requestTimeoutMs: 5_000,
  });
  await client.initialize();
  return { client, process };
}

describe("LspClient handshake", () => {
  it("sends initialize with workspace root and capabilities, then initialized", async () => {
    const server = new FakeLspServer();
    const { client, process } = await connect(server);

    const initialize = process.requests.find(
      (request) => request.method === "initialize",
    );
    expect(initialize?.params).toMatchObject({
      rootUri: "file:///repo/ws",
      rootPath: "/repo/ws",
      clientInfo: { name: "dirgha-desktop" },
    });
    expect(
      (initialize?.params as { capabilities: unknown }).capabilities,
    ).toMatchObject({
      textDocument: {
        definition: { linkSupport: true },
        documentSymbol: { hierarchicalDocumentSymbolSupport: true },
      },
      workspace: { symbol: {} },
    });
    expect(client.serverCapabilities).toMatchObject(
      DEFAULT_FAKE_CAPABILITIES,
    );
    expect(
      process.notifications.some(
        (notification) => notification.method === "initialized",
      ),
    ).toBe(true);
    await client.shutdown();
  });
});

describe("LspClient document lifecycle", () => {
  it("sends didOpen, versioned didChange and didClose", async () => {
    const server = new FakeLspServer();
    const { client, process } = await connect(server);

    client.didOpen("src/main.ts", "typescript", "const a = 1;");
    client.didChange("src/main.ts", "const a = 2;");
    client.didClose("src/main.ts");

    const open = process.notifications.find(
      (notification) => notification.method === "textDocument/didOpen",
    );
    expect(open?.params).toEqual({
      textDocument: {
        uri: "file:///repo/ws/src/main.ts",
        languageId: "typescript",
        version: 1,
        text: "const a = 1;",
      },
    });
    const change = process.notifications.find(
      (notification) => notification.method === "textDocument/didChange",
    );
    expect(change?.params).toEqual({
      textDocument: {
        uri: "file:///repo/ws/src/main.ts",
        version: 2,
      },
      contentChanges: [{ text: "const a = 2;" }],
    });
    const close = process.notifications.find(
      (notification) => notification.method === "textDocument/didClose",
    );
    expect(close?.params).toEqual({
      textDocument: { uri: "file:///repo/ws/src/main.ts" },
    });
    await client.shutdown();
  });
});

describe("LspClient navigation requests", () => {
  it("normalizes a definition LocationLink and sends the open URI", async () => {
    const server = new FakeLspServer({
      handlers: {
        "textDocument/definition": () => ({
          targetUri: "file:///repo/ws/src/lib.ts",
          targetRange: range,
          targetSelectionRange: range,
        }),
      },
    });
    const { client, process } = await connect(server);
    client.didOpen("src/main.ts", "typescript", "a");

    const locations = await client.definition("src/main.ts", {
      line: 2,
      character: 5,
    });
    expect(locations).toEqual([
      { uri: "file:///repo/ws/src/lib.ts", range },
    ]);
    const request = process.requests.find(
      (candidate) => candidate.method === "textDocument/definition",
    );
    expect(request?.params).toEqual({
      textDocument: { uri: "file:///repo/ws/src/main.ts" },
      position: { line: 2, character: 5 },
    });
    await client.shutdown();
  });

  it("requests references with includeDeclaration context", async () => {
    const server = new FakeLspServer({
      handlers: {
        "textDocument/references": () => [
          { uri: "file:///repo/ws/src/a.ts", range },
        ],
      },
    });
    const { client, process } = await connect(server);
    client.didOpen("src/a.ts", "typescript", "a");

    const locations = await client.references(
      "src/a.ts",
      { line: 0, character: 0 },
      { includeDeclaration: false },
    );
    expect(locations).toHaveLength(1);
    const request = process.requests.find(
      (candidate) => candidate.method === "textDocument/references",
    );
    expect(request?.params).toMatchObject({
      context: { includeDeclaration: false },
    });
    await client.shutdown();
  });

  it("normalizes hierarchical document symbols and workspace symbols", async () => {
    const server = new FakeLspServer({
      handlers: {
        "textDocument/documentSymbol": () => [
          {
            name: "Outer",
            kind: 5,
            range,
            selectionRange: range,
            children: [
              { name: "method", kind: 6, range, selectionRange: range },
            ],
          },
        ],
        "workspace/symbol": () => [
          {
            name: "Shared",
            kind: 12,
            location: { uri: "file:///repo/ws/src/shared.ts", range },
          },
        ],
      },
    });
    const { client, process } = await connect(server);
    client.didOpen("src/a.ts", "typescript", "a");

    const documentSymbols = await client.documentSymbols("src/a.ts");
    expect(documentSymbols.map((symbol) => [symbol.name, symbol.depth])).toEqual([
      ["Outer", 0],
      ["method", 1],
    ]);
    const workspaceSymbols = await client.workspaceSymbols("Sh");
    expect(workspaceSymbols).toHaveLength(1);
    expect(workspaceSymbols[0]?.uri).toBe("file:///repo/ws/src/shared.ts");
    const request = process.requests.find(
      (candidate) => candidate.method === "workspace/symbol",
    );
    expect(request?.params).toEqual({ query: "Sh" });
    await client.shutdown();
  });

  it("refuses features the server did not advertise", async () => {
    const capabilities: ServerCapabilities = {
      textDocumentSync: 1,
      referencesProvider: true,
    };
    const server = new FakeLspServer({ capabilities });
    const { client } = await connect(server);
    client.didOpen("src/a.ts", "typescript", "a");

    await expect(
      client.definition("src/a.ts", { line: 0, character: 0 }),
    ).rejects.toBeInstanceOf(LspCapabilityError);
    await expect(client.documentSymbols("src/a.ts")).rejects.toBeInstanceOf(
      LspCapabilityError,
    );
    await client.shutdown();
  });

  it("surfaces server error responses as LspError", async () => {
    const server = new FakeLspServer({
      handlers: {
        "textDocument/definition": () => {
          throw new Error("index not ready");
        },
      },
    });
    const { client } = await connect(server);
    client.didOpen("src/a.ts", "typescript", "a");
    await expect(
      client.definition("src/a.ts", { line: 0, character: 0 }),
    ).rejects.toBeInstanceOf(LspError);
    await client.shutdown();
  });

  it("shutdown sends shutdown then exit", async () => {
    const server = new FakeLspServer();
    const { client, process } = await connect(server);
    await client.shutdown();
    expect(
      process.requests.some((request) => request.method === "shutdown"),
    ).toBe(true);
    expect(
      process.notifications.some((notification) => notification.method === "exit"),
    ).toBe(true);
  });
});
