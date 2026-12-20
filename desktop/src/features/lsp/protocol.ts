/**
 * LSP/JSON-RPC protocol helpers: types, error classes, Content-Length framing,
 * file URI helpers and server-result normalization. Pure functions only —
 * no transport, no process, no DOM — so every rule here is directly testable
 * with the fake server in `__tests__/fakeLspServer.ts`.
 */

// ── JSON-RPC 2.0 message shapes ────────────────────────────────────────────

export interface JsonRpcRequest {
  jsonrpc: "2.0";
  id: number;
  method: string;
  params?: unknown;
}

export interface JsonRpcNotification {
  jsonrpc: "2.0";
  method: string;
  params?: unknown;
}

export interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: number | string | null;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

export type JsonRpcMessage =
  | JsonRpcRequest
  | JsonRpcNotification
  | JsonRpcResponse;

export const JSON_RPC_REQUEST_CANCELLED = -32800;
export const JSON_RPC_METHOD_NOT_FOUND = -32601;

// ── Error types (explicit, so callers can branch honestly) ─────────────────

/** A JSON-RPC error response from the server. */
export class LspError extends Error {
  readonly code: number;
  readonly data?: unknown;

  constructor(message: string, code: number, data?: unknown) {
    super(message);
    this.name = "LspError";
    this.code = code;
    this.data = data;
  }
}

/** The request exceeded its timeout; a `$/cancelRequest` was sent. */
export class LspTimeoutError extends LspError {
  constructor(method: string, timeoutMs: number) {
    super(`LSP request ${method} timed out after ${timeoutMs}ms`, -32099);
    this.name = "LspTimeoutError";
  }
}

/** The caller aborted the request; a `$/cancelRequest` was sent. */
export class LspCancelledError extends LspError {
  constructor(method: string) {
    super(`LSP request ${method} was cancelled`, JSON_RPC_REQUEST_CANCELLED);
    this.name = "LspCancelledError";
  }
}

/** The language server is not usable (unconfigured, crashed, no host). */
export class LspUnavailableError extends Error {
  readonly code = "lsp_unavailable";
  constructor(message: string) {
    super(message);
    this.name = "LspUnavailableError";
  }
}

/** The server did not advertise the capability a feature needs. */
export class LspCapabilityError extends Error {
  constructor(feature: string, languageId: string) {
    super(
      `The configured ${languageId} language server does not support ${feature}.`,
    );
    this.name = "LspCapabilityError";
  }
}

export function isLspCancelledError(error: unknown): error is LspCancelledError {
  return error instanceof LspCancelledError;
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// ── LSP domain types ───────────────────────────────────────────────────────

export interface Position {
  line: number;
  character: number;
}

export interface Range {
  start: Position;
  end: Position;
}

export interface Location {
  uri: string;
  range: Range;
}

export interface LocationLink {
  targetUri: string;
  targetRange: Range;
  targetSelectionRange: Range;
}

export interface DocumentSymbol {
  name: string;
  detail?: string;
  kind: number;
  range: Range;
  selectionRange: Range;
  children?: DocumentSymbol[];
}

export interface SymbolInformation {
  name: string;
  kind: number;
  location: Location;
  containerName?: string;
}

/** `workspace/symbol` result entry: location may lack a range. */
export interface WorkspaceSymbolEntry {
  name: string;
  kind: number;
  location: Location | { uri: string };
  containerName?: string;
}

export interface ServerCapabilities {
  textDocumentSync?: number | { change?: number; openClose?: boolean };
  definitionProvider?: boolean | Record<string, unknown>;
  referencesProvider?: boolean | Record<string, unknown>;
  documentSymbolProvider?: boolean | Record<string, unknown>;
  workspaceSymbolProvider?: boolean | Record<string, unknown>;
  [key: string]: unknown;
}

/** A symbol flattened to one navigable row (URI + range + kind + depth). */
export interface LspSymbol {
  name: string;
  kind: number;
  detail?: string;
  containerName?: string;
  uri: string;
  range: Range;
  selectionRange: Range;
  /** 0 for top level, +1 per nesting level (document symbols only). */
  depth: number;
}

export const SYMBOL_KIND_LABELS: Record<number, string> = {
  1: "File",
  2: "Module",
  3: "Namespace",
  4: "Package",
  5: "Class",
  6: "Method",
  7: "Property",
  8: "Field",
  9: "Constructor",
  10: "Enum",
  11: "Interface",
  12: "Function",
  13: "Variable",
  14: "Constant",
  15: "String",
  16: "Number",
  17: "Boolean",
  18: "Array",
  19: "Object",
  20: "Key",
  21: "Null",
  22: "EnumMember",
  23: "Struct",
  24: "Event",
  25: "Operator",
  26: "TypeParameter",
};

export function symbolKindLabel(kind: number): string {
  return SYMBOL_KIND_LABELS[kind] ?? `Kind ${kind}`;
}

/** Capability flags can be `false`, `true` or an options object. */
export function capabilityEnabled(value: unknown): boolean {
  return value === true || (typeof value === "object" && value !== null);
}

// ── Content-Length framing (byte-accurate, UTF-8) ─────────────────────────

function utf8ByteLength(text: string): number {
  let bytes = 0;
  for (const character of text) {
    const codePoint = character.codePointAt(0) ?? 0;
    bytes +=
      codePoint <= 0x7f ? 1 : codePoint <= 0x7ff ? 2 : codePoint <= 0xffff ? 3 : 4;
  }
  return bytes;
}

/** Frame one JSON value as a base LSP message (header + body). */
export function encodeLspMessage(value: unknown): string {
  const body = JSON.stringify(value);
  return `Content-Length: ${utf8ByteLength(body)}\r\n\r\n${body}`;
}

/**
 * Incremental Content-Length parser. Works on bytes because `Content-Length`
 * counts UTF-8 octets, not UTF-16 code units; splitting a multi-byte
 * character across chunks would otherwise corrupt the frame. Malformed
 * bodies are skipped, never thrown: one bad frame must not kill the stream.
 */
export class LspMessageParser {
  private buffer = new Uint8Array(0);
  private readonly decoder = new TextDecoder();

  push(chunk: string | Uint8Array): JsonRpcMessage[] {
    const bytes =
      typeof chunk === "string" ? new TextEncoder().encode(chunk) : chunk;
    const merged = new Uint8Array(this.buffer.length + bytes.length);
    merged.set(this.buffer, 0);
    merged.set(bytes, this.buffer.length);
    this.buffer = merged;

    const messages: JsonRpcMessage[] = [];
    for (;;) {
      const headerEnd = findHeaderEnd(this.buffer);
      if (headerEnd < 0) break;
      const header = this.decoder.decode(this.buffer.subarray(0, headerEnd));
      const match = /Content-Length:\s*(\d+)/i.exec(header);
      const bodyStart = headerEnd + 4;
      if (!match) {
        // No valid header: drop through to the next frame boundary.
        this.buffer = this.buffer.subarray(bodyStart);
        continue;
      }
      const contentLength = Number.parseInt(match[1] ?? "0", 10);
      if (this.buffer.length < bodyStart + contentLength) break;
      const body = this.decoder.decode(
        this.buffer.subarray(bodyStart, bodyStart + contentLength),
      );
      this.buffer = this.buffer.subarray(bodyStart + contentLength);
      try {
        messages.push(JSON.parse(body) as JsonRpcMessage);
      } catch {
        /* Skip the malformed frame; the stream continues. */
      }
    }
    return messages;
  }
}

function findHeaderEnd(bytes: Uint8Array): number {
  // "\r\n\r\n" = 13, 10, 13, 10
  for (let index = 0; index + 3 < bytes.length; index += 1) {
    if (
      bytes[index] === 13 &&
      bytes[index + 1] === 10 &&
      bytes[index + 2] === 13 &&
      bytes[index + 3] === 10
    ) {
      return index;
    }
  }
  return -1;
}
