/**
 * Offline unit tests for per-server MCP request timeout resolution.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { describe, expect, it } from "vitest";
import {
  DEFAULT_MCP_REQUEST_TIMEOUT_MS,
  resolveRequestTimeoutMs,
} from "../client.js";

describe("MCP request timeout resolution", () => {
  it("defaults to 30 s when the server entry sets no timeout", () => {
    expect(DEFAULT_MCP_REQUEST_TIMEOUT_MS).toBe(30_000);
    expect(resolveRequestTimeoutMs()).toBe(30_000);
    expect(resolveRequestTimeoutMs({})).toBe(30_000);
  });

  it("uses the server entry's timeoutMs (computer-use servers set 120000)", () => {
    expect(resolveRequestTimeoutMs({ timeoutMs: 120_000 })).toBe(120_000);
  });
});
