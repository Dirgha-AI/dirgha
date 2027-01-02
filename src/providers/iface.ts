/**
 * Provider runtime types. The Provider contract lives in kernel/types.ts
 * (all layers need it). This module adds the runtime-only pieces:
 * configuration objects and the typed error class.
 */

export type {
  Provider,
  StreamRequest,
  ImageGenRequest,
  ImageGenResult,
} from '../kernel/types.js';

export interface ProviderConfig {
  apiKey?: string;
  baseUrl?: string;
  extraHeaders?: Record<string, string>;
  timeoutMs?: number;
  /**
   * Abort a stream that receives no bytes for this many ms (0 disables it).
   * Passed to `streamSSE`; defaults to 30s there. Surfaced on the config so a
   * caller (or a test) can shorten the detection window.
   */
  stallTimeoutMs?: number;
}

export class ProviderError extends Error {
  constructor(
    message: string,
    readonly provider: string,
    readonly status?: number,
    readonly retryable = false,
    readonly code?: string,
  ) {
    super(message);
    this.name = 'ProviderError';
  }
}
