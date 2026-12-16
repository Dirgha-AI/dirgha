/**
 * `dirgha login --server` discovery flow.
 *
 * After URL validation the CLI probes the public deployment document with a
 * short timeout. Success adds the API base and OpenAPI URL to the next-step
 * guidance; a 404 or network failure prints a non-fatal note and the direct
 * `/api/v1/auth/me` token check proceeds unchanged. A rejected token still
 * stores nothing, with or without discovery.
 *
 * All secrets are fake canaries. The vitest hermetic-home setup points HOME
 * at a temp dir, so `~/.dirgha/control-plane.json` writes stay in the sandbox.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { runLogin } from "../login.js";

const SERVER = "http://127.0.0.1:4100";
const TOKEN = "drg_canary_test_token_value";
const storePath = join(homedir(), ".dirgha", "control-plane.json");

function stripAnsi(text: string): string {
  return text.replace(/\x1b\[[0-9;]*m/g, "");
}

function capture() {
  const out: string[] = [];
  const so = vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
    out.push(String(chunk));
    return true;
  });
  return {
    text: () => stripAnsi(out.join("")),
    restore() {
      so.mockRestore();
    },
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

const DISCOVERY_OK = {
  schema: "dirgha.discovery.v1",
  product: "dirgha-control-plane",
  version: "2.1.15",
  api: { base: "/api/v1", openapi: "/api/v1/openapi.json" },
  auth: { oidc: false, scim: false, device: false, token: true },
  features: { billing: false, evidence: true, desktopEvidence: true },
  links: { health: "/api/v1/health", docs: "/docs" },
};

const ME_OK = { user: { email: "integrator@example.test" }, workspaces: [{ id: "wsp_canary" }] };

interface FetchScript {
  discovery: Response | Error;
  me: Response | Error;
}

function stubFetch(script: FetchScript): void {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: unknown) => {
      const url = String(input);
      const outcome = url.includes("/.well-known/dirgha.json")
        ? script.discovery
        : url.includes("/api/v1/auth/me")
          ? script.me
          : new Response("not found", { status: 404 });
      if (outcome instanceof Error) throw outcome;
      return outcome;
    }),
  );
}

beforeEach(() => {
  rmSync(storePath, { force: true });
});

afterEach(() => {
  vi.unstubAllGlobals();
  rmSync(storePath, { force: true });
});

describe("login --server discovery probe", () => {
  it("prints the API base and OpenAPI URL when discovery succeeds, and stores the token unchanged", async () => {
    stubFetch({ discovery: jsonResponse(DISCOVERY_OK), me: jsonResponse(ME_OK) });
    const cap = capture();
    let code: number;
    try {
      code = await runLogin(["--server", SERVER, "--token", TOKEN]);
    } finally {
      cap.restore();
    }

    expect(code).toBe(0);
    const text = cap.text();
    expect(text).toContain(`API base: ${SERVER}/api/v1`);
    expect(text).toContain(`OpenAPI: ${SERVER}/api/v1/openapi.json`);
    expect(text).not.toMatch(/discovery unavailable/i);

    const stored = JSON.parse(readFileSync(storePath, "utf8")) as Record<string, unknown>;
    expect(stored.url).toBe(SERVER);
    expect(stored.token).toBe(TOKEN);
    expect(stored.email).toBe("integrator@example.test");
    expect(stored.workspaceId).toBe("wsp_canary");
    expect(typeof stored.savedAt).toBe("string");
  });

  it("falls back to the direct token check with a non-fatal note when discovery 404s", async () => {
    stubFetch({
      discovery: new Response("not found", { status: 404 }),
      me: jsonResponse(ME_OK),
    });
    const cap = capture();
    let code: number;
    try {
      code = await runLogin(["--server", SERVER, "--token", TOKEN]);
    } finally {
      cap.restore();
    }

    expect(code).toBe(0);
    expect(cap.text()).toMatch(/discovery unavailable/i);
    expect(cap.text()).toContain(`Signed in to ${SERVER}`);
    const stored = JSON.parse(readFileSync(storePath, "utf8")) as Record<string, unknown>;
    expect(stored.token).toBe(TOKEN);
  });

  it("falls back with a non-fatal note when discovery has a network failure", async () => {
    stubFetch({
      discovery: new Error("fetch failed"),
      me: jsonResponse(ME_OK),
    });
    const cap = capture();
    let code: number;
    try {
      code = await runLogin(["--server", SERVER, "--token", TOKEN]);
    } finally {
      cap.restore();
    }

    expect(code).toBe(0);
    expect(cap.text()).toMatch(/discovery unavailable/i);
    expect(existsSync(storePath)).toBe(true);
  });

  it("stores nothing when the token is rejected, even with discovery available", async () => {
    stubFetch({
      discovery: jsonResponse(DISCOVERY_OK),
      me: new Response(JSON.stringify({ error: { code: "unauthenticated" } }), { status: 401 }),
    });
    const cap = capture();
    let code: number;
    try {
      code = await runLogin(["--server", SERVER, "--token", TOKEN]);
    } finally {
      cap.restore();
    }

    expect(code).toBe(1);
    expect(cap.text()).toContain("rejected that token (401)");
    expect(existsSync(storePath)).toBe(false);
  });
});
