import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CAMPAIGN_MANIFEST_SCHEMA } from "../../lab-contracts/src/index.js";
import { CampaignEvidence } from "../../lab-evidence/src/index.js";
import {
  createConsoleServer,
  parseCliArgs,
  type ConsoleServer,
  type ConsoleServerOptions,
} from "../src/index.js";

const WORKCELL_A = {
  schema: "dirgha.lab.workcell/1",
  workcell_id: "cell-a",
  provenance: "simulated",
  instruments: [],
} as const;

const WORKCELL_B = {
  schema: "dirgha.lab.workcell/1",
  workcell_id: "cell-b",
  provenance: "simulated",
  instruments: [],
} as const;

/** Every recognized artifact in the standard fixture, by category. */
const FIXTURE_COUNTS = {
  total: 12,
  byCategory: {
    "campaign-bundle": 3,
    "driver-certification": 1,
    "driver-conformance": 1,
    "fleet-health": 1,
    "fleet-registry": 1,
    "fleet-update-state": 1,
    protocol: 1,
    "protocol-pack": 1,
    workcell: 2,
  },
};

const PRIVATE_KEY = `-----BEGIN PRIVATE KEY-----
MC4CAQAwBQYDK2VwBCIEIJz7YxUaUx1Ii6222Q1wZydruuf2HRT6szqY9eZQUK1A
-----END PRIVATE KEY-----
`;
const PUBLIC_KEY = `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEAAfTpXg0XAsCv4esHYITaxXvTRMHjOFTippcdcOPfDyM=
-----END PUBLIC KEY-----
`;

const tempDirs: string[] = [];
const runningServers: ConsoleServer[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "dirgha-lab-console-"));
  tempDirs.push(dir);
  return dir;
}

function writeText(root: string, relativePath: string, text: string): void {
  const target = join(root, ...relativePath.split("/"));
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, text, "utf8");
}

function writeJson(root: string, relativePath: string, value: unknown): void {
  writeText(root, relativePath, JSON.stringify(value, null, 2));
}

function unsignedBundle(): Record<string, unknown> {
  const evidence = new CampaignEvidence({
    schema: CAMPAIGN_MANIFEST_SCHEMA,
    campaign_id: "console-fixture",
    protocol: { protocol_id: "thermostability-reference-v1", version: "1.0.0", sha256: "a".repeat(64) },
    workcell_id: "reference-thermostability-cell",
    created_at: "2026-12-16T00:00:00.000Z",
    agent: "lab-console-test",
    provenance: "simulated",
  });
  evidence.append("measurement", { sample_id: "sample-a", value: 62.4, unit: "C" });
  evidence.seal({ scheme: "unsigned-dev" });
  return JSON.parse(JSON.stringify(evidence.toBundle())) as Record<string, unknown>;
}

function tamperedBundle(): Record<string, unknown> {
  const bundle = unsignedBundle() as any;
  bundle.events[0].payload.value = 99;
  return bundle as Record<string, unknown>;
}

function signedBundle(): Record<string, unknown> {
  const evidence = new CampaignEvidence({
    schema: CAMPAIGN_MANIFEST_SCHEMA,
    campaign_id: "console-signed-fixture",
    protocol: { protocol_id: "thermostability-reference-v1", version: "1.0.0", sha256: "a".repeat(64) },
    workcell_id: "reference-thermostability-cell",
    created_at: "2026-12-16T00:00:00.000Z",
    agent: "lab-console-test",
    provenance: "simulated",
  });
  evidence.append("measurement", { sample_id: "sample-a", value: 62.4, unit: "C" });
  evidence.seal({ scheme: "ed25519-v1", key: PRIVATE_KEY, keyId: "console-key-1" });
  return JSON.parse(JSON.stringify(evidence.toBundle())) as Record<string, unknown>;
}

function fixtureRoot(): string {
  const root = tempDir();
  writeJson(root, "workcells/alpha.json", WORKCELL_A);
  writeJson(root, "workcells/nested/beta.json", WORKCELL_B);
  writeJson(root, "protocols/thermo.json", { schema: "dirgha.lab.protocol/1", protocol_id: "thermo" });
  writeJson(root, "evidence/valid.json", unsignedBundle());
  writeJson(root, "evidence/tampered.json", tamperedBundle());
  writeJson(root, "evidence/signed.json", signedBundle());
  writeJson(root, "fleet/registry.json", { schema: "dirgha.lab.fleet-registry/1", members: [] });
  writeJson(root, "fleet/health.json", { schema: "dirgha.lab.fleet-health/1", passed: true });
  writeJson(root, "fleet/update-state.json", { schema: "dirgha.lab.fleet-update-state/1", members: [] });
  writeJson(root, "drivers/conformance.json", { schema: "dirgha.lab.driver-conformance/1", passed: true });
  writeJson(root, "drivers/certification.json", { schema: "dirgha.lab.driver-certification/1", certified: true });
  writeJson(root, "packs/reference.json", { schema: "dirgha.lab.protocol-pack/1", protocols: [] });
  writeJson(root, "notes/unrecognized.json", { hello: "world" });
  writeText(root, "notes/broken.json", "{ not json");
  writeText(root, "notes/ignored.txt", JSON.stringify(WORKCELL_A));
  writeJson(root, "node_modules/vendored/artifact.json", WORKCELL_A);
  return root;
}

async function startServer(options: ConsoleServerOptions): Promise<ConsoleServer> {
  const consoleServer = await createConsoleServer(options);
  runningServers.push(consoleServer);
  return consoleServer;
}

interface JsonResponse {
  readonly status: number;
  readonly body: any;
  readonly headers: Headers;
}

async function getJson(url: string): Promise<JsonResponse> {
  const response = await fetch(url);
  const body: unknown = await response.json();
  return { status: response.status, body, headers: response.headers };
}

function rawGet(target: string, headers: Record<string, string>): Promise<{ status: number; body: string }> {
  return new Promise((resolvePromise, rejectPromise) => {
    const request = httpRequest(target, { headers }, (response) => {
      let body = "";
      response.setEncoding("utf8");
      response.on("data", (chunk: string) => {
        body += chunk;
      });
      response.on("end", () => resolvePromise({ status: response.statusCode ?? 0, body }));
    });
    request.on("error", rejectPromise);
    request.end();
  });
}

afterEach(async () => {
  for (const server of runningServers.splice(0)) await server.close();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("console UI", () => {
  it("serves a self-contained HTML page with semantic landmarks", async () => {
    const consoleServer = await startServer({ root: fixtureRoot() });
    const response = await fetch(`${consoleServer.url}/`);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/html");
    const html = await response.text();
    for (const landmark of ["<header", "<nav", '<main id="main"', "<footer"]) {
      expect(html).toContain(landmark);
    }
    expect(html).toContain('class="skip-link"');
    expect(html).toContain('href="#main"');
    expect(html).toContain("/api/artifacts");
    expect(html).toContain("/api/evidence");
    // No external assets of any kind.
    expect(html).not.toMatch(/https?:\/\//);
    // ASCII only: no emoji or decorative unicode.
    expect(html).toMatch(/^[\x09\x0A\x0D\x20-\x7E]*$/);
  });

  it("answers health checks with the console identity", async () => {
    const consoleServer = await startServer({ root: tempDir() });
    const { status, body } = await getJson(`${consoleServer.url}/api/health`);
    expect(status).toBe(200);
    expect(body).toEqual({ ok: true, name: "@dirgha/lab-console", version: "0.1.0" });
  });
});

describe("artifact inventory", () => {
  it("classifies artifacts, counts categories and sorts by path", async () => {
    const root = fixtureRoot();
    const consoleServer = await startServer({ root });
    const { status, body } = await getJson(`${consoleServer.url}/api/artifacts`);
    expect(status).toBe(200);
    expect(body.ok).toBe(true);
    expect(body.root).toBe(resolve(root));
    expect(body.counts).toEqual(FIXTURE_COUNTS);

    const paths = body.artifacts.map((artifact: any) => String(artifact.path));
    expect(paths).toEqual([...paths].sort());
    expect(paths).toContain("evidence/valid.json");
    expect(paths.some((path: string) => path.startsWith("node_modules/"))).toBe(false);
    expect(paths).not.toContain("notes/broken.json");
    expect(paths).not.toContain("notes/ignored.txt");

    for (const artifact of body.artifacts) {
      expect(Object.keys(artifact).sort()).toEqual(["category", "path", "schema", "size"]);
      expect(artifact.size).toBeGreaterThan(0);
    }
  });

  it("returns a raw parsed JSON artifact", async () => {
    const consoleServer = await startServer({ root: fixtureRoot() });
    const { status, body, headers } = await getJson(
      `${consoleServer.url}/api/artifact?path=workcells/alpha.json`,
    );
    expect(status).toBe(200);
    expect(headers.get("content-type")).toContain("application/json");
    expect(body).toEqual(WORKCELL_A);
  });

  it("returns 400 when the path parameter is missing or empty", async () => {
    const consoleServer = await startServer({ root: fixtureRoot() });
    for (const suffix of ["/api/artifact", "/api/artifact?path=", "/api/evidence"]) {
      const { status, body } = await getJson(`${consoleServer.url}${suffix}`);
      expect(status).toBe(400);
      expect(body).toMatchObject({ ok: false, error: "missing_path" });
    }
  });

  it("returns 403 for plain traversal attempts", async () => {
    const consoleServer = await startServer({ root: fixtureRoot() });
    for (const requested of ["../outside.json", "..\\outside.json", "nested/../../outside.json"]) {
      const { status, body } = await getJson(
        `${consoleServer.url}/api/artifact?path=${encodeURIComponent(requested)}`,
      );
      expect(status).toBe(403);
      expect(body).toMatchObject({ ok: false, error: "forbidden_path" });
    }
  });

  it("returns 403 for percent-encoded traversal attempts", async () => {
    const consoleServer = await startServer({ root: fixtureRoot() });
    for (const requested of ["%2e%2e%2foutside.json", "%2E%2E%2Foutside.json", "..%5Coutside.json"]) {
      const { status } = await getJson(`${consoleServer.url}/api/artifact?path=${requested}`);
      expect(status).toBe(403);
    }
    const evidence = await getJson(`${consoleServer.url}/api/evidence?path=%2e%2e%2foutside.json`);
    expect(evidence.status).toBe(403);
  });

  it("returns 403 for absolute paths", async () => {
    const consoleServer = await startServer({ root: fixtureRoot() });
    for (const requested of ["/etc/passwd", "C:\\Windows\\win.ini", "\\\\server\\share\\a.json"]) {
      const { status } = await getJson(
        `${consoleServer.url}/api/artifact?path=${encodeURIComponent(requested)}`,
      );
      expect(status).toBe(403);
    }
  });

  it("returns 404 for unknown, unclassified and unreadable artifacts", async () => {
    const consoleServer = await startServer({ root: fixtureRoot() });
    for (const requested of ["notes/unrecognized.json", "notes/broken.json", "missing.json"]) {
      const { status, body } = await getJson(
        `${consoleServer.url}/api/artifact?path=${encodeURIComponent(requested)}`,
      );
      expect(status).toBe(404);
      expect(body).toMatchObject({ ok: false, error: "not_found" });
    }
  });

  it("enforces the per-file size limit", async () => {
    const root = tempDir();
    writeJson(root, "small.json", WORKCELL_A);
    writeJson(root, "big.json", {
      ...WORKCELL_A,
      workcell_id: "cell-big",
      metadata: { padding: "x".repeat(4096) },
    });
    const consoleServer = await startServer({ root, maxFileBytes: 512 });

    const inventory = await getJson(`${consoleServer.url}/api/artifacts`);
    expect(inventory.body.artifacts.map((artifact: any) => artifact.path)).toEqual(["small.json"]);

    const big = await getJson(`${consoleServer.url}/api/artifact?path=big.json`);
    expect(big.status).toBe(404);
  });

  it("enforces the directory depth limit", async () => {
    const root = tempDir();
    writeJson(root, "zero.json", WORKCELL_A);
    writeJson(root, "a/shallow.json", WORKCELL_A);
    writeJson(root, "a/b/deep.json", WORKCELL_A);
    const consoleServer = await startServer({ root, maxDepth: 1 });

    const inventory = await getJson(`${consoleServer.url}/api/artifacts`);
    expect(inventory.body.artifacts.map((artifact: any) => artifact.path)).toEqual([
      "a/shallow.json",
      "zero.json",
    ]);
  });
});

describe("campaign evidence verification", () => {
  it("rejects unsigned evidence by default", async () => {
    const consoleServer = await startServer({ root: fixtureRoot() });
    const { status, body } = await getJson(
      `${consoleServer.url}/api/evidence?path=evidence/valid.json`,
    );
    expect(status).toBe(200);
    expect(body.ok).toBe(true);
    expect(body.verified).toBe(false);
    expect(body.trust).toBeNull();
    expect(body.errors.join(" ")).toContain("allowUnsigned");
  });

  it("verifies unsigned evidence only with explicit development opt-in", async () => {
    const consoleServer = await startServer({ root: fixtureRoot(), allowUnsigned: true });
    const { status, body } = await getJson(
      `${consoleServer.url}/api/evidence?path=evidence/valid.json`,
    );
    expect(status).toBe(200);
    expect(body).toEqual({
      ok: true,
      path: "evidence/valid.json",
      verified: true,
      trust: "unsigned-dev",
      errors: [],
    });
  });

  it("verifies Ed25519-signed evidence with a public key or trust store", async () => {
    const consoleServer = await startServer({ root: fixtureRoot(), publicKey: PUBLIC_KEY });
    const { status, body } = await getJson(
      `${consoleServer.url}/api/evidence?path=evidence/signed.json`,
    );
    expect(status).toBe(200);
    expect(body).toEqual({
      ok: true,
      path: "evidence/signed.json",
      verified: true,
      trust: "ed25519-v1",
      errors: [],
    });
    const storeServer = await startServer({
      root: fixtureRoot(),
      trustStore: {
        schema: "dirgha.lab.trust-store/1",
        keys: [{ key_id: "console-key-1", public_key: PUBLIC_KEY, status: "active" }],
      },
    });
    const stored = await getJson(`${storeServer.url}/api/evidence?path=evidence/signed.json`);
    expect(stored.body).toMatchObject({ verified: true, trust: "ed25519-v1" });
  });

  it("reports a tampered bundle as unverified with HTTP 200", async () => {
    const consoleServer = await startServer({ root: fixtureRoot(), allowUnsigned: true });
    const { status, body } = await getJson(
      `${consoleServer.url}/api/evidence?path=evidence/tampered.json`,
    );
    expect(status).toBe(200);
    expect(body.ok).toBe(true);
    expect(body.path).toBe("evidence/tampered.json");
    expect(body.verified).toBe(false);
    expect(body.trust).toBeNull();
    expect(body.errors.length).toBeGreaterThan(0);
  });

  it("returns 404 for evidence requests on non-evidence artifacts", async () => {
    const consoleServer = await startServer({ root: fixtureRoot() });
    for (const requested of ["workcells/alpha.json", "missing.json"]) {
      const { status, body } = await getJson(
        `${consoleServer.url}/api/evidence?path=${encodeURIComponent(requested)}`,
      );
      expect(status).toBe(404);
      expect(body).toMatchObject({ ok: false, error: "not_found" });
    }
  });
});

describe("HTTP surface", () => {
  it("rejects non-GET methods with 405 and an Allow header", async () => {
    const consoleServer = await startServer({ root: fixtureRoot() });
    const response = await fetch(`${consoleServer.url}/api/health`, { method: "POST" });
    expect(response.status).toBe(405);
    expect(response.headers.get("allow")).toBe("GET");
    const body: any = await response.json();
    expect(body).toMatchObject({ ok: false, error: "method_not_allowed" });
  });

  it("returns JSON 404 for unknown routes", async () => {
    const consoleServer = await startServer({ root: fixtureRoot() });
    const { status, body, headers } = await getJson(`${consoleServer.url}/api/unknown`);
    expect(status).toBe(404);
    expect(headers.get("content-type")).toContain("application/json");
    expect(body).toMatchObject({ ok: false, error: "not_found" });
  });

  it("rejects requests carrying a foreign Host header", async () => {
    const consoleServer = await startServer({ root: fixtureRoot() });
    const { status, body } = await rawGet(`${consoleServer.url}/api/health`, { host: "evil.example" });
    expect(status).toBe(403);
    expect(JSON.parse(body)).toMatchObject({ ok: false, error: "forbidden_host" });
  });
});

describe("server lifecycle", () => {
  it("defaults to an ephemeral port on 127.0.0.1", async () => {
    const consoleServer = await startServer({ root: tempDir() });
    expect(consoleServer.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(Number(new URL(consoleServer.url).port)).toBeGreaterThan(0);
  });

  it("refuses to bind a non-loopback host", async () => {
    const root = tempDir();
    await expect(createConsoleServer({ root, host: "0.0.0.0" })).rejects.toThrow(/loopback-only/);
    await expect(createConsoleServer({ root, host: "example.com" })).rejects.toThrow(/loopback-only/);
  });

  it("closes cleanly and stops answering", async () => {
    const consoleServer = await createConsoleServer({ root: tempDir() });
    expect(consoleServer.server.listening).toBe(true);
    await consoleServer.close();
    expect(consoleServer.server.listening).toBe(false);
    await expect(fetch(`${consoleServer.url}/api/health`)).rejects.toThrow();
    // Closing twice is a no-op.
    await expect(consoleServer.close()).resolves.toBeUndefined();
  });
});

describe("CLI parsing", () => {
  it("accepts a root, port and host", () => {
    expect(parseCliArgs(["artifacts"])).toEqual({
      root: "artifacts",
      port: 0,
      allowUnsigned: false,
      help: false,
    });
    expect(parseCliArgs(["artifacts", "--allow-unsigned"])).toMatchObject({
      root: "artifacts",
      allowUnsigned: true,
    });
    expect(parseCliArgs(["artifacts", "--port", "8080", "--host", "::1"])).toMatchObject({
      root: "artifacts",
      port: 8080,
      host: "::1",
    });
    expect(parseCliArgs(["--help"]).help).toBe(true);
  });

  it("rejects missing roots, bad ports and unknown flags", () => {
    expect(() => parseCliArgs([])).toThrow(/root is required/);
    expect(() => parseCliArgs(["a", "--port", "nope"])).toThrow(/--port/);
    expect(() => parseCliArgs(["a", "--wat"])).toThrow(/Unknown option/);
  });
});
