import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { findSubcommand } from "../index.js";
import { integrationsPackagePresent, integrationsSubcommand, safeFetchAdapter } from "../integrations.js";
import { safeFetch, type SafeFetchResponse } from "../../../utils/safe-fetch.js";

vi.mock("../../../utils/url-guard.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../utils/url-guard.js")>();
  return {
    ...actual,
    resolveSafeFetchTarget: vi.fn(async (url: string) => ({
      hostname: new URL(url).hostname,
      addresses: [{ address: "127.0.0.1", family: 4 }],
    })),
  };
});

vi.mock("../../../utils/safe-fetch.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../utils/safe-fetch.js")>();
  return { ...actual, safeFetch: vi.fn(actual.safeFetch) };
});

function fakeResponse(): SafeFetchResponse {
  return {
    status: 200,
    headers: {},
    body: Buffer.from("{}"),
    text: () => "{}",
    json: <T>() => ({}) as T,
  };
}

function captureStdout(): { text(): string; restore(): void } {
  const chunks: string[] = [];
  const spy = vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
    chunks.push(String(chunk));
    return true;
  });
  return { text: () => chunks.join(""), restore: () => spy.mockRestore() };
}

describe("dirgha integrations subcommand", () => {
  afterEach(() => vi.restoreAllMocks());

  it("is registered and its package catalog is present", async () => {
    expect((await findSubcommand("integrations"))?.name).toBe("integrations");
    expect(integrationsPackagePresent()).toBe(true);
  });

  it("help is key-free and exits 0", async () => {
    const out = captureStdout();
    const code = await integrationsSubcommand.run(["--help"], { cwd: process.cwd() });
    out.restore();
    expect(code).toBe(0);
    expect(out.text()).toContain("dirgha integrations");
    expect(out.text()).toContain("DIRGHA_INTEGRATIONS_KEY");
  });

  it("providers lists the Tier-0 catalog without a vault key", async () => {
    const saved = process.env.DIRGHA_INTEGRATIONS_KEY;
    delete process.env.DIRGHA_INTEGRATIONS_KEY;
    try {
      const out = captureStdout();
      const code = await integrationsSubcommand.run(["providers"], { cwd: process.cwd() });
      out.restore();
      expect(code).toBe(0);
      const parsed = JSON.parse(out.text()) as { providers: Array<{ id: string }>; tools: number };
      expect(parsed.providers.map((p) => p.id)).toContain("github");
      expect(parsed.providers.map((p) => p.id)).toContain("instabox");
      expect(parsed.providers.length).toBe(20);
      expect(parsed.tools).toBeGreaterThanOrEqual(50);
    } finally {
      if (saved !== undefined) process.env.DIRGHA_INTEGRATIONS_KEY = saved;
    }
  });

  it("search finds the send-email write tools without a vault key", async () => {
    const out = captureStdout();
    const code = await integrationsSubcommand.run(["search", "send", "email"], { cwd: process.cwd() });
    out.restore();
    expect(code).toBe(0);
    const parsed = JSON.parse(out.text()) as { results: Array<{ providerId: string; access: string }> };
    expect(parsed.results.some((r) => r.providerId === "gmail" && r.access === "write")).toBe(true);
  });

  it("unknown commands exit 2 with usage", async () => {
    const errSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const out = captureStdout();
    const code = await integrationsSubcommand.run(["bogus"], { cwd: process.cwd() });
    out.restore();
    errSpy.mockRestore();
    expect(code).toBe(2);
  });
});

describe("safeFetchAdapter", () => {
  it("returns the full response body instead of the 500-character error preview", async () => {
    const payload = { stdout: "x".repeat(600), stderr: "", exitCode: 0, timedOut: false };
    const body = JSON.stringify(payload);
    expect(body.length).toBeGreaterThan(500);
    const server = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(body);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const { port } = server.address() as AddressInfo;
      const response = await safeFetchAdapter(`http://127.0.0.1:${port}/v1/machines/m_1/exec`, {
        method: "POST",
        headers: { "X-API-Key": "ibk_test_key" },
        body: JSON.stringify({ cmd: "echo hi" }),
        signal: new AbortController().signal,
      });
      expect(response.ok).toBe(true);
      expect(await response.text()).toBe(body);
      expect(await response.json()).toEqual(payload);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("surfaces a gateway abort as an aborted SafeFetchError through the real adapter", async () => {
    const server = createServer(() => {
      /* never respond */
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const { port } = server.address() as AddressInfo;
      const controller = new AbortController();
      setTimeout(() => controller.abort(), 50);
      await expect(
        safeFetchAdapter(`http://127.0.0.1:${port}/v1/machines/m_1/exec`, {
          method: "POST",
          signal: controller.signal,
        }),
      ).rejects.toMatchObject({ name: "SafeFetchError", code: "aborted" });
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("leaves the request deadline to the gateway signal", async () => {
    const mocked = vi.mocked(safeFetch);
    mocked.mockClear();
    mocked.mockResolvedValueOnce(fakeResponse());
    const controller = new AbortController();
    await safeFetchAdapter("https://api.instabox.sh/v1/machines", { signal: controller.signal });
    const options = mocked.mock.calls.at(-1)?.[2];
    expect(options?.signal).toBe(controller.signal);
    expect(options?.timeoutMs).toBeUndefined();
  });

  it("falls back to a 15 s socket timeout when the caller supplies no signal", async () => {
    const mocked = vi.mocked(safeFetch);
    mocked.mockClear();
    mocked.mockResolvedValueOnce(fakeResponse());
    await safeFetchAdapter("https://api.instabox.sh/v1/machines");
    const options = mocked.mock.calls.at(-1)?.[2];
    expect(options?.timeoutMs).toBe(15_000);
  });
});
