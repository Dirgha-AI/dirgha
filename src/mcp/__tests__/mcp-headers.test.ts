/**
 * M-02: remote MCP servers accept an arbitrary `headers` map (X-API-Key,
 * X-Project, …) in addition to the Authorization bearer token.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { normalizeMcpServerEntry } from "../mcp-config.js";
import { resolveConfiguredMcpSpecs } from "../../cli/headless-mcp.js";
import { DEFAULT_CONFIG } from "../../cli/config.js";

describe("MCP remote headers (M-02)", () => {
  it("keeps an arbitrary headers map on an http server entry", () => {
    const entry = normalizeMcpServerEntry({
      url: "https://mcp.example.com/v1",
      headers: { "X-API-Key": "k", "X-Project": "p", Bad: 5 },
    });
    expect(entry?.headers).toEqual({ "X-API-Key": "k", "X-Project": "p" });
  });

  it("still derives a bearerToken from Authorization and lets bearerToken win", () => {
    const fromAuth = normalizeMcpServerEntry({
      url: "https://mcp.example.com/v1",
      headers: { Authorization: "Bearer tok-1" },
    });
    expect(fromAuth?.bearerToken).toBe("tok-1");
    expect(fromAuth?.headers).toEqual({ Authorization: "Bearer tok-1" });

    const explicit = normalizeMcpServerEntry({
      url: "https://mcp.example.com/v1",
      bearerToken: "tok-2",
      headers: { Authorization: "Bearer tok-1" },
    });
    expect(explicit?.bearerToken).toBe("tok-2");
  });

  it("passes headers through to the headless MCP server spec", async () => {
    const dir = join(homedir(), ".dirgha");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "mcp.json"),
      JSON.stringify({
        remote: {
          type: "http",
          url: "https://mcp.example.com/v1",
          headers: { "X-API-Key": "k" },
        },
      }),
      "utf8",
    );
    const { specs } = await resolveConfiguredMcpSpecs({
      cwd: homedir(),
      config: structuredClone(DEFAULT_CONFIG),
    });
    expect(specs.remote).toMatchObject({
      url: "https://mcp.example.com/v1",
      headers: { "X-API-Key": "k" },
    });
  });
});
