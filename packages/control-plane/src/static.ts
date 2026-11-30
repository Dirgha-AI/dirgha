/**
 * Optional static hosting for a built `dirgha-web/dist`.
 *
 * Only reached when the router has no route for the path, so `/api/v1/*`,
 * `/api/auth/*` and `/health` keep routing to the API. Unknown paths fall back
 * to `index.html` so a client-side router can own them. With `STATIC_DIR`
 * unset this module is never constructed and the API behaves exactly as before.
 */

import { createReadStream, statSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { extname, resolve, sep } from "node:path";

const CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".gif": "image/gif",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".txt": "text/plain; charset=utf-8",
  ".wasm": "application/wasm",
  ".webmanifest": "application/manifest+json",
};

export interface StaticHandler {
  /** Serve `pathname` from the root; `false` means nothing was written. */
  handle(req: IncomingMessage, res: ServerResponse, pathname: string): boolean;
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function send(req: IncomingMessage, res: ServerResponse, path: string, status: number): void {
  const type = CONTENT_TYPES[extname(path).toLowerCase()] ?? "application/octet-stream";
  const cache = extname(path).toLowerCase() === ".html" ? "no-store" : "public, max-age=300";
  const size = statSync(path).size;
  res.writeHead(status, {
    "content-type": type,
    "content-length": size,
    "cache-control": cache,
  });
  if (req.method === "HEAD") {
    res.end();
    return;
  }
  const stream = createReadStream(path);
  stream.on("error", () => res.destroy());
  stream.pipe(res);
}

export function createStaticHandler(rootDir: string): StaticHandler {
  const root = resolve(rootDir);
  const indexFile = resolve(root, "index.html");
  /** The console's own prerendered shell; client routes under /app and /r belong to it. */
  const consoleShell = resolve(root, "app", "index.html");

  /** Inside the root, and not the root itself. */
  function insideRoot(path: string): boolean {
    return path !== root && path.startsWith(`${root}${sep}`);
  }

  /**
   * A client route rendered by the console rather than the marketing site.
   * `/r/<token>` is a shared run record, which is a console page too.
   */
  function isConsoleRoute(pathname: string): boolean {
    return (
      pathname === "/app" ||
      pathname.startsWith("/app/") ||
      pathname === "/r" ||
      pathname.startsWith("/r/")
    );
  }

  return {
    handle(req, res, pathname) {
      if (req.method !== "GET" && req.method !== "HEAD") return false;
      let decoded: string;
      try {
        decoded = decodeURIComponent(pathname);
      } catch {
        return false;
      }
      if (decoded.includes("\0") || decoded.split("/").includes("..")) return false;

      // The router has already missed this path, so an /api request is a miss
      // and not a page. Answering with the SPA shell made a typo'd or
      // not-yet-mounted endpoint look like a 200 to any caller that did not ask
      // for JSON — a browser hitting a dead route most of all.
      if (decoded === "/api" || decoded.startsWith("/api/")) {
        res.writeHead(404, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
        res.end(JSON.stringify({ error: { code: "not_found", message: `No such endpoint ${decoded}` } }));
        return true;
      }

      // A request that explicitly wants JSON is an API caller, not a page load.
      if (String(req.headers.accept ?? "").includes("application/json")) return false;

      const candidate = resolve(root, `.${decoded.replace(/\\/g, "/")}`);
      if (candidate !== root && !candidate.startsWith(`${root}${sep}`)) return false;

      if (isFile(candidate)) {
        send(req, res, candidate, 200);
        return true;
      }
      // A deep link resolves to its own prerendered page before the SPA shell:
      // `/app/` and `/app` → `app/index.html`, `/pricing` → `pricing.html`.
      // Serving the shell for these made every self-hosted deep link hydrate
      // the marketing home page against a route it did not own.
      for (const page of [`${candidate}/index.html`, `${candidate}.html`]) {
        if (isFile(page)) {
          send(req, res, page, 200);
          return true;
        }
      }
      // `/app/runs` has no page of its own, but `/app` does. Walk up to the
      // nearest ancestor that was prerendered, so a console deep link still
      // arrives as the console shell rather than the marketing one.
      if (extname(decoded) === "") {
        let ancestor = decoded.replace(/\/+$/, "");
        for (;;) {
          const cut = ancestor.lastIndexOf("/");
          if (cut <= 0) break;
          ancestor = ancestor.slice(0, cut);
          const page = resolve(root, `.${ancestor}/index.html`);
          if (!insideRoot(page)) break;
          if (isFile(page)) {
            send(req, res, page, 200);
            return true;
          }
        }
      }
      if (!isFile(indexFile)) return false;
      if (extname(decoded) !== "") {
        // A missing asset is a miss, not a page: only routes take the fallback.
        res.writeHead(404, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
        res.end(JSON.stringify({ error: { code: "not_found", message: `No such asset ${decoded}` } }));
        return true;
      }
      // Nothing was prerendered for this route. The console's client routes
      // must still get the console shell, because the marketing shell mounts a
      // site that does not own them — and a cold visitor to a shared run link
      // would see the marketing title before hydration.
      const shell = isConsoleRoute(decoded) && isFile(consoleShell) ? consoleShell : indexFile;
      send(req, res, shell, 200);
      return true;
    },
  };
}
