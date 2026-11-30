/**
 * Typed failures for the MCP client.
 *
 * Every one of these carries a code the console can branch on, so a dead server
 * reads as "server exited", never as a generic 500 or, worse, as a hang.
 */

export type McpErrorCode =
  | "mcp_not_started"
  | "mcp_start_failed"
  | "mcp_connect_timeout"
  | "mcp_request_timeout"
  | "mcp_server_exited"
  | "mcp_protocol_error"
  | "mcp_rpc_error"
  | "mcp_shutdown"
  | "mcp_tool_error";

export class McpError extends Error {
  readonly code: McpErrorCode;
  readonly details?: unknown;

  constructor(code: McpErrorCode, message: string, details?: unknown) {
    super(message);
    this.name = "McpError";
    this.code = code;
    this.details = details;
  }
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
