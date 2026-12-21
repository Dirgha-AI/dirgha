/**
 * Local fixture web app for the Browser QA loop.
 *
 * Binds 127.0.0.1 on an ephemeral port only. The app is a tiny module-script
 * storefront (login -> add item -> checkout) whose seeded defect lives in
 * `fixtures/browser-qa/cart.js` so a draft fix can be staged as a real git
 * patch. Tests may override the served JS in memory for the fixed path.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { join } from "node:path";

export const DEFAULT_FIXTURE_DIR = fileURLToPath(
  new URL("../../fixtures/browser-qa/", import.meta.url),
);

export interface FixtureAppOptions {
  /** Directory holding index.html, app.js and cart.js (default: repo fixtures). */
  fixtureDir?: string;
  /** Optional in-memory override for /app.js. */
  appJs?: string;
  /** Optional in-memory override for /cart.js (used for the fixed pass path). */
  cartJs?: string;
}

export interface FixtureApp {
  url: string;
  port: number;
  fixtureDir: string;
  requests: string[];
  close(): Promise<void>;
}

async function loadAsset(
  fixtureDir: string,
  name: string,
  override?: string,
): Promise<string> {
  if (override !== undefined) return override;
  return readFile(join(fixtureDir, name), "utf8");
}

export async function startFixtureApp(options: FixtureAppOptions = {}): Promise<FixtureApp> {
  const fixtureDir = options.fixtureDir ?? DEFAULT_FIXTURE_DIR;
  const [indexHtml, appJs, cartJs, faviconSvg] = await Promise.all([
    loadAsset(fixtureDir, "index.html"),
    loadAsset(fixtureDir, "app.js", options.appJs),
    loadAsset(fixtureDir, "cart.js", options.cartJs),
    // Optional so a caller-supplied fixture directory without an icon still
    // starts; the served index.html links /favicon.svg.
    loadAsset(fixtureDir, "favicon.svg").catch(() => undefined),
  ]);

  const requests: string[] = [];
  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    requests.push(`${req.method ?? "GET"} ${url.pathname}`);
    const send = (status: number, type: string, body: string): void => {
      res.writeHead(status, {
        "content-type": type,
        "cache-control": "no-store",
      });
      res.end(body);
    };
    if (req.method !== "GET" && req.method !== "HEAD") {
      send(405, "text/plain; charset=utf-8", "method not allowed");
      return;
    }
    if (url.pathname === "/health") {
      send(200, "application/json; charset=utf-8", JSON.stringify({ ok: true }));
      return;
    }
    if (url.pathname === "/app.js") {
      send(200, "text/javascript; charset=utf-8", appJs);
      return;
    }
    if (url.pathname === "/cart.js") {
      send(200, "text/javascript; charset=utf-8", cartJs);
      return;
    }
    // A real browser fetches the icon referenced by index.html, and older
    // engines still probe /favicon.ico even when a <link rel="icon"> exists.
    // Both are answered here so a page load logs no spurious resource error
    // (a 404 would be reported as a console error and the journey's clean
    // console invariant would depend on which CI Chromium build ran).
    if (url.pathname === "/favicon.svg" && faviconSvg !== undefined) {
      send(200, "image/svg+xml; charset=utf-8", faviconSvg);
      return;
    }
    if (url.pathname === "/favicon.ico" || url.pathname === "/favicon.svg") {
      // No icon served: "no icon", not "missing resource".
      res.writeHead(204, { "cache-control": "no-store" });
      res.end();
      return;
    }
    if (
      url.pathname === "/" ||
      url.pathname === "/login" ||
      url.pathname === "/inventory" ||
      url.pathname === "/checkout"
    ) {
      send(200, "text/html; charset=utf-8", indexHtml);
      return;
    }
    send(404, "text/plain; charset=utf-8", "not found");
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });

  const address = server.address();
  if (!address || typeof address === "string") {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    throw new Error("browser-qa fixture: failed to bind loopback port");
  }

  let closed = false;
  return {
    url: `http://127.0.0.1:${address.port}`,
    port: address.port,
    fixtureDir,
    requests,
    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
