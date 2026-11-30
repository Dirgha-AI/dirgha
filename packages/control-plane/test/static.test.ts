/**
 * Optional static hosting with SPA fallback.
 *
 * `STATIC_DIR` is a temp directory of real files, so this asserts the actual
 * filesystem behaviour: files served with their type, unknown routes falling
 * back to index.html, assets missing with an honest 404, and the API untouched.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { api, startTestServer } from "./support.ts";

const INDEX_HTML = "<!doctype html><html><body><div id=\"app\"></div></body></html>";
const APP_HTML = "<!doctype html><html><body><main id=\"console\">console</main></body></html>";
const PRICING_HTML = "<!doctype html><html><body><main id=\"pricing\">pricing</main></body></html>";

function makeDist(): { dir: string; cleanup(): void } {
  const dir = mkdtempSync(join(tmpdir(), "dirgha-dist-"));
  mkdirSync(join(dir, "assets"), { recursive: true });
  mkdirSync(join(dir, "app"), { recursive: true });
  writeFileSync(join(dir, "index.html"), INDEX_HTML);
  writeFileSync(join(dir, "app", "index.html"), APP_HTML);
  writeFileSync(join(dir, "pricing.html"), PRICING_HTML);
  writeFileSync(join(dir, "assets", "app.js"), "console.log('console');\n");
  writeFileSync(join(dir, "assets", "app.css"), "body{margin:0}\n");
  writeFileSync(join(dir, "favicon.svg"), "<svg xmlns=\"http://www.w3.org/2000/svg\"></svg>");
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

describe("static hosting", () => {
  it("serves index.html at / and real assets with their content type", async () => {
    const dist = makeDist();
    const server = await startTestServer({ staticDir: dist.dir });

    const root = await fetch(`${server.baseUrl}/`, { headers: { accept: "text/html" } });
    assert.equal(root.status, 200);
    assert.equal(root.headers.get("content-type"), "text/html; charset=utf-8");
    assert.equal(await root.text(), INDEX_HTML);

    const script = await fetch(`${server.baseUrl}/assets/app.js`);
    assert.equal(script.status, 200);
    assert.equal(script.headers.get("content-type"), "text/javascript; charset=utf-8");
    assert.match(await script.text(), /console\.log/);

    const style = await fetch(`${server.baseUrl}/assets/app.css`);
    assert.equal(style.headers.get("content-type"), "text/css; charset=utf-8");

    const icon = await fetch(`${server.baseUrl}/favicon.svg`);
    assert.equal(icon.headers.get("content-type"), "image/svg+xml");

    await server.close();
    dist.cleanup();
  });

  it("falls back to index.html for an unknown client-side route", async () => {
    const dist = makeDist();
    const server = await startTestServer({ staticDir: dist.dir });

    for (const path of ["/console", "/console/settings/tokens", "/onprem"]) {
      const response = await fetch(`${server.baseUrl}${path}`, { headers: { accept: "text/html" } });
      assert.equal(response.status, 200, `${path} should fall back to index.html`);
      assert.equal(await response.text(), INDEX_HTML);
    }

    await server.close();
    dist.cleanup();
  });

  it("serves a deep link its own prerendered page before the shell", async () => {
    const dist = makeDist();
    const server = await startTestServer({ staticDir: dist.dir });

    const nested = await fetch(`${server.baseUrl}/app`, { headers: { accept: "text/html" } });
    assert.equal(nested.status, 200);
    assert.equal(await nested.text(), APP_HTML, "/app must serve app/index.html, not the shell");

    const nestedSlash = await fetch(`${server.baseUrl}/app/`, { headers: { accept: "text/html" } });
    assert.equal(await nestedSlash.text(), APP_HTML);

    const prerendered = await fetch(`${server.baseUrl}/pricing`, { headers: { accept: "text/html" } });
    assert.equal(prerendered.status, 200);
    assert.equal(await prerendered.text(), PRICING_HTML, "/pricing must serve pricing.html");

    const unknown = await fetch(`${server.baseUrl}/console/settings/tokens`, { headers: { accept: "text/html" } });
    assert.equal(unknown.status, 200);
    assert.equal(await unknown.text(), INDEX_HTML, "an unrouted path still falls back to the shell");

    await server.close();
    dist.cleanup();
  });

  it("gives a console deep link the console shell, never the marketing one", async () => {
    const dist = makeDist();
    const server = await startTestServer({ staticDir: dist.dir });

    // No page of its own; the nearest prerendered ancestor is `app/`.
    for (const path of ["/app/runs", "/app/runs/run_123", "/app/settings/tokens/"]) {
      const response = await fetch(`${server.baseUrl}${path}`, { headers: { accept: "text/html" } });
      assert.equal(response.status, 200, `${path} returned ${response.status}`);
      const body = await response.text();
      assert.match(body, /id="console"/, `${path} must serve the console shell by ancestor probe`);
      assert.doesNotMatch(body, /id="app"/, `${path} must not serve the marketing shell`);
    }

    // Nothing prerendered above it, so route-aware fallback decides.
    for (const path of ["/r/abc123", "/r/abc123/", "/app-x"]) {
      const response = await fetch(`${server.baseUrl}${path}`, { headers: { accept: "text/html" } });
      assert.equal(response.status, 200, `${path} returned ${response.status}`);
      const body = await response.text();
      if (path.startsWith("/r/")) {
        assert.match(body, /id="console"/, `${path} must serve the console shell`);
      } else {
        // `/app-x` is not a console route: the marketing shell is correct there.
        assert.match(body, /id="app"/, `${path} is not a console route`);
      }
    }

    await server.close();
    dist.cleanup();
  });

  it("falls back to the marketing shell when no console shell was built", async () => {
    const dist = makeDist();
    rmSync(join(dist.dir, "app"), { recursive: true, force: true });
    const server = await startTestServer({ staticDir: dist.dir });

    const response = await fetch(`${server.baseUrl}/app/runs`, { headers: { accept: "text/html" } });
    assert.equal(response.status, 200);
    assert.equal(await response.text(), INDEX_HTML, "a missing console shell must not break the route");

    await server.close();
    dist.cleanup();
  });

  it("refuses a traversal path before any deep-link resolution", async () => {
    const dist = makeDist();
    const server = await startTestServer({ staticDir: dist.dir });

    const response = await fetch(`${server.baseUrl}/%2e%2e%2f%2e%2e%2fetc%2fpasswd`, {
      headers: { accept: "text/html" },
    });
    assert.notEqual(response.status, 200);
    assert.ok(!(await response.text()).includes("root:"));

    await server.close();
    dist.cleanup();
  });

  it("answers a missing asset with a 404 rather than the app shell", async () => {
    const dist = makeDist();
    const server = await startTestServer({ staticDir: dist.dir });

    const response = await fetch(`${server.baseUrl}/assets/missing.js`);
    assert.equal(response.status, 404);
    const body = (await response.json()) as { error: { code: string } };
    assert.equal(body.error.code, "not_found");

    await server.close();
    dist.cleanup();
  });

  it("gives a browser's typo'd API route a 404, never the SPA shell", async () => {
    const dist = makeDist();
    const server = await startTestServer({ staticDir: dist.dir });

    // A browser sends `text/html`; before this guard the shell came back with a
    // 200, so a client parsing JSON read the marketing page as a payload.
    const response = await fetch(`${server.baseUrl}/api/v1/no-such-endpoint`, { headers: { accept: "text/html" } });
    assert.equal(response.status, 404);
    assert.match(response.headers.get("content-type") ?? "", /application\/json/);
    const body = (await response.json()) as { error: { code: string; message: string } };
    assert.equal(body.error.code, "not_found");
    assert.match(body.error.message, /no-such-endpoint/);

    await server.close();
    dist.cleanup();
  });

  it("keeps /api and /health on the API even when static hosting is on", async () => {
    const dist = makeDist();
    const server = await startTestServer({ staticDir: dist.dir });

    const health = await api<{ status: string }>(server.baseUrl, "GET", "/api/v1/health");
    assert.equal(health.status, 200);
    assert.equal(health.body.status, "ok");

    const providers = await api(server.baseUrl, "GET", "/api/v1/auth/providers");
    assert.equal(providers.status, 200);

    const missingApi = await api<{ error: { code: string } }>(server.baseUrl, "GET", "/api/v1/nope");
    assert.equal(missingApi.status, 404);
    assert.equal(missingApi.body.error.code, "not_found");

    await server.close();
    dist.cleanup();
  });

  it("never serves a file outside the static root", async () => {
    const dist = makeDist();
    const secret = join(dist.dir, "..", `dirgha-secret-${process.pid}.txt`);
    writeFileSync(secret, "TOP-SECRET-CONTENTS");

    const server = await startTestServer({ staticDir: dist.dir });
    const response = await fetch(`${server.baseUrl}/..%2f..%2f${encodeURIComponent(secret.split(/[\\/]/).pop() as string)}`);
    const text = await response.text();
    assert.ok(!text.includes("TOP-SECRET-CONTENTS"), "a traversal attempt must not read outside the root");
    assert.notEqual(response.status, 200);

    await server.close();
    dist.cleanup();
    rmSync(secret, { force: true });
  });

  it("behaves exactly as before when STATIC_DIR is unset", async () => {
    const server = await startTestServer({ staticDir: null });

    const root = await api<{ error: { code: string } }>(server.baseUrl, "GET", "/");
    assert.equal(root.status, 404);
    assert.equal(root.body.error.code, "not_found");

    const health = await api<{ status: string }>(server.baseUrl, "GET", "/api/v1/health");
    assert.equal(health.status, 200);

    await server.close();
  });
});
