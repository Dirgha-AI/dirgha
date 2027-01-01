/**
 * webfetch tool — fetch a public http(s) URL and return its body as text.
 *
 * The fetch goes through the SSRF guard (`resolveSafeFetchTarget`) and the
 * pinned-address connector (`safeFetch`): private/loopback/link-local targets
 * are refused, redirects are never followed, and the response body is capped.
 */

import type { Tool } from "./registry.js";
import type { ToolResult } from "../kernel/types.js";
import { resolveSafeFetchTarget } from "../utils/url-guard.js";
import { isRedirectStatus, safeFetch } from "../utils/safe-fetch.js";

export const WEBFETCH_MAX_CHARS = 100_000;
export const WEBFETCH_DEFAULT_TIMEOUT_MS = 15_000;
export const WEBFETCH_MAX_TIMEOUT_MS = 60_000;

interface WebfetchInput {
  url?: unknown;
  timeoutMs?: unknown;
}

function failure(message: string): ToolResult {
  return { content: `webfetch failed: ${message}`, isError: true };
}

export const webFetchTool: Tool = {
  name: "webfetch",
  description:
    "Fetch an http(s) URL and return its body as text. " +
    "Public addresses only; redirects are not followed; the body is truncated to " +
    `${WEBFETCH_MAX_CHARS} characters.`,
  inputSchema: {
    type: "object",
    properties: {
      url: { type: "string", description: "http:// or https:// URL to fetch" },
      timeoutMs: {
        type: "integer",
        minimum: 1000,
        maximum: WEBFETCH_MAX_TIMEOUT_MS,
        description: "Per-request timeout in milliseconds",
      },
    },
    required: ["url"],
  },
  timeoutMs: WEBFETCH_MAX_TIMEOUT_MS + 5_000,
  async execute(rawInput: unknown, ctx): Promise<ToolResult> {
    const input = (rawInput ?? {}) as WebfetchInput;
    if (typeof input.url !== "string" || input.url.trim() === "") {
      return failure("`url` must be a non-empty string");
    }
    const url = input.url.trim();
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      return failure(`not a valid URL: ${url}`);
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return failure(`unsupported scheme "${parsed.protocol}" — only http and https are fetched`);
    }
    const timeoutMs =
      typeof input.timeoutMs === "number" &&
      Number.isFinite(input.timeoutMs) &&
      input.timeoutMs >= 1000 &&
      input.timeoutMs <= WEBFETCH_MAX_TIMEOUT_MS
        ? input.timeoutMs
        : WEBFETCH_DEFAULT_TIMEOUT_MS;

    let target;
    try {
      target = await resolveSafeFetchTarget(url);
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err));
    }
    try {
      const response = await safeFetch(url, target, {
        timeoutMs,
        signal: ctx?.signal,
        headers: { "user-agent": "dirgha-webfetch/1", accept: "text/html,text/plain,*/*" },
      });
      if (isRedirectStatus(response.status)) {
        return failure(`HTTP ${response.status} redirect refused (redirects are not followed)`);
      }
      if (response.status < 200 || response.status >= 300) {
        return failure(`HTTP ${response.status}`);
      }
      const text = response.body.toString("utf8");
      const truncated = text.length > WEBFETCH_MAX_CHARS;
      const content = truncated ? text.slice(0, WEBFETCH_MAX_CHARS) : text;
      return {
        content: truncated
          ? `${content}\n\n[truncated at ${WEBFETCH_MAX_CHARS} characters]`
          : content,
        isError: false,
      };
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err));
    }
  },
};
