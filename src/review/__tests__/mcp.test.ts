import { describe, expect, it } from "vitest";
import {
  REVIEW_MCP_PROTOCOL_VERSION,
  REVIEW_MCP_SERVER_NAME,
  REVIEW_MCP_TOOLS,
  handleReviewMcpRequest,
  type ReviewMcpDeps,
} from "../mcp.js";

const deps: ReviewMcpDeps = {
  listReviews: (pr) => [{ id: `rev-${pr}-1`, verdict: "approve" }],
  getReview: (pr, id) =>
    id === `rev-${pr}-1` ? { id, pr, verdict: "approve" } : undefined,
};

function parseToolResult(response: unknown): { payload: unknown; isError: boolean } {
  const result = (response as { result: { content: Array<{ text: string }>; isError: boolean } }).result;
  return { payload: JSON.parse(result.content[0]!.text), isError: result.isError };
}

describe("read-only review MCP adapter", () => {
  it("initializes and lists only read-only tools", async () => {
    const init = await handleReviewMcpRequest(
      { jsonrpc: "2.0", id: 1, method: "initialize", params: {} },
      deps,
    );
    expect((init as { result: { serverInfo: { name: string } } }).result.serverInfo.name).toBe(
      REVIEW_MCP_SERVER_NAME,
    );
    expect((init as { result: { protocolVersion: string } }).result.protocolVersion).toBe(
      REVIEW_MCP_PROTOCOL_VERSION,
    );

    const list = await handleReviewMcpRequest({ jsonrpc: "2.0", id: 2, method: "tools/list" }, deps);
    const tools = (list as { result: { tools: Array<{ name: string }> } }).result.tools;
    expect(tools.map((t) => t.name)).toEqual(REVIEW_MCP_TOOLS.map((t) => t.name));
    expect(tools.every((t) => t.name.startsWith("pull_request_review."))).toBe(true);
  });

  it("serves list, get and route through tools/call", async () => {
    const list = await handleReviewMcpRequest(
      {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "pull_request_review.list", arguments: { pr: 7 } },
      },
      deps,
    );
    const listed = parseToolResult(list);
    expect(listed.isError).toBe(false);
    expect(listed.payload).toMatchObject({ pr: 7, reviews: [{ id: "rev-7-1" }] });

    const got = await handleReviewMcpRequest(
      {
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "pull_request_review.get", arguments: { pr: 7, id: "rev-7-1" } },
      },
      deps,
    );
    expect(parseToolResult(got).payload).toMatchObject({ pr: 7, review: { verdict: "approve" } });

    const missing = await handleReviewMcpRequest(
      {
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: { name: "pull_request_review.get", arguments: { pr: 7, id: "rev-7-999" } },
      },
      deps,
    );
    expect(parseToolResult(missing).isError).toBe(true);

    const routed = await handleReviewMcpRequest(
      {
        jsonrpc: "2.0",
        id: 6,
        method: "tools/call",
        params: {
          name: "pull_request_review.route",
          arguments: { pr: 7, files: ["src/safety/classifier.ts"], author: "alice" },
        },
      },
      deps,
    );
    const routing = parseToolResult(routed);
    expect(routing.isError).toBe(false);
    expect((routing.payload as { routing: { required: string[] } }).routing.required).toEqual([
      "security-owner",
    ]);
  });

  it("refuses write-shaped and unknown tools without touching the deps", async () => {
    for (const name of [
      "pull_request_review.merge",
      "pull_request_review.post",
      "pull_request_review.comment",
      "pull_request_review.approve",
      "unknown.tool",
    ]) {
      const response = await handleReviewMcpRequest(
        {
          jsonrpc: "2.0",
          id: 7,
          method: "tools/call",
          params: { name, arguments: { pr: 7 } },
        },
        deps,
      );
      const result = parseToolResult(response);
      expect(result.isError).toBe(true);
      expect((result.payload as { refused: boolean }).refused).toBe(true);
    }
  });

  it("validates arguments, unknown methods and notifications", async () => {
    const badPr = await handleReviewMcpRequest(
      {
        jsonrpc: "2.0",
        id: 8,
        method: "tools/call",
        params: { name: "pull_request_review.list", arguments: { pr: "7" } },
      },
      deps,
    );
    expect(parseToolResult(badPr).isError).toBe(true);

    const badRoute = await handleReviewMcpRequest(
      {
        jsonrpc: "2.0",
        id: 9,
        method: "tools/call",
        params: { name: "pull_request_review.route", arguments: { pr: 7, files: [] } },
      },
      deps,
    );
    expect(parseToolResult(badRoute).isError).toBe(true);

    const unknown = await handleReviewMcpRequest(
      { jsonrpc: "2.0", id: 10, method: "resources/read" },
      deps,
    );
    expect((unknown as { error: { code: number } }).error.code).toBe(-32601);

    const notification = await handleReviewMcpRequest(
      { jsonrpc: "2.0", method: "notifications/initialized" },
      deps,
    );
    expect(notification).toBeUndefined();
  });
});
