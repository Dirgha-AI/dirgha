/**
 * A stand-in for the system browser.
 *
 * It does what a browser does with an authorization URL: GET it, follow the
 * redirect, and land on the loopback listener. `rewriteLocation` lets a test
 * play the attacker who changes the redirect on the way back, which is how
 * the state check is proven rather than assumed.
 */

type BrowserFetch = (
  input: string,
  init: {
    method: string;
    headers: Record<string, string>;
    redirect: "manual";
    cache: "no-store";
    credentials: "omit";
  },
) => Promise<{
  status: number;
  headers: { get(name: string): string | null };
  text(): Promise<string>;
}>;

export interface FakeBrowserOptions {
  fetchImpl?: BrowserFetch;
  maxHops?: number;
  rewriteLocation?: (location: string, hop: number) => string;
}

export interface FakeBrowser {
  readonly opened: string[];
  readonly visited: string[];
  openExternal(url: string): Promise<void>;
}

function defaultFetch(): BrowserFetch {
  const candidate = (globalThis as { fetch?: unknown }).fetch;
  if (typeof candidate !== "function") throw new Error("no fetch in this runtime");
  return candidate as BrowserFetch;
}

export function createFakeBrowser(options: FakeBrowserOptions = {}): FakeBrowser {
  const impl = options.fetchImpl ?? defaultFetch();
  const maxHops = options.maxHops ?? 5;
  const opened: string[] = [];
  const visited: string[] = [];

  return {
    opened,
    visited,
    async openExternal(url) {
      opened.push(url);
      let current = url;
      for (let hop = 0; hop < maxHops; hop += 1) {
        visited.push(current);
        const response = await impl(current, {
          method: "GET",
          headers: { accept: "text/html" },
          redirect: "manual",
          cache: "no-store",
          credentials: "omit",
        });
        await response.text();
        if (response.status < 300 || response.status >= 400) return;
        const location = response.headers.get("location");
        if (!location) throw new Error("a redirect without a location");
        const next = new URL(location, current).href;
        current = options.rewriteLocation
          ? options.rewriteLocation(next, hop)
          : next;
      }
      throw new Error("the browser followed too many redirects");
    },
  };
}
