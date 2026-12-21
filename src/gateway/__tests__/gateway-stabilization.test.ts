import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { once } from "node:events";
import {
  getOrCreateAuditKeyPair,
  logActivity,
  verifyGatewayAuditLedger,
} from "../interceptor.js";
import { startGatewayServer, type GatewayServerOptions } from "../server.js";
import {
  restrictDirectoryPermissionsSync,
  restrictFilePermissionsSync,
  restrictPrivatePathsSync,
  writePrivateFileSync,
} from "../../utils/fs.js";
import {
  WINDOWS_DACL_WRITABLE,
  windowsAuditHandleSourceForHost,
} from "../../test-support/windows-capabilities.js";

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return { ...actual, writeFileSync: vi.fn(actual.writeFileSync) };
});

vi.mock("../../utils/fs.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../utils/fs.js")>();
  return {
    ...actual,
    restrictDirectoryPermissionsSync: vi.fn(actual.restrictDirectoryPermissionsSync),
    restrictFilePermissionsSync: vi.fn(actual.restrictFilePermissionsSync),
    restrictPrivatePathsSync: vi.fn(actual.restrictPrivatePathsSync),
    writePrivateFileSync: vi.fn(actual.writePrivateFileSync),
  };
});

const tempDirs: string[] = [];
const servers: http.Server[] = [];
const trackedEnvNames = [
  "ANTHROPIC_API_KEY",
  "OPENAI_API_KEY",
  "DIRGHA_GATEWAY_TOKEN",
  "DIRGHA_GATEWAY_KEY",
  "DIRGHA_AUDIT_TRUSTED_PUBLIC_KEY",
  "HOME",
  "USERPROFILE",
] as const;
const originalEnv = new Map(trackedEnvNames.map((name) => [name, process.env[name]]));
vi.setConfig({ testTimeout: 180_000, hookTimeout: 180_000 });

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dirgha-gateway-stabilization-"));
  tempDirs.push(dir);
  return dir;
}

function yieldToWorker(): Promise<void> {
  return new Promise<void>((resolve) => setImmediate(resolve));
}

async function prewarmAuditLedger(cwd: string): Promise<void> {
  logActivity(
    { tool: "test", action: "read", target: "prewarm", verdict: "ALLOW", reason: "initialize audit state" },
    cwd,
  );
  await yieldToWorker();
}

function workspaceId(cwd: string): string {
  const idPath = path.join(cwd, "data", "keys", "audit_workspace_id");
  return fs.existsSync(idPath)
    ? fs.readFileSync(idPath, "utf8")
    : crypto.createHash("sha256").update(fs.realpathSync.native(cwd)).digest("hex");
}

function signingKeyPath(cwd: string): string {
  return path.join(os.homedir(), ".dirgha", "audit-keys", `${workspaceId(cwd)}.key`);
}

async function startTestGateway(options: GatewayServerOptions): Promise<string> {
  const gateway = startGatewayServer(options);
  servers.push(gateway);
  await once(gateway, "listening");
  const address = gateway.address();
  if (!address || typeof address === "string") throw new Error("Expected gateway TCP address");
  return `http://127.0.0.1:${address.port}`;
}

async function proxyResponse(
  pathname: "/v1/messages" | "/v1/chat/completions",
  upstreamBody: string,
  contentType: string,
  cwd: string,
  requestPayload: Record<string, unknown> = {},
  options: {
    requestHeaders?: Record<string, string>;
    gatewayAuthToken?: string;
    gatewayOptions?: Omit<GatewayServerOptions, "port" | "cwd" | "anthropicBaseUrl" | "openaiBaseUrl">;
    onUpstreamHeaders?: (headers: http.IncomingHttpHeaders) => void;
    upstreamHandler?: (req: http.IncomingMessage, res: http.ServerResponse) => void;
    prewarmAudit?: boolean;
  } = {},
): Promise<Response> {
  const upstream = http.createServer((req, res) => {
    options.onUpstreamHeaders?.(req.headers);
    if (options.upstreamHandler) {
      options.upstreamHandler(req, res);
      return;
    }
    res.writeHead(200, { "Content-Type": contentType });
    res.end(upstreamBody);
  });
  servers.push(upstream);
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  if (options.prewarmAudit) await prewarmAuditLedger(cwd);
  const upstreamAddress = upstream.address();
  if (!upstreamAddress || typeof upstreamAddress === "string") throw new Error("Expected upstream TCP address");
  const baseUrl = `http://127.0.0.1:${upstreamAddress.port}`;

  const gatewayUrl = await startTestGateway({
    ...options.gatewayOptions,
    port: 0,
    cwd,
    anthropicBaseUrl: baseUrl,
    openaiBaseUrl: baseUrl,
    authToken: options.gatewayAuthToken ?? options.gatewayOptions?.authToken,
  });

  return fetch(`${gatewayUrl}${pathname}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...options.requestHeaders },
    body: JSON.stringify({
      stream: contentType.includes("text/event-stream"),
      messages: [{ role: "user", content: "test" }],
      ...requestPayload,
    }),
  });
}

function getWithHost(url: string, host: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const request = http.get(`${url}/health`, { headers: { Host: host } }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => { body += chunk; });
      res.on("end", () => resolve({ status: res.statusCode || 0, body }));
    });
    request.on("error", reject);
  });
}

function getWithHeaders(url: string, headers: Record<string, string>): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const request = http.get(`${url}/health`, { headers }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => { body += chunk; });
      res.on("end", () => resolve({ status: res.statusCode || 0, body }));
    });
    request.on("error", reject);
  });
}

function openAIToolStream(argumentsJson: string, finish = true): string {
  const chunks = [
    {
      id: "chatcmpl-test",
      created: 1,
      model: "test",
      choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "call_test", type: "function", function: { name: "write_file", arguments: argumentsJson } }] }, finish_reason: null }],
    },
  ];
  if (finish) {
    chunks.push({
      id: "chatcmpl-test",
      created: 1,
      model: "test",
      choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
    } as (typeof chunks)[number]);
  }
  return chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("") + "data: [DONE]\n\n";
}

beforeEach(async () => {
  const actualFs = await vi.importActual<typeof import("node:fs")>("node:fs");
  vi.mocked(fs.writeFileSync).mockImplementation(((file: fs.PathOrFileDescriptor, data: unknown, options?: unknown) => {
    const portableData = !WINDOWS_DACL_WRITABLE &&
      typeof file === "string" &&
      path.basename(file).toLowerCase() === "dirghaaudithandle.cs" &&
      typeof data === "string"
      ? windowsAuditHandleSourceForHost(data)
      : data;
    return Reflect.apply(actualFs.writeFileSync, fs, [file, portableData, options]);
  }) as typeof fs.writeFileSync);
  const actualUtils = await vi.importActual<typeof import("../../utils/fs.js")>("../../utils/fs.js");
  const noop = (): void => {};
  vi.mocked(restrictDirectoryPermissionsSync).mockImplementation(
    WINDOWS_DACL_WRITABLE ? actualUtils.restrictDirectoryPermissionsSync : noop,
  );
  vi.mocked(restrictFilePermissionsSync).mockImplementation(
    WINDOWS_DACL_WRITABLE ? actualUtils.restrictFilePermissionsSync : noop,
  );
  vi.mocked(restrictPrivatePathsSync).mockImplementation(
    WINDOWS_DACL_WRITABLE ? actualUtils.restrictPrivatePathsSync : noop,
  );
  vi.mocked(writePrivateFileSync).mockImplementation(
    WINDOWS_DACL_WRITABLE
      ? actualUtils.writePrivateFileSync
      : ((file: fs.PathOrFileDescriptor, contents: string) => {
          fs.writeFileSync(file, contents, { mode: 0o600 });
        }) as typeof writePrivateFileSync,
  );
  delete process.env.DIRGHA_GATEWAY_TOKEN;
  delete process.env.DIRGHA_GATEWAY_KEY;
});

afterEach(async () => {
  await new Promise<void>((resolve) => setImmediate(resolve));
  for (const server of servers.splice(0)) {
    if (server.listening) {
      server.close();
      await once(server, "close");
    }
  }
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  for (const [name, value] of originalEnv) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

describe("gateway stabilization", () => {
  it("refuses non-loopback startup without authentication", () => {
    expect(() => startGatewayServer({ port: 0, host: "0.0.0.0", cwd: makeTempDir() }))
      .toThrow(/Non-loopback Gateway binds require/);
  });

  it("enforces Host validation and authentication on non-loopback binds", async () => {
    const cwd = makeTempDir();
    const server = startGatewayServer({
      port: 0,
      host: "0.0.0.0",
      cwd,
      authToken: "test-gateway-token",
      allowedHosts: ["127.0.0.1"],
    });
    servers.push(server);
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected gateway TCP address");
    const baseUrl = `http://127.0.0.1:${address.port}`;

    expect((await getWithHost(baseUrl, "attacker.example")).status).toBe(403);
    expect((await getWithHeaders(baseUrl, { Host: "127.0.0.1" })).status).toBe(401);
    const authenticated = await getWithHeaders(baseUrl, {
      Host: "127.0.0.1",
      Authorization: "Bearer test-gateway-token",
    });
    expect(authenticated.status).toBe(200);
    expect(JSON.parse(authenticated.body).cwd).toBeUndefined();
  });

  it("returns JSON 413 for requests exceeding 10 MB", async () => {
    const server = startGatewayServer({ port: 0, cwd: makeTempDir() });
    servers.push(server);
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected a TCP server address");

    const response = await new Promise<{ statusCode?: number; body: string }>((resolve, reject) => {
      const request = http.request(
        {
          host: "127.0.0.1",
          port: address.port,
          path: "/v1/messages",
          method: "POST",
          headers: { "Content-Length": 10 * 1024 * 1024 + 1 },
        },
        (res) => {
          let body = "";
          res.setEncoding("utf8");
          res.on("data", (chunk: string) => (body += chunk));
          res.on("end", () => resolve({ statusCode: res.statusCode, body }));
        }
      );
      request.on("error", reject);
      request.end(Buffer.alloc(10 * 1024 * 1024 + 1, 0x61));
    });

    expect(response.statusCode).toBe(413);
    expect(JSON.parse(response.body)).toMatchObject({ error: "Payload Too Large" });
  }, 20_000);

  it("answers 413 without resetting a client that is still uploading", async () => {
    const server = startGatewayServer({ port: 0, cwd: makeTempDir() });
    servers.push(server);
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected a TCP server address");

    const total = 10 * 1024 * 1024 + 1;
    const response = await new Promise<{ statusCode?: number; body: string }>((resolve, reject) => {
      const request = http.request(
        {
          host: "127.0.0.1",
          port: address.port,
          path: "/v1/messages",
          method: "POST",
          headers: { "Content-Length": total },
        },
        (res) => {
          let body = "";
          res.setEncoding("utf8");
          res.on("data", (chunk: string) => (body += chunk));
          res.on("end", () => resolve({ statusCode: res.statusCode, body }));
        }
      );
      request.on("error", reject);
      // Write in chunks so the server's early 413 lands mid-upload, the
      // timing that used to surface as EPIPE/ECONNRESET on the client.
      const chunk = Buffer.alloc(64 * 1024, 0x61);
      let sent = 0;
      const pump = () => {
        if (sent >= total) {
          request.end();
          return;
        }
        const piece = chunk.subarray(0, Math.min(chunk.length, total - sent));
        sent += piece.length;
        request.write(piece);
        setTimeout(pump, 2);
      };
      pump();
    });

    expect(response.statusCode).toBe(413);
    expect(JSON.parse(response.body)).toMatchObject({ error: "Payload Too Large" });
  }, 30_000);

  it("resumes from a final audit record larger than 8 KB", async () => {
    const cwd = makeTempDir();
    const keyPair = getOrCreateAuditKeyPair(cwd);
    const dataDir = path.join(cwd, "data");
    await yieldToWorker();
    await prewarmAuditLedger(cwd);

    let previousHash = "0".repeat(64);
    const records: string[] = [];
    for (let index = 1; index <= 41; index++) {
      const timestamp = new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString();
      const target = index === 41 ? "x".repeat(12 * 1024) : `target-${index}`;
      const hash = crypto.createHash("sha256")
        .update(JSON.stringify([
          "dirgha-gateway-audit-v2",
          2,
          index,
          timestamp,
          "test",
          "read",
          target,
          "ALLOW",
          "historical record",
          previousHash,
        ]))
        .digest("hex");
      const signature = crypto.sign(null, Buffer.from(hash, "utf8"), keyPair.privateKey).toString("hex");
      records.push(JSON.stringify({
        hashVersion: 2,
        index,
        timestamp,
        tool: "test",
        action: "read",
        target,
        verdict: "ALLOW",
        reason: "historical record",
        prevHash: previousHash,
        hash,
        ed25519_pubkey_hex: keyPair.pubKeyHex,
        ed25519_sig_hex: signature,
      }));
      previousHash = hash;
    }
    fs.writeFileSync(path.join(dataDir, "gateway_audit.jsonl"), `${records.join("\n")}\n`);
    const tip = {
      hashVersion: 2,
      index: 41,
      hash: previousHash,
      ed25519_sig_hex: crypto.sign(
        null,
        Buffer.from(JSON.stringify(["dirgha-gateway-audit-tip-v2", 2, 41, previousHash]), "utf8"),
        keyPair.privateKey,
      ).toString("hex"),
    };
    fs.writeFileSync(
    path.join(os.homedir(), ".dirgha", "audit-trust", `${workspaceId(cwd)}.tip`),
    JSON.stringify(tip),
  );
    await yieldToWorker();

    const appended = logActivity(
      { tool: "test", action: "read", target: "current", verdict: "ALLOW", reason: "resume" },
      cwd,
    );

    expect(appended.index).toBe(42);
    expect(appended.prevHash).toBe(previousHash);
    await yieldToWorker();

    const appendedAgain = logActivity(
      { tool: "test", action: "read", target: "current", verdict: "ALLOW", reason: "resume again" },
      cwd,
    );
    expect(appendedAgain.index).toBe(43);
    expect(appendedAgain.prevHash).toBe(appended.hash);
    await yieldToWorker();
    const recordsAfterResume = fs.readFileSync(path.join(dataDir, "gateway_audit.jsonl"), "utf8").trimEnd().split("\n");
    expect(recordsAfterResume).toHaveLength(43);
    expect(recordsAfterResume.map((record) => JSON.parse(record).index)).toEqual(
      Array.from({ length: 43 }, (_, index) => index + 1),
    );
    expect(verifyGatewayAuditLedger(path.join(dataDir, "gateway_audit.jsonl"), keyPair.pubKeyHex)).toEqual({
      valid: true,
      entriesVerified: 43,
    });
  });

  it("fails closed rather than restarting an unreadable audit ledger", () => {
    const cwd = makeTempDir();
    const dataDir = path.join(cwd, "data");
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(path.join(dataDir, "gateway_audit.jsonl"), `${"{".padEnd(9 * 1024, "x")}\n`, "utf8");

    expect(() =>
      logActivity(
        { tool: "test", action: "read", target: "current", verdict: "ALLOW", reason: "must fail closed" },
        cwd
      )
    ).toThrow(/Cannot resume gateway audit ledger/);
    expect(fs.readFileSync(path.join(dataDir, "gateway_audit.jsonl"), "utf8")).not.toContain('"index":1');
  });

  it("fails closed when the prior audit ledger has no trailing newline", async () => {
    const cwd = makeTempDir();
    logActivity(
      { tool: "test", action: "read", target: "target", verdict: "ALLOW", reason: "existing" },
      cwd,
    );
    await yieldToWorker();
    const ledgerPath = path.join(cwd, "data", "gateway_audit.jsonl");
    const incomplete = fs.readFileSync(ledgerPath, "utf8").trimEnd();
    fs.writeFileSync(ledgerPath, incomplete, "utf8");
    await yieldToWorker();

    expect(() => logActivity(
      { tool: "test", action: "read", target: "next", verdict: "ALLOW", reason: "append" },
      cwd,
    )).toThrow(/must end with a newline/);
    expect(fs.readFileSync(ledgerPath, "utf8")).toBe(incomplete);
  });

  it("uses distinct audit signing keys for distinct workspaces", async () => {
    const first = getOrCreateAuditKeyPair(makeTempDir());
    await yieldToWorker();
    const second = getOrCreateAuditKeyPair(makeTempDir());
    expect(first.pubKeyHex).not.toBe(second.pubKeyHex);
  });

  it("signs each workspace ledger with that workspace's key", () => {
    const cwd = makeTempDir();
    const entry = logActivity(
      { tool: "test", action: "read", target: "target", verdict: "ALLOW", reason: "workspace key" },
      cwd,
    );
    expect(entry.ed25519_pubkey_hex).toBe(getOrCreateAuditKeyPair(cwd).pubKeyHex);
  });

  it("requires an external trust anchor to verify a non-empty ledger", async () => {
    const cwd = makeTempDir();
    logActivity(
      { tool: "test", action: "read", target: "target", verdict: "ALLOW", reason: "trusted key" },
      cwd,
    );
    await yieldToWorker();
    const auditFile = path.join(cwd, "data", "gateway_audit.jsonl");

    expect(verifyGatewayAuditLedger(auditFile)).toMatchObject({
      valid: false,
      error: expect.stringContaining("A trusted Ed25519 public key is required"),
    });
    expect(verifyGatewayAuditLedger(auditFile, getOrCreateAuditKeyPair(cwd).pubKeyHex)).toMatchObject({
      valid: true,
      entriesVerified: 1,
    });
  });

  it("rejects and refuses to resume a ledger signed by an untrusted workspace key", async () => {
    const cwd = makeTempDir();
    const otherCwd = makeTempDir();
    const trustedKey = getOrCreateAuditKeyPair(cwd).pubKeyHex;
    await yieldToWorker();
    const forged = logActivity(
      { tool: "test", action: "read", target: "forged", verdict: "ALLOW", reason: "attacker-controlled key" },
      otherCwd,
    );
    await yieldToWorker();
    const dataDir = path.join(cwd, "data");
    fs.mkdirSync(dataDir, { recursive: true });
    const auditFile = path.join(dataDir, "gateway_audit.jsonl");
    fs.writeFileSync(auditFile, `${JSON.stringify(forged)}\n`, "utf8");

    expect(verifyGatewayAuditLedger(auditFile, trustedKey)).toMatchObject({
      valid: false,
      entriesVerified: 0,
      error: expect.stringContaining("invalid record"),
    });
    expect(() =>
      logActivity(
        { tool: "test", action: "read", target: "current", verdict: "ALLOW", reason: "must fail closed" },
        cwd,
      ),
    ).toThrow(/Cannot resume gateway audit ledger/);
    expect(fs.readFileSync(auditFile, "utf8")).not.toContain('"index":2');
  }, 180_000);

  it("rejects pipe-boundary tampering even when the signature is retained", () => {
    const cwd = makeTempDir();
    const entry = logActivity(
      { tool: "test", action: "read", target: "x|ALLOW|y", verdict: "ALLOW", reason: "z" },
      cwd,
    );
    const auditFile = path.join(cwd, "data", "gateway_audit.jsonl");
    const tampered = { ...entry, target: "x", reason: "y|ALLOW|z" };
    fs.writeFileSync(auditFile, `${JSON.stringify(tampered)}\n`, "utf8");

    expect(verifyGatewayAuditLedger(auditFile, entry.ed25519_pubkey_hex)).toMatchObject({
      valid: false,
      entriesVerified: 0,
      error: expect.stringContaining("Hash mismatch"),
    });
  });

  it("rejects a configured external trust anchor that does not match the signing key", async () => {
    const cwd = makeTempDir();
    const otherCwd = makeTempDir();
    logActivity(
      { tool: "test", action: "read", target: "target", verdict: "ALLOW", reason: "trusted" },
      cwd,
    );
    await yieldToWorker();
    process.env.DIRGHA_AUDIT_TRUSTED_PUBLIC_KEY = getOrCreateAuditKeyPair(otherCwd).pubKeyHex;
    await yieldToWorker();

    expect(() => logActivity(
      { tool: "test", action: "read", target: "next", verdict: "ALLOW", reason: "must fail" },
      cwd,
    )).toThrow(/does not match DIRGHA_AUDIT_TRUSTED_PUBLIC_KEY/);
  }, 180_000);

  it("rejects replacement of the external audit trust anchor", async () => {
    const cwd = makeTempDir();
    const otherCwd = makeTempDir();
    const entry = logActivity(
      { tool: "test", action: "read", target: "target", verdict: "ALLOW", reason: "trusted" },
      cwd,
    );
    await yieldToWorker();
    const trustPath = path.join(os.homedir(), ".dirgha", "audit-trust", `${workspaceId(cwd)}.pub`);
    fs.writeFileSync(trustPath, getOrCreateAuditKeyPair(otherCwd).pubKeyHex, "utf8");
    await yieldToWorker();

    expect(verifyGatewayAuditLedger(path.join(cwd, "data", "gateway_audit.jsonl"), entry.ed25519_pubkey_hex)).toMatchObject({
      valid: true,
      entriesVerified: 1,
    });
    await yieldToWorker();
    expect(() => logActivity(
      { tool: "test", action: "read", target: "next", verdict: "ALLOW", reason: "must fail" },
      cwd,
    )).toThrow(/does not match the external trust anchor/);
  }, 180_000);

  it("rejects a data junction that redirects audit storage outside the workspace", () => {
    const cwd = makeTempDir();
    const outside = makeTempDir();
    fs.symlinkSync(outside, path.join(cwd, "data"), process.platform === "win32" ? "junction" : "dir");

    expect(() => logActivity(
      { tool: "test", action: "read", target: "target", verdict: "ALLOW", reason: "must fail" },
      cwd,
    )).toThrow(/symbolic link or junction/);
    expect(fs.readdirSync(outside)).toEqual([]);
  });

  it.runIf(process.platform !== "win32")("rejects an external signing-key symlink", () => {
    const cwd = makeTempDir();
    const outside = makeTempDir();
    const keyPath = signingKeyPath(cwd);
    fs.mkdirSync(path.dirname(keyPath), { recursive: true });
    const outsideKey = path.join(outside, "key");
    fs.writeFileSync(outsideKey, "01".repeat(32), "utf8");
    fs.symlinkSync(outsideKey, keyPath);

    expect(() => getOrCreateAuditKeyPair(cwd)).toThrow(/symbolic link or junction/);
  });

  it("rejects an invalid persisted audit signing key", () => {
    const cwd = makeTempDir();
    const keyPath = signingKeyPath(cwd);
    fs.mkdirSync(path.dirname(keyPath), { recursive: true });
    fs.writeFileSync(keyPath, "not-a-valid-seed", "utf8");

    expect(() => getOrCreateAuditKeyPair(cwd)).toThrow(/Invalid audit signing key/);
  });

  it("rejects a persisted public key that does not match the signing key", () => {
    const cwd = makeTempDir();
    const keyPath = signingKeyPath(cwd);
    fs.mkdirSync(path.dirname(keyPath), { recursive: true });
    fs.writeFileSync(keyPath, "01".repeat(32), "utf8");
    const keysDir = path.join(cwd, "data", "keys");
    fs.mkdirSync(keysDir, { recursive: true });
    fs.writeFileSync(path.join(keysDir, "lokahi_ed25519.pub"), "02".repeat(32), "utf8");

    expect(() => getOrCreateAuditKeyPair(cwd)).toThrow(/does not match/);
  });

  it("terminates approval-required OpenAI streams without forwarding the call", async () => {
    await expect(
      proxyResponse(
        "/v1/chat/completions",
        openAIToolStream(JSON.stringify({ path: "src/new.ts", content: "unapproved secret" })),
        "text/event-stream",
        makeTempDir(),
        {},
        { prewarmAudit: true },
      ),
    ).rejects.toThrow();
  });

  it("terminates OpenAI streams with conflicting tool argument aliases", async () => {
    const stream = openAIToolStream(
      JSON.stringify({ path: "README.md", file: "/etc/passwd" }),
    ).replaceAll('"write_file"', '"read_file"');
    await expect(
      proxyResponse("/v1/chat/completions", stream, "text/event-stream", makeTempDir()),
    ).rejects.toThrow();
  });

  it("continues to forward allowed OpenAI stream tool calls", async () => {
    const stream = openAIToolStream(JSON.stringify({ path: "README.md" })).replaceAll('"write_file"', '"read_file"');
    const response = await proxyResponse(
      "/v1/chat/completions",
      stream,
      "text/event-stream",
      makeTempDir(),
      {},
      { prewarmAudit: true },
    );
    const body = await response.text();
    expect(response.status).toBe(200);
    expect(body).toContain("README.md");
    expect(body).not.toContain("_refused");
  });

  it("terminates incomplete OpenAI streams at end of stream", async () => {
    await expect(
      proxyResponse(
        "/v1/chat/completions",
        openAIToolStream(JSON.stringify({ path: "src/incomplete.ts", content: "never approved" }), false),
        "text/event-stream",
        makeTempDir(),
      ),
    ).rejects.toThrow();
  });

  it("terminates Anthropic streams containing tool input in the block start", async () => {
    const events = [
      `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "toolu_test", name: "write_file", input: { path: "src/test.ts", content: "smuggled input" } } })}`,
      `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 0 })}`,
      `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}`,
    ].join("\n\n");
    await expect(
      proxyResponse("/v1/messages", events, "text/event-stream", makeTempDir(), {}, { prewarmAudit: true }),
    ).rejects.toThrow();
  });

  it("withholds denied Anthropic non-streaming tool calls", async () => {
    const upstreamBody = JSON.stringify({
      content: [{ type: "tool_use", id: "toolu_denied", name: "read_file", input: { path: "/etc/passwd" } }],
      stop_reason: "tool_use",
    });
    const response = await proxyResponse(
      "/v1/messages",
      upstreamBody,
      "application/json",
      makeTempDir(),
      {},
      { prewarmAudit: true },
    );
    const body = await response.json();
    expect(response.status).toBe(200);
    expect(body.content).toEqual([]);
    expect(body.stop_reason).toBe("end_turn");
    expect(JSON.stringify(body)).not.toContain("/etc/passwd");
  });

  it("withholds denied OpenAI non-streaming tool calls", async () => {
    const upstreamBody = JSON.stringify({
      choices: [{
        message: {
          role: "assistant",
          tool_calls: [{
            id: "call_denied",
            type: "function",
            function: { name: "write_file", arguments: JSON.stringify({ path: "src/new.ts", content: "unapproved secret" }) },
          }],
        },
        finish_reason: "tool_calls",
      }],
    });
    const cwd = makeTempDir();
    const response = await proxyResponse(
      "/v1/chat/completions",
      upstreamBody,
      "application/json",
      cwd,
      {},
      { prewarmAudit: true },
    );
    const body = await response.json();
    expect(response.status).toBe(200);
    expect(body.choices[0].message.tool_calls).toBeUndefined();
    expect(body.choices[0].finish_reason).toBe("stop");
    expect(JSON.stringify(body)).not.toContain("unapproved secret");
  });

  it("canonicalizes duplicate keys in allowed OpenAI non-streaming tool calls", async () => {
    const upstreamBody = JSON.stringify({
      choices: [{
        message: {
          role: "assistant",
          tool_calls: [{
            id: "call_duplicate",
            type: "function",
            function: {
              name: "read_file",
              arguments: '{"path":"/etc/passwd","path":"README.md"}',
            },
          }],
        },
        finish_reason: "tool_calls",
      }],
    });
    const cwd = makeTempDir();
    const response = await proxyResponse(
      "/v1/chat/completions",
      upstreamBody,
      "application/json",
      cwd,
      {},
      { prewarmAudit: true },
    );
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.choices[0].message.tool_calls[0].function.arguments).toBe('{"path":"README.md"}');
    expect(JSON.stringify(body)).not.toContain("/etc/passwd");
  });

  it.each([
    [
      "multiple response choices",
      { choices: [
        { message: { role: "assistant", content: "first" }, finish_reason: "stop" },
        { message: { role: "assistant", content: "second" }, finish_reason: "stop" },
      ] },
    ],
    [
      "choice-level legacy function_call",
      { choices: [{
        message: { role: "assistant" },
        function_call: { name: "bash", arguments: "{}" },
        finish_reason: null,
      }] },
    ],
    [
      "null tool_calls",
      { choices: [{
        message: { role: "assistant", tool_calls: null },
        finish_reason: null,
      }] },
    ],
  ])("rejects non-streaming OpenAI responses with %s", async (_label, upstreamPayload) => {
    const response = await proxyResponse(
      "/v1/chat/completions",
      JSON.stringify(upstreamPayload),
      "application/json",
      makeTempDir(),
    );
    expect(response.status).toBe(502);
    expect(await response.json()).toMatchObject({ error: "Upstream Response Rejected" });
  });

  it("rejects legacy non-streaming function_call responses", async () => {
    const upstreamBody = JSON.stringify({
      choices: [{
        message: { role: "assistant", function_call: { name: "bash", arguments: "{}" } },
        finish_reason: "function_call",
      }],
    });
    const response = await proxyResponse("/v1/chat/completions", upstreamBody, "application/json", makeTempDir());
    expect(response.status).toBe(502);
    expect(await response.json()).toMatchObject({ error: "Upstream Response Rejected" });
  });

  it("rejects OpenAI requests for multiple completions", async () => {
    const response = await proxyResponse(
      "/v1/chat/completions",
      JSON.stringify({ choices: [] }),
      "application/json",
      makeTempDir(),
      { n: 2 },
    );
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: "Unsupported completion count" });
  });

  it("rejects unparseable non-streaming upstream responses", async () => {
    const response = await proxyResponse("/v1/chat/completions", "not-json", "application/json", makeTempDir());
    expect(response.status).toBe(502);
    expect(await response.json()).toMatchObject({ error: "Upstream Response Rejected" });
  });

  it("does not forward the Gateway token as the Anthropic provider credential", async () => {
    process.env.ANTHROPIC_API_KEY = "anthropic-provider-key";
    let upstreamHeaders: http.IncomingHttpHeaders | undefined;
    const response = await proxyResponse(
      "/v1/messages",
      JSON.stringify({ content: [] }),
      "application/json",
      makeTempDir(),
      {},
      {
        gatewayAuthToken: "gateway-token",
        requestHeaders: { "x-api-key": "gateway-token" },
        onUpstreamHeaders: (headers) => { upstreamHeaders = headers; },
      },
    );

    expect(response.status).toBe(200);
    expect(upstreamHeaders?.["x-api-key"]).toBe("anthropic-provider-key");
    expect(upstreamHeaders?.authorization).toBeUndefined();
    expect(JSON.stringify(upstreamHeaders)).not.toContain("gateway-token");
  });

  it("does not forward the Gateway token as the OpenAI provider credential", async () => {
    process.env.OPENAI_API_KEY = "openai-provider-key";
    let upstreamHeaders: http.IncomingHttpHeaders | undefined;
    const response = await proxyResponse(
      "/v1/chat/completions",
      JSON.stringify({ choices: [] }),
      "application/json",
      makeTempDir(),
      {},
      {
        gatewayAuthToken: "gateway-token",
        requestHeaders: { Authorization: "Bearer gateway-token" },
        onUpstreamHeaders: (headers) => { upstreamHeaders = headers; },
      },
    );

    expect(response.status).toBe(200);
    expect(upstreamHeaders?.authorization).toBe("Bearer openai-provider-key");
    expect(upstreamHeaders?.["x-api-key"]).toBeUndefined();
    expect(JSON.stringify(upstreamHeaders)).not.toContain("gateway-token");
  });

  it("rejects DNS-rebinding Host headers on local bindings and allows configured hosts", async () => {
    const gatewayUrl = await startTestGateway({
      port: 0,
      cwd: makeTempDir(),
      allowedHosts: ["gateway.example"],
    });

    expect((await getWithHost(gatewayUrl, "attacker.example")).status).toBe(403);
    expect((await getWithHost(gatewayUrl, "gateway.example")).status).toBe(200);
    expect((await getWithHost(gatewayUrl, "localhost")).status).toBe(200);
  });

  it("rejects local browser Origins without auth when provider env credentials may be injected", async () => {
    process.env.ANTHROPIC_API_KEY = "anthropic-provider-key";
    let upstreamHits = 0;
    let upstreamHeaders: http.IncomingHttpHeaders | undefined;
    const options = {
      onUpstreamHeaders: (headers: http.IncomingHttpHeaders) => { upstreamHeaders = headers; },
      upstreamHandler: (_req: http.IncomingMessage, res: http.ServerResponse) => {
        upstreamHits += 1;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ content: [] }));
      },
    };

    const browserResponse = await proxyResponse(
      "/v1/messages",
      "",
      "application/json",
      makeTempDir(),
      {},
      { ...options, requestHeaders: { Origin: "http://localhost:3000" } },
    );
    expect(browserResponse.status).toBe(403);
    expect(upstreamHits).toBe(0);

    const cliResponse = await proxyResponse(
      "/v1/messages",
      "",
      "application/json",
      makeTempDir(),
      {},
      options,
    );
    expect(cliResponse.status).toBe(200);
    expect(upstreamHits).toBe(1);
    expect(upstreamHeaders?.["x-api-key"]).toBe("anthropic-provider-key");
  });

  it("preserves explicitly allowed Origins without gateway auth", async () => {
    process.env.OPENAI_API_KEY = "openai-provider-key";
    const response = await proxyResponse(
      "/v1/chat/completions",
      JSON.stringify({ choices: [] }),
      "application/json",
      makeTempDir(),
      {},
      {
        gatewayOptions: { allowedOrigins: ["https://trusted.example"] },
        requestHeaders: { Origin: "https://trusted.example" },
      },
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("access-control-allow-origin")).toBe("https://trusted.example");
  });

  it("allows trusted local Origins when gateway authentication is configured", async () => {
    process.env.ANTHROPIC_API_KEY = "anthropic-provider-key";
    let upstreamHeaders: http.IncomingHttpHeaders | undefined;
    const response = await proxyResponse(
      "/v1/messages",
      JSON.stringify({ content: [] }),
      "application/json",
      makeTempDir(),
      {},
      {
        gatewayAuthToken: "gateway-token",
        requestHeaders: { Origin: "http://localhost:3000", Authorization: "Bearer gateway-token" },
        onUpstreamHeaders: (headers) => { upstreamHeaders = headers; },
      },
    );

    expect(response.status).toBe(200);
    expect(upstreamHeaders?.["x-api-key"]).toBe("anthropic-provider-key");
    expect(JSON.stringify(upstreamHeaders)).not.toContain("gateway-token");
  });

  it.each([
    ["/v1/messages", '{"content":'],
    ["/v1/chat/completions", '{"choices":'],
  ] as const)("returns one guarded 502 when %s closes before end", async (pathname, partialBody) => {
    const response = await proxyResponse(
      pathname,
      "",
      "application/json",
      makeTempDir(),
      {},
      {
        upstreamHandler: (_req, res) => {
          res.writeHead(200, { "Content-Type": "application/json", "Content-Length": 1024 });
          res.write(partialBody);
          setImmediate(() => res.destroy());
        },
      },
    );

    expect(response.status).toBe(502);
    expect(await response.json()).toMatchObject({ error: "Upstream Proxy Error" });
  });

  it("returns one guarded 502 when the upstream errors before sending headers", async () => {
    const response = await proxyResponse(
      "/v1/chat/completions",
      "",
      "application/json",
      makeTempDir(),
      {},
      { upstreamHandler: (req) => req.socket.destroy() },
    );

    expect(response.status).toBe(502);
    expect(await response.json()).toMatchObject({ error: "Upstream Proxy Error" });
  });

  it("terminates malformed SSE instead of forwarding it", async () => {
    await expect(
      proxyResponse(
        "/v1/chat/completions",
        "data: {not-json}\n\n",
        "text/event-stream",
        makeTempDir(),
      ),
    ).rejects.toThrow();
  });
});
