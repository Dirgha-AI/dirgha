/**
 * websearch tool — search the web and return the top results.
 *
 * Queries DuckDuckGo's HTML endpoint through the same SSRF guard and pinned
 * connector as webfetch (`resolveSafeFetchTarget` + `safeFetch`). The endpoint
 * can be overridden with `DIRGHA_WEBSEARCH_ENDPOINT` (tool env, then process
 * env), which keeps tests hermetic against a loopback server.
 */

import type { Tool } from "./registry.js";
import type { ToolResult } from "../kernel/types.js";
import { resolveSafeFetchTarget } from "../utils/url-guard.js";
import { isRedirectStatus, safeFetch } from "../utils/safe-fetch.js";

export const WEBSEARCH_DEFAULT_ENDPOINT = "https://html.duckduckgo.com/html/";
export const WEBSEARCH_DEFAULT_RESULTS = 5;
export const WEBSEARCH_MAX_RESULTS = 10;

export interface WebsearchResult {
  title: string;
  url: string;
  snippet: string;
}

const ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  "#x27": "'",
  "#39": "'",
  nbsp: " ",
};

function stripTags(html: string): string {
  return html
    .replace(/<[^>]*>/g, " ")
    .replace(/&(amp|lt|gt|quot|#x27|#39|nbsp);/g, (_m, name: string) => ENTITIES[name] ?? _m)
    .replace(/\s+/g, " ")
    .trim();
}

function unwrapHref(href: string): string {
  const decoded = href.replace(/&amp;/g, "&");
  const match = /[?&]uddg=([^&]+)/.exec(decoded);
  if (match) {
    try {
      return decodeURIComponent(match[1]);
    } catch {
      return decoded;
    }
  }
  return decoded.startsWith("//") ? `https:${decoded}` : decoded;
}

/** Parse a DuckDuckGo HTML result page into title/url/snippet rows. */
export function parseSearchResults(html: string, limit = WEBSEARCH_DEFAULT_RESULTS): WebsearchResult[] {
  const links = [...html.matchAll(/<a[^>]*class="[^"]*result__a[^"]*"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi)];
  const snippets = [...html.matchAll(/<(?:a|td|div)[^>]*class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/(?:a|td|div)>/gi)];
  const results: WebsearchResult[] = [];
  for (let i = 0; i < links.length && results.length < limit; i += 1) {
    const title = stripTags(links[i][2]);
    const url = unwrapHref(links[i][1]);
    if (!title || !url) continue;
    results.push({ title, url, snippet: stripTags(snippets[i]?.[1] ?? "") });
  }
  return results;
}

interface WebsearchInput {
  query?: unknown;
  limit?: unknown;
}

function failure(message: string): ToolResult {
  return { content: `websearch failed: ${message}`, isError: true };
}

export const webSearchTool: Tool = {
  name: "websearch",
  description:
    "Search the web and return the top results as numbered title, URL and snippet rows. " +
    "Uses DuckDuckGo over the SSRF guard; redirects are not followed.",
  inputSchema: {
    type: "object",
    properties: {
      query: { type: "string", description: "Search query" },
      limit: {
        type: "integer",
        minimum: 1,
        maximum: WEBSEARCH_MAX_RESULTS,
        description: `Results to return (default ${WEBSEARCH_DEFAULT_RESULTS})`,
      },
    },
    required: ["query"],
  },
  timeoutMs: 25_000,
  async execute(rawInput: unknown, ctx): Promise<ToolResult> {
    const input = (rawInput ?? {}) as WebsearchInput;
    if (typeof input.query !== "string" || input.query.trim() === "") {
      return failure("`query` must be a non-empty string");
    }
    const query = input.query.trim();
    const limit =
      typeof input.limit === "number" && Number.isFinite(input.limit)
        ? Math.min(Math.max(Math.trunc(input.limit), 1), WEBSEARCH_MAX_RESULTS)
        : WEBSEARCH_DEFAULT_RESULTS;
    const endpoint =
      (typeof ctx?.env?.DIRGHA_WEBSEARCH_ENDPOINT === "string" && ctx.env.DIRGHA_WEBSEARCH_ENDPOINT) ||
      process.env.DIRGHA_WEBSEARCH_ENDPOINT ||
      WEBSEARCH_DEFAULT_ENDPOINT;

    let url: string;
    try {
      const parsed = new URL(endpoint);
      parsed.searchParams.set("q", query);
      url = parsed.toString();
    } catch {
      return failure(`not a valid search endpoint: ${endpoint}`);
    }

    let target;
    try {
      target = await resolveSafeFetchTarget(url);
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err));
    }
    try {
      const response = await safeFetch(url, target, {
        timeoutMs: 15_000,
        signal: ctx?.signal,
        headers: { "user-agent": "dirgha-websearch/1", accept: "text/html" },
      });
      if (isRedirectStatus(response.status)) {
        return failure(`HTTP ${response.status} redirect refused (redirects are not followed)`);
      }
      if (response.status < 200 || response.status >= 300) {
        return failure(`HTTP ${response.status}`);
      }
      const results = parseSearchResults(response.body.toString("utf8"), limit);
      if (results.length === 0) {
        return { content: `No results for "${query}".`, isError: false };
      }
      return {
        content: results.map((row, i) => `${i + 1}. ${row.title}\n   ${row.url}\n   ${row.snippet}`).join("\n"),
        isError: false,
      };
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err));
    }
  },
};
