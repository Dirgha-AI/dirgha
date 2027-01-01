/* Licensed under the Apache License, Version 2.0. */
/** The reviewer-only MCP server: no built-in execution registry is inherited. */
import {
  handleReviewMcpRequest,
  REVIEW_MCP_PROTOCOL_VERSION,
  REVIEW_MCP_SERVER_NAME,
  REVIEW_MCP_SERVER_VERSION,
  REVIEW_MCP_TOOLS,
  type ReviewMcpDeps,
} from "../review/mcp.js";
import { serveStdioMcpServer, type McpServerTool } from "./server.js";
import type { McpToolCallResult } from "./client.js";

export interface ServeReviewMcpOptions {
  deps: ReviewMcpDeps;
  input?: NodeJS.ReadableStream;
  output?: NodeJS.WritableStream;
  version?: string;
}

function invalidArguments(message: string): McpToolCallResult {
  return { content: [{ type: "text", text: JSON.stringify({ error: message }) }], isError: true };
}

/** Enforce the advertised schemas rather than trusting arbitrary stdio params. */
function validateReviewArguments(name: string, args: unknown): string | undefined {
  if (typeof args !== "object" || args === null || Array.isArray(args)) {
    return "Tool arguments must be an object";
  }
  const input = args as Record<string, unknown>;
  const argumentsSchema = REVIEW_MCP_TOOLS.find((tool) => tool.name === name)?.inputSchema;
  if (!argumentsSchema) return "Unknown review tool";
  if (Object.keys(input).some((key) => !Object.hasOwn(argumentsSchema.properties, key))) {
    return "Tool arguments contain unsupported properties";
  }
  if (typeof input.pr !== "number" || !Number.isSafeInteger(input.pr) || input.pr < 1) {
    return "pr must be a positive integer";
  }
  if (name === "pull_request_review.get") {
    if (typeof input.id !== "string" || input.id.trim().length === 0 || input.id.length > 512) {
      return "id must be a non-empty string of at most 512 characters";
    }
  }
  if (name === "pull_request_review.route") {
    if (!Array.isArray(input.files) || input.files.length === 0 || input.files.length > 10_000
      || input.files.some((file) => typeof file !== "string" || file.length === 0 || file.length > 4096)) {
      return "files must be an array of 1..10000 nonempty paths, each at most 4096 characters";
    }
    if (input.author !== undefined
      && (typeof input.author !== "string" || input.author.length > 1024)) {
      return "author must be a string of at most 1024 characters";
    }
  }
  return undefined;
}

function isReviewToolResult(value: unknown): value is McpToolCallResult {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const result = value as { content?: unknown; isError?: unknown };
  return Array.isArray(result.content)
    && result.content.every((item: unknown) => {
      if (typeof item !== "object" || item === null || Array.isArray(item)) return false;
      const part = item as { type?: unknown; text?: unknown };
      return typeof part.type === "string"
        && (part.text === undefined || typeof part.text === "string");
    }) && (result.isError === undefined || typeof result.isError === "boolean");
}

/** Serve exactly the declared reviewer read/list/route tools over stdio. */
export function serveReviewMcp(options: ServeReviewMcpOptions) {
  const tools: McpServerTool[] = REVIEW_MCP_TOOLS.map((tool) => ({
    name: tool.name,
    description: tool.description,
    inputSchema: tool.inputSchema,
    handler: async (args: unknown): Promise<McpToolCallResult> => {
      const invalid = validateReviewArguments(tool.name, args);
      if (invalid !== undefined) return invalidArguments(invalid);
      const response = await handleReviewMcpRequest({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: tool.name, arguments: args },
      }, options.deps);
      // A refusal remains isError. Never synthesize success for a malformed
      // or rejected response from the validated reviewer adapter.
      if (response && "result" in response && isReviewToolResult(response.result)) return response.result;
      return {
        content: [{ type: "text", text: JSON.stringify({ error: { message: "Invalid reviewer adapter response" } }) }],
        isError: true,
      };
    },
  }));
  return serveStdioMcpServer({
    serverInfo: { name: REVIEW_MCP_SERVER_NAME, version: options.version ?? REVIEW_MCP_SERVER_VERSION },
    protocolVersion: REVIEW_MCP_PROTOCOL_VERSION,
    tools,
    authorizeTool: (name) => tools.some((tool) => tool.name === name),
    ...(options.input ? { input: options.input } : {}),
    ...(options.output ? { output: options.output } : {}),
  });
}
