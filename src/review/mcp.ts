/**
 * Read-only review MCP adapter (W1-06 slice).
 *
 * Exposes three read-only review tools over a plain JSON-RPC 2.0 request
 * handler (`initialize`, `tools/list`, `tools/call`):
 *
 *   pull_request_review.list    { pr }            list review records for a PR
 *   pull_request_review.get     { pr, id }        read one review record
 *   pull_request_review.route   { pr, files, author? }  deterministic routing
 *
 * Every write-shaped tool name (`merge`, `post`, `comment`, `approve`,
 * `update`, `delete`) and every unknown tool is refused with an error result;
 * this adapter never posts, merges or mutates repository state. All data comes
 * from injected read-only dependencies, so tests run offline.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { routePullRequest, DEFAULT_ROUTING_RULES, type RoutingRule } from "../pr/routing.js";

export const REVIEW_MCP_SERVER_NAME = "dirgha-review-mcp";
export const REVIEW_MCP_SERVER_VERSION = "0.1.0";
export const REVIEW_MCP_PROTOCOL_VERSION = "2025-06-18";

export interface ReviewMcpDeps {
  listReviews(pr: number): unknown[] | Promise<unknown[]>;
  getReview(pr: number, id: string): unknown | undefined | Promise<unknown | undefined>;
  rules?: readonly RoutingRule[];
}

export const REVIEW_MCP_TOOLS = [
  {
    name: "pull_request_review.list",
    description: "List stored review records for a pull request (read-only).",
    inputSchema: {
      type: "object",
      properties: { pr: { type: "number", description: "Pull request number" } },
      required: ["pr"],
      additionalProperties: false,
    },
  },
  {
    name: "pull_request_review.get",
    description: "Read one stored review record for a pull request (read-only).",
    inputSchema: {
      type: "object",
      properties: {
        pr: { type: "number" },
        id: { type: "string" },
      },
      required: ["pr", "id"],
      additionalProperties: false,
    },
  },
  {
    name: "pull_request_review.route",
    description: "Deterministically route changed files to reviewers (read-only).",
    inputSchema: {
      type: "object",
      properties: {
        pr: { type: "number" },
        files: { type: "array", items: { type: "string" } },
        author: { type: "string" },
      },
      required: ["pr", "files"],
      additionalProperties: false,
    },
  },
] as const;

export interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: string | number | null;
  method: string;
  params?: unknown;
}

export type JsonRpcResponse =
  | { jsonrpc: "2.0"; id: string | number | null; result: unknown }
  | { jsonrpc: "2.0"; id: string | number | null; error: { code: number; message: string } };

const READ_TOOLS = new Set<string>(REVIEW_MCP_TOOLS.map((tool) => tool.name));

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorResponse(
  id: string | number | null,
  code: number,
  message: string,
): JsonRpcResponse {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

function toolResult(data: unknown, isError = false): { content: Array<{ type: "text"; text: string }>; isError: boolean } {
  return {
    content: [{ type: "text", text: JSON.stringify(data) }],
    isError,
  };
}

function positiveInt(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) return undefined;
  return value;
}

export async function handleReviewMcpRequest(
  request: JsonRpcRequest,
  deps: ReviewMcpDeps,
): Promise<JsonRpcResponse | undefined> {
  if (!isRecord(request) || request.jsonrpc !== "2.0" || typeof request.method !== "string") {
    return errorResponse(
      (request as { id?: string | number | null })?.id ?? null,
      -32600,
      "invalid JSON-RPC request",
    );
  }
  const id = request.id ?? null;
  if (request.method.startsWith("notifications/")) return undefined;

  if (request.method === "initialize") {
    return {
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: REVIEW_MCP_PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: { name: REVIEW_MCP_SERVER_NAME, version: REVIEW_MCP_SERVER_VERSION },
      },
    };
  }
  if (request.method === "tools/list") {
    return { jsonrpc: "2.0", id, result: { tools: REVIEW_MCP_TOOLS } };
  }
  if (request.method === "tools/call") {
    const params = isRecord(request.params) ? request.params : {};
    const name = typeof params.name === "string" ? params.name : "";
    if (!READ_TOOLS.has(name)) {
      const lower = name.toLowerCase();
      const writeShaped = ["merge", "post", "comment", "approve", "update", "delete", "close", "push"].some(
        (verb) => lower.includes(verb),
      );
      return {
        jsonrpc: "2.0",
        id,
        result: toolResult(
          {
            refused: true,
            reason: writeShaped
              ? `tool "${name}" is a write-shaped tool; this adapter is read-only`
              : `unknown tool "${name}"`,
          },
          true,
        ),
      };
    }
    const args = isRecord(params.arguments) ? params.arguments : {};
    const pr = positiveInt(args.pr);
    if (pr === undefined) {
      return { jsonrpc: "2.0", id, result: toolResult({ error: "pr must be a positive integer" }, true) };
    }
    try {
      if (name === "pull_request_review.list") {
        const reviews = await deps.listReviews(pr);
        return { jsonrpc: "2.0", id, result: toolResult({ pr, reviews }) };
      }
      if (name === "pull_request_review.get") {
        if (typeof args.id !== "string" || args.id.trim() === "") {
          return { jsonrpc: "2.0", id, result: toolResult({ error: "id is required" }, true) };
        }
        const review = await deps.getReview(pr, args.id.trim());
        if (review === undefined) {
          return {
            jsonrpc: "2.0",
            id,
            result: toolResult({ error: `review ${args.id} not found for PR #${pr}` }, true),
          };
        }
        return { jsonrpc: "2.0", id, result: toolResult({ pr, review }) };
      }
      const files = Array.isArray(args.files)
        ? args.files.filter((f): f is string => typeof f === "string")
        : [];
      if (files.length === 0) {
        return { jsonrpc: "2.0", id, result: toolResult({ error: "files must be a non-empty string array" }, true) };
      }
      const routing = routePullRequest({
        files,
        rules: [...(deps.rules ?? DEFAULT_ROUTING_RULES)],
        ...(typeof args.author === "string" ? { author: args.author } : {}),
      });
      return { jsonrpc: "2.0", id, result: toolResult({ pr, routing }) };
    } catch (error) {
      return {
        jsonrpc: "2.0",
        id,
        result: toolResult(
          { error: error instanceof Error ? error.message : String(error) },
          true,
        ),
      };
    }
  }
  return errorResponse(id, -32601, `method not found: ${request.method}`);
}
