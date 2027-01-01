/** In-memory MCP transport for offline tests: scripted replies + push injection. */

import type { Transport } from "../transport.js";

export interface JsonRpcMessage {
  jsonrpc: "2.0";
  id?: number;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { code: number; message: string };
}

export class ScriptedTransport implements Transport {
  sent: JsonRpcMessage[] = [];
  private messageHandler?: (msg: unknown) => void;
  private closeHandler?: () => void;

  constructor(
    private respond: (
      msg: JsonRpcMessage,
      reply: (result?: unknown, error?: { code: number; message: string }) => void,
    ) => void = () => {},
  ) {}

  onMessage(handler: (msg: unknown) => void): void {
    this.messageHandler = handler;
  }

  onClose(handler: () => void): void {
    this.closeHandler = handler;
  }

  async send(msg: JsonRpcMessage): Promise<void> {
    this.sent.push(msg);
    this.respond(msg, (result, error) => {
      if (msg.id === undefined) return;
      this.messageHandler?.({
        jsonrpc: "2.0",
        id: msg.id,
        ...(error ? { error } : { result }),
      });
    });
  }

  /** Deliver a server-initiated message (notification or request). */
  inject(msg: JsonRpcMessage): void {
    this.messageHandler?.(msg);
  }

  async close(): Promise<void> {
    this.closeHandler?.();
  }
}
