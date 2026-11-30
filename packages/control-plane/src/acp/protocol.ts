/**
 * The slice of the Agent Client Protocol this host speaks.
 *
 * Everything here is the wire format of ACP v1 as published at
 * https://agentclientprotocol.com/protocol/v1 — JSON-RPC 2.0 over stdio,
 * camelCase properties, snake_case discriminator values. Only the methods the
 * host needs are typed; unknown methods are still answered by the transport, so
 * an agent that uses a newer, optional capability gets a clean `-32601` rather
 * than a stalled session.
 */

export const ACP_PROTOCOL_VERSION = 1;

export const ACP_METHODS = {
  initialize: "initialize",
  authenticate: "authenticate",
  sessionNew: "session/new",
  sessionPrompt: "session/prompt",
  sessionCancel: "session/cancel",
  sessionUpdate: "session/update",
  requestPermission: "session/request_permission",
  fsReadTextFile: "fs/read_text_file",
  fsWriteTextFile: "fs/write_text_file",
} as const;

export interface AcpContentBlock {
  type: "text" | "image" | "resource" | "resource_link";
  text?: string;
  [key: string]: unknown;
}

export interface AcpToolCall {
  toolCallId: string;
  title?: string;
  kind?: "read" | "edit" | "execute" | "search" | "fetch" | "think" | "other";
  status?: "pending" | "in_progress" | "completed" | "failed";
  rawInput?: unknown;
  content?: unknown[];
  locations?: Array<{ path: string; line?: number }>;
  [key: string]: unknown;
}

export type AcpPermissionOptionKind =
  | "allow_once"
  | "allow_always"
  | "reject_once"
  | "reject_always";

export interface AcpPermissionOption {
  optionId: string;
  name: string;
  kind: AcpPermissionOptionKind;
}

export interface AcpPermissionRequest {
  sessionId: string;
  toolCall: AcpToolCall;
  options: AcpPermissionOption[];
}

export type AcpPermissionOutcome =
  | { outcome: "selected"; optionId: string }
  | { outcome: "cancelled" };

export interface AcpPermissionResponse {
  outcome: AcpPermissionOutcome;
}

export interface AcpSessionUpdateNotification {
  sessionId: string;
  update: {
    sessionUpdate: string;
    [key: string]: unknown;
  };
}

export interface AcpInitializeResult {
  protocolVersion: number;
  agentCapabilities?: Record<string, unknown>;
  agentInfo?: { name?: string; version?: string; title?: string };
  authMethods?: unknown[];
}

export type AcpStopReason = "end_turn" | "max_tokens" | "max_turn_requests" | "refusal" | "cancelled";

export interface AcpPromptResult {
  stopReason: AcpStopReason;
}

export const ACP_OPTIONS: AcpPermissionOption[] = [
  { optionId: "allow-once", name: "Allow once", kind: "allow_once" },
  { optionId: "reject-once", name: "Reject", kind: "reject_once" },
];

/** JSON-RPC error codes ACP uses. */
export const ACP_ERRORS = {
  parseError: -32700,
  invalidRequest: -32600,
  methodNotFound: -32601,
  invalidParams: -32602,
  internalError: -32603,
} as const;

export class AcpRpcError extends Error {
  readonly code: number;
  readonly data?: unknown;

  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.name = "AcpRpcError";
    this.code = code;
    this.data = data;
  }
}

/** A frame that is not a JSON-RPC message, or is one the host cannot route. */
export class AcpProtocolError extends Error {
  readonly frame?: string;

  constructor(message: string, frame?: string) {
    super(message);
    this.name = "AcpProtocolError";
    this.frame = frame;
  }
}

export interface JsonRpcRequest {
  jsonrpc: "2.0";
  id: number | string;
  method: string;
  params?: unknown;
}

export interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: number | string | null;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

export function isJsonRpcRequest(value: unknown): value is JsonRpcRequest {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as { jsonrpc?: unknown }).jsonrpc === "2.0" &&
    typeof (value as { method?: unknown }).method === "string" &&
    typeof (value as { id?: unknown }).id === "number"
  );
}

export function isJsonRpcResponse(value: unknown): value is JsonRpcResponse {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  if (record.jsonrpc !== "2.0" || !("id" in record)) return false;
  return "result" in record || "error" in record;
}

/** The first text block of a prompt, which is all this host forwards to the agent. */
export function promptText(blocks: AcpContentBlock[]): string {
  return blocks
    .filter((block) => block.type === "text" && typeof block.text === "string")
    .map((block) => block.text)
    .join("\n");
}
