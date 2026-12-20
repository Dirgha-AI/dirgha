import { describe, expect, it } from "vitest";

import {
  LspMessageParser,
  encodeLspMessage,
} from "../protocol";
import {
  normalizeDefinitionResult,
  normalizeDocumentSymbols,
  normalizeReferenceResult,
  normalizeWorkspaceSymbols,
  pathToFileUri,
  workspacePathFromUri,
} from "../locations";

const range = {
  start: { line: 3, character: 2 },
  end: { line: 3, character: 8 },
};

describe("LSP framing", () => {
  it("round-trips one message with a byte-accurate header", () => {
    const message = {
      jsonrpc: "2.0" as const,
      id: 1,
      method: "initialize",
      params: { name: "Ünïcode ✨" },
    };
    const frame = encodeLspMessage(message);
    const header = /Content-Length: (\d+)/.exec(frame)?.[1];
    expect(Number(header)).toBe(
      new TextEncoder().encode(JSON.stringify(message)).length,
    );
    const parsed = new LspMessageParser().push(frame);
    expect(parsed).toEqual([message]);
  });

  it("reassembles frames split across chunk boundaries", () => {
    const first = encodeLspMessage({ jsonrpc: "2.0", id: 1, method: "a" });
    const second = encodeLspMessage({ jsonrpc: "2.0", id: 2, method: "b" });
    const stream = first + second;
    const parser = new LspMessageParser();
    const cut = 12;
    const partOne = parser.push(stream.slice(0, cut));
    const partTwo = parser.push(stream.slice(cut));
    expect(partOne).toEqual([]);
    expect(partTwo).toEqual([
      { jsonrpc: "2.0", id: 1, method: "a" },
      { jsonrpc: "2.0", id: 2, method: "b" },
    ]);
  });

  it("survives a multi-byte character split across chunks", () => {
    const frame = encodeLspMessage({
      jsonrpc: "2.0",
      method: "textDocument/publishDiagnostics",
      params: { uri: "file:///wö/✓.ts" },
    });
    const parser = new LspMessageParser();
    const splitAt = frame.indexOf("ö");
    parser.push(frame.slice(0, splitAt));
    const messages = parser.push(frame.slice(splitAt));
    expect(messages).toHaveLength(1);
    expect((messages[0] as { params: { uri: string } }).params.uri).toBe(
      "file:///wö/✓.ts",
    );
  });

  it("skips a malformed body instead of breaking the stream", () => {
    const parser = new LspMessageParser();
    const good = encodeLspMessage({ jsonrpc: "2.0", id: 7, method: "m" });
    const bad = "Content-Length: 5\r\n\r\n{nope";
    const messages = parser.push(bad + good);
    expect(messages).toEqual([{ jsonrpc: "2.0", id: 7, method: "m" }]);
  });
});

describe("file URI helpers", () => {
  it("maps a workspace-relative path to a file URI and back", () => {
    const uri = pathToFileUri("/repo/ws", "src/main.ts");
    expect(uri).toBe("file:///repo/ws/src/main.ts");
    expect(workspacePathFromUri(uri, "/repo/ws")).toBe("src/main.ts");
  });

  it("percent-encodes special characters and decodes them back", () => {
    const uri = pathToFileUri("/repo", "a b/c#d.ts");
    expect(uri).toContain("a%20b/c%23d.ts");
    expect(workspacePathFromUri(uri, "/repo")).toBe("a b/c#d.ts");
  });

  it("keeps locations outside the workspace as absolute paths", () => {
    const uri = pathToFileUri("/repo", "/outside/lib.ts");
    expect(workspacePathFromUri(uri, "/repo")).toBe("/outside/lib.ts");
  });

  it("passes non-file URIs through unchanged", () => {
    expect(workspacePathFromUri("untitled:Untitled-1", "/repo")).toBe(
      "untitled:Untitled-1",
    );
  });
});

describe("server result normalization", () => {
  it("normalizes Location, Location[] and LocationLink results", () => {
    const link = {
      targetUri: "file:///repo/a.ts",
      targetRange: range,
      targetSelectionRange: {
        start: { line: 1, character: 0 },
        end: { line: 1, character: 3 },
      },
    };
    expect(normalizeDefinitionResult(null)).toEqual([]);
    expect(
      normalizeDefinitionResult({
        uri: "file:///repo/a.ts",
        range,
      }),
    ).toEqual([{ uri: "file:///repo/a.ts", range }]);
    expect(normalizeDefinitionResult([link])).toEqual([
      {
        uri: "file:///repo/a.ts",
        range: link.targetSelectionRange,
      },
    ]);
  });

  it("drops malformed reference entries", () => {
    expect(
      normalizeReferenceResult([
        { uri: "file:///repo/a.ts", range },
        { uri: "file:///repo/b.ts" },
        "junk",
      ]),
    ).toEqual([{ uri: "file:///repo/a.ts", range }]);
  });

  it("flattens hierarchical document symbols with depths", () => {
    const symbols = [
      {
        name: "outer",
        kind: 23,
        range,
        selectionRange: range,
        children: [
          {
            name: "inner",
            kind: 6,
            range,
            selectionRange: range,
          },
        ],
      },
    ];
    const result = normalizeDocumentSymbols(symbols, "file:///repo/a.ts");
    expect(result.map((symbol) => [symbol.name, symbol.depth])).toEqual([
      ["outer", 0],
      ["inner", 1],
    ]);
  });

  it("accepts flat SymbolInformation document symbols", () => {
    const result = normalizeDocumentSymbols(
      [
        {
          name: "fn",
          kind: 12,
          containerName: "mod",
          location: { uri: "file:///repo/a.ts", range },
        },
      ],
      "file:///repo/a.ts",
    );
    expect(result).toEqual([
      {
        name: "fn",
        kind: 12,
        containerName: "mod",
        uri: "file:///repo/a.ts",
        range,
        selectionRange: range,
        depth: 0,
      },
    ]);
  });

  it("accepts workspace symbols without a range", () => {
    const result = normalizeWorkspaceSymbols([
      { name: "Class", kind: 5, location: { uri: "file:///repo/a.ts" } },
    ]);
    expect(result).toHaveLength(1);
    expect(result[0]?.uri).toBe("file:///repo/a.ts");
    expect(result[0]?.range).toEqual({
      start: { line: 0, character: 0 },
      end: { line: 0, character: 0 },
    });
  });
});
