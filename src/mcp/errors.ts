/* Licensed under the Apache License, Version 2.0. */

/** One bounded, machine-readable MCP client/transport failure. */
export class McpError extends Error {
  override readonly name = "McpError";

  constructor(
    message: string,
    readonly code: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
  }

  static from(error: unknown, message: string, code: string): McpError {
    if (error instanceof McpError) return error;
    return new McpError(message, code, { cause: error });
  }
}
