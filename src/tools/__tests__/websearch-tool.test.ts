/**
 * websearch: the built-in web search tool (Hermes parity CL-T1).
 *
 * A loopback HTTP server returns a DuckDuckGo-shaped HTML page and the tool is
 * pointed at it with DIRGHA_WEBSEARCH_ENDPOINT; the SSRF guard needs
 * DIRGHA_ALLOW_PRIVATE_FETCH=1 for loopback.
 */

import { afterEach, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { ToolContext } from "../registry.js";
import { builtInTools } from "../index.js";
import { parseSearchResults, webSearchTool } from "../websearch.js";

const RESULTS_HTML = `
<div class="result">
  <a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Falpha&amp;rut=x">Alpha &amp; Co</a>
  <a class="result__snippet" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Falpha">First <b>alpha</b> snippet</a>
</div>
<div class="result">
  <a rel="nofollow" class="result__a" href="https://example.org/beta">Beta title</a>
  <td class="result__snippet">Second beta snippet</td>
</div>
<div class="result">
  <a rel="nofollow" class="result__a" href="https://example.net/gamma">Gamma title</a>
  <div class="result__snippet">Third gamma snippet</div>
</div>
`;

function context(extraEnv: Record<string, string> = {}): ToolContext {
  return {
    cwd: process.cwd(),
    env: extraEnv,
    sessionId: "test",
    signal: new AbortController().signal,
    sandbox: null,
    sandboxMode: "off",
  };
}

const servers: Server[] = [];

function startServer(handler: (url: string) => { status: number; body?: string }): Promise<string> {
  return new Promise((resolve) => {
    const server = createServer((req, res) => {
      const out = handler(req.url ?? "/");
      res.writeHead(out.status, { "content-type": "text/html" });
      res.end(out.body ?? "");
    });
    servers.push(server);
    server.listen(0, "127.0.0.1", () => {
      const port = (server.address() as AddressInfo).port;
      resolve(`http://127.0.0.1:${port}/html/`);
    });
  });
}

afterEach(async () => {
  delete process.env.DIRGHA_ALLOW_PRIVATE_FETCH;
  await Promise.all(
    servers.splice(0).map(
      (server) => new Promise<void>((resolve) => server.close(() => resolve())),
    ),
  );
});

describe("websearch tool", () => {
  it("is registered in the built-in tool set", () => {
    expect(builtInTools.map((tool) => tool.name)).toContain("websearch");
    expect(webSearchTool.name).toBe("websearch");
  });

  it("parses titles, urls and snippets from a result page", () => {
    const rows = parseSearchResults(RESULTS_HTML, 5);
    expect(rows).toEqual([
      { title: "Alpha & Co", url: "https://example.com/alpha", snippet: "First alpha snippet" },
      { title: "Beta title", url: "https://example.org/beta", snippet: "Second beta snippet" },
      { title: "Gamma title", url: "https://example.net/gamma", snippet: "Third gamma snippet" },
    ]);
  });

  it("returns numbered results from the search endpoint and honours limit", async () => {
    const endpoint = await startServer(() => ({ status: 200, body: RESULTS_HTML }));
    process.env.DIRGHA_ALLOW_PRIVATE_FETCH = "1";
    const result = await webSearchTool.execute({ query: "alpha", limit: 2 }, context({ DIRGHA_WEBSEARCH_ENDPOINT: endpoint }));
    expect(result.isError).toBe(false);
    const text = String(result.content);
    expect(text).toContain("1. Alpha & Co");
    expect(text).toContain("https://example.com/alpha");
    expect(text).toContain("2. Beta title");
    expect(text).not.toContain("Gamma title");
  });

  it("refuses loopback by default and rejects an empty query", async () => {
    const endpoint = await startServer(() => ({ status: 200, body: RESULTS_HTML }));
    const blocked = await webSearchTool.execute({ query: "alpha" }, context({ DIRGHA_WEBSEARCH_ENDPOINT: endpoint }));
    expect(blocked.isError).toBe(true);
    expect(String(blocked.content)).toMatch(/SSRF|loopback/i);
    const empty = await webSearchTool.execute({ query: "  " }, context());
    expect(empty.isError).toBe(true);
  });
});
