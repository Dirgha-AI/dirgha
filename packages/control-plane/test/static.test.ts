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

function makeDist(): { dir: string; cleanup(): void } {
  const dir = mkdtempSync(join(tmpdir(), "dirgha-dist-"));
  mkdirSync(join(dir, "assets"), { recursive: true });
  writeFileSync(join(dir, "index.html"), INDEX_HTML);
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
