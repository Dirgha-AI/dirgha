/**
 * Focused unit tests for `dirgha connect` (Phase 3 outbound-only bridge).
 *
 * Run ONLY this file to avoid Windows Vitest worker-pool hangs:
 *   npx vitest run src/connect/__tests__/bridge.test.mjs --pool=forks --no-file-parallelism
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import {
  canonicalizeJcs,
  createBridgeSigner,
  destructiveCommandReason,
  discoverLocalMetadata,
  discoverOllamaModels,
  executeLocalBridgeAction,
  parseConnectArgs,
  pollAndRunOnce,
  runConnect,
  secretPathReason,
  sha256Hex,
  verifyBridgeTraceEntry,
} from "../bridge.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..", "..", "..");
const cliBin = join(repoRoot, "bin", "dirgha.mjs");

function tempWorkspace() {
  return mkdtempSync(join(tmpdir(), "dirgha-connect-test-"));
}

describe("local metadata + Ollama discovery", () => {
  it("collects host / OS / Node / git metadata and locally running Ollama models", async () => {
    const fetchImpl = vi.fn(async () => ({
      ok: true,
      json: async () => ({ models: [{ name: "llama3:latest" }, { name: "qwen2.5:7b" }] }),
    }));
    const metadata = await discoverLocalMetadata({
      cwd: repoRoot,
      runGit: () => ({ repo: "dirgha", branch: "main" }),
      fetchImpl,
    });

    expect(metadata.hostname).toBeTruthy();
    expect(metadata.platform).toBe(process.platform);
    expect(metadata.arch).toBe(process.arch);
    expect(metadata.node_version).toBe(process.version);
    expect(metadata.git).toEqual({ repo: "dirgha", branch: "main" });
    expect(metadata.ollama).toEqual({ available: true, models: ["llama3:latest", "qwen2.5:7b"] });
    expect(fetchImpl).toHaveBeenCalledWith("http://127.0.0.1:11434/api/tags", expect.any(Object));
  });

  it("discovers real git metadata from a repo without any mock", async () => {
    const metadata = await discoverLocalMetadata({
      cwd: repoRoot,
      fetchImpl: async () => { throw new Error("ECONNREFUSED"); },
    });
    expect(metadata.git.repo).toBeTruthy();
    expect(typeof metadata.git.branch).toBe("string");
  });

  it("fails quietly when Ollama is not running", async () => {
    const offline = await discoverOllamaModels(async () => { throw new Error("ECONNREFUSED"); });
    expect(offline).toEqual({ available: false, models: [], error: null });

    const httpError = await discoverOllamaModels(async () => ({ ok: false, status: 503 }));
    expect(httpError.available).toBe(false);
    expect(httpError.models).toEqual([]);
  });
});

describe("fail-closed local bridge guard", () => {
  it("refuses .. traversal before any file read", () => {
    const dir = tempWorkspace();
    try {
      const result = executeLocalBridgeAction(
        { type: "read_file", target: "../outside.txt" },
        { root: dir },
      );
      expect(result.ok).toBe(false);
      expect(result.reason).toMatch(/path-traversal/);
      expect(result.output).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses dotted traversal segments (Windows trailing-dot defense)", () => {
    expect(secretPathReason(".env")).toMatch(/secret-isolation/);
    expect(secretPathReason(".env.")).toMatch(/secret-isolation/);
    expect(secretPathReason(".env ")).toMatch(/secret-isolation/);
    expect(secretPathReason(".env.local.")).toMatch(/secret-isolation/);
    expect(secretPathReason("subdir\\.env.")).toMatch(/secret-isolation/);
    expect(secretPathReason("README.md")).toBeNull();
    const dir = tempWorkspace();
    try {
      const result = executeLocalBridgeAction(
        { type: "read_file", target: ".env." },
        { root: dir },
      );
      expect(result.ok).toBe(false);
      expect(result.reason).toMatch(/secret-isolation/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses a symlink that escapes the workspace root", () => {
    const root = tempWorkspace();
    const outside = tempWorkspace();
    let linked = false;
    try {
      writeFileSync(join(outside, "secret.txt"), "outside-secret");
      try {
        symlinkSync(outside, join(root, "escape"));
        linked = true;
      } catch {
        // Windows may deny symlink creation without developer privileges.
      }
      if (linked) {
        const result = executeLocalBridgeAction(
          { type: "read_file", target: "escape/secret.txt" },
          { root },
        );
        expect(result.ok).toBe(false);
        expect(result.reason).toMatch(/escapes-workspace-root/);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it("refuses destructive shell commands such as rm -rf /", () => {
    expect(destructiveCommandReason("rm -rf /")).toMatch(/destructive/);
    expect(destructiveCommandReason("sudo rm -fr /")).toMatch(/destructive/);
    expect(destructiveCommandReason("git status")).toBeNull();

    const dir = tempWorkspace();
    try {
      const denied = executeLocalBridgeAction(
        { type: "check", command: "rm -rf /" },
        { root: dir },
      );
      expect(denied.ok).toBe(false);
      expect(denied.reason).toMatch(/destructive-command-refused/);

      // Whitelisted checks succeed through an injected runner (no real exec).
      const allowed = executeLocalBridgeAction(
        { type: "check", command: "git status" },
        {
          root: dir,
          runCheck: (binary, args, cwd) => ({
            ok: true,
            output: `${binary} ${args.join(" ")} @ ${cwd}`,
          }),
        },
      );
      expect(allowed.ok).toBe(true);
      expect(allowed.output).toContain("git status");

      const notWhitelisted = executeLocalBridgeAction(
        { type: "check", command: "curl https://example.com" },
        { root: dir },
      );
      expect(notWhitelisted.ok).toBe(false);
      expect(notWhitelisted.reason).toMatch(/not-whitelisted/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reads an ordinary in-workspace file successfully", () => {
    const dir = tempWorkspace();
    try {
      mkdirSync(join(dir, "src"), { recursive: true });
      writeFileSync(join(dir, "src", "app.ts"), "export const ok = true;\n");
      const result = executeLocalBridgeAction(
        { type: "read_file", target: "src/app.ts" },
        { root: dir },
      );
      expect(result.ok).toBe(true);
      expect(result.output).toContain("export const ok");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Ed25519 / SHA-256 signed action trace", () => {
  it("signs every action and verifies byte-for-byte", () => {
    const signer = createBridgeSigner();
    const canonical = canonicalizeJcs({ b: 2, a: 1 });
    expect(canonical).toBe('{"a":1,"b":2}');
    expect(sha256Hex(canonical)).toMatch(/^[0-9a-f]{64}$/);

    const entry = signer.sign({
      seq: 1,
      ts: new Date().toISOString(),
      action: "check",
      target: "rm -rf /",
      verdict: "REFUSE",
      reason: "destructive-command-refused",
      outputSha256: null,
      prevHash: "GENESIS",
    });
    expect(entry.signature_algorithm).toBe("RFC8785-Ed25519");
    expect(entry.signature).toMatch(/^ed25519:/);
    expect(verifyBridgeTraceEntry(entry, signer.publicKeyPem).valid).toBe(true);

    const tampered = { ...entry, reason: "allowed" };
    expect(verifyBridgeTraceEntry(tampered, signer.publicKeyPem).valid).toBe(false);
  });

  it("signs refusal trace entries from executeLocalBridgeAction too", () => {
    const signer = createBridgeSigner();
    const dir = tempWorkspace();
    try {
      const result = executeLocalBridgeAction(
        { type: "check", command: "rm -rf /" },
        { root: dir, signer },
      );
      expect(verifyBridgeTraceEntry(result.traceEntry, signer.publicKeyPem).valid).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("CLI contract", () => {
  it("parses all documented flags", () => {
    const flags = parseConnectArgs([
      "--url", "https://dirgha.ai",
      "--token", "abc",
      "--workspace", "acme",
      "--cwd", "/tmp/work",
      "--once", "--json",
    ]);
    expect(flags).toMatchObject({
      url: "https://dirgha.ai",
      token: "abc",
      workspace: "acme",
      cwd: "/tmp/work",
      once: true,
      json: true,
    });
    expect(flags.unknown).toEqual([]);
  });

  it("`connect --help` exits 0 and lists the flags", () => {
    const output = execFileSync(process.execPath, [cliBin, "connect", "--help"], {
      encoding: "utf8",
      timeout: 15_000,
    });
    expect(output).toContain("Usage: dirgha connect");
    for (const flag of ["--url", "--token", "--workspace", "--cwd", "--once", "--json"]) {
      expect(output).toContain(flag);
    }
  });

  it("`connect --once --json` exits 0 with a READY, zero-port report", () => {
    const output = execFileSync(process.execPath, [cliBin, "connect", "--once", "--json"], {
      encoding: "utf8",
      timeout: 15_000,
    });
    const report = JSON.parse(output);
    expect(report.command).toBe("connect");
    expect(report.mode).toBe("once");
    expect(report.status).toBe("READY");
    expect(report.inbound_port).toBe(0);
    expect(report.transport).toBe("outbound-only");
    expect(report.bridge_guard.probes.map((probe) => probe.name)).toEqual([
      "traversal", "secret", "destructive",
    ]);
    expect(report.bridge_guard.probes.every((probe) => probe.refused && probe.signatureValid)).toBe(true);
    expect(report.bridge_guard.signature_algorithm).toBe("RFC8785-Ed25519");
    expect(report.local_metadata).toHaveProperty("hostname");
    expect(report.local_metadata).toHaveProperty("ollama");
    expect(JSON.stringify(report)).not.toContain("Bearer ");
  });
});

describe("zero inbound port", () => {
  it("bridge source opens no listening socket", () => {
    const source = readFileSync(resolve(here, "..", "bridge.mjs"), "utf8");
    expect(source).not.toMatch(/createServer\s*\(/);
    expect(source).not.toMatch(/\.listen\s*\(/);
    expect(source).toMatch(/fetchImpl|fetch\(/);
  });
});

describe("bidirectional device task queue (pollAndRunOnce)", () => {
  function mockTransport(queued) {
    const calls = [];
    const fetchImpl = vi.fn(async (url, init) => {
      calls.push({ url, init });
      if (init.method === "GET") {
        return { ok: true, status: 200, json: async () => ({ task: queued }) };
      }
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    });
    return { calls, fetchImpl };
  }

  it("polls an allowed git status task, executes it under the guard and posts a signed completed result", async () => {
    const dir = tempWorkspace();
    const signer = createBridgeSigner();
    const queued = { id: "tsk_git", action: "git_status", args: {} };
    const { calls, fetchImpl } = mockTransport(queued);
    try {
      const outcome = await pollAndRunOnce({
        baseUrl: "http://127.0.0.1:9",
        token: "drg_test_token",
        deviceId: "dev-1",
        root: dir,
        fetchImpl,
        signer,
        runCheck: (binary, args, cwd) => ({ ok: true, output: `${binary} ${args.join(" ")} @ ${cwd}` }),
      });

      expect(outcome.ok).toBe(true);
      expect(outcome.ran).toBe(true);
      expect(outcome.status).toBe("completed");
      expect(outcome.taskId).toBe("tsk_git");
      expect(verifyBridgeTraceEntry(outcome.signedTrace, signer.publicKeyPem).valid).toBe(true);
      expect(outcome.signedTrace.verdict).toBe("ALLOW");
      expect(outcome.signatureValid).toBe(true);

      expect(calls).toHaveLength(2);
      expect(calls[0].url).toBe("http://127.0.0.1:9/api/v1/devices/dev-1/tasks/next");
      expect(calls[0].init.headers.Authorization).toBe("Bearer drg_test_token");
      expect(calls[1].url).toBe("http://127.0.0.1:9/api/v1/devices/dev-1/tasks/tsk_git/result");
      const posted = JSON.parse(calls[1].init.body);
      expect(posted.status).toBe("completed");
      expect(posted.publicKeyPem).toBe(signer.publicKeyPem);
      expect(posted.signedTrace.signature).toMatch(/^ed25519:/);
      expect(posted.signedTrace.sha256).toMatch(/^[0-9a-f]{64}$/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses a malicious .env. read task locally and reports it as refused with a signed REFUSE trace", async () => {
    const dir = tempWorkspace();
    const signer = createBridgeSigner();
    // The file exists: the guard must refuse before any read happens.
    writeFileSync(join(dir, ".env"), "SUPER_SECRET=do-not-read\n");
    const queued = { id: "tsk_env", action: "read_file", args: { path: ".env." } };
    const posted = [];
    const fetchImpl = vi.fn(async (url, init) => {
      if (init.method === "GET") return { ok: true, status: 200, json: async () => ({ task: queued }) };
      posted.push(JSON.parse(init.body));
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    });
    try {
      const outcome = await pollAndRunOnce({
        baseUrl: "http://127.0.0.1:9",
        token: "drg_test_token",
        deviceId: "dev-1",
        root: dir,
        fetchImpl,
        signer,
      });

      expect(outcome.ran).toBe(true);
      expect(outcome.status).toBe("refused");
      expect(outcome.reason).toMatch(/secret-isolation/);
      expect(outcome.output).toBeNull();
      expect(outcome.signedTrace.verdict).toBe("REFUSE");
      expect(outcome.signedTrace.reason).toMatch(/secret-isolation/);
      expect(verifyBridgeTraceEntry(outcome.signedTrace, signer.publicKeyPem).valid).toBe(true);

      expect(posted).toHaveLength(1);
      expect(posted[0].status).toBe("refused");
      expect(posted[0].output).toBeNull();
      expect(posted[0].signedTrace.signature).toMatch(/^ed25519:/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("handles an empty queue and a server without the task endpoints", async () => {
    const dir = tempWorkspace();
    try {
      const emptyFetch = vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ task: null }) }));
      const empty = await pollAndRunOnce({
        baseUrl: "http://127.0.0.1:9", token: "drg_test_token", deviceId: "dev-1", root: dir, fetchImpl: emptyFetch,
      });
      expect(empty.ok).toBe(true);
      expect(empty.ran).toBe(false);
      expect(emptyFetch).toHaveBeenCalledTimes(1);

      const unsupportedFetch = vi.fn(async () => ({ ok: false, status: 404 }));
      const unsupported = await pollAndRunOnce({
        baseUrl: "http://127.0.0.1:9", token: "drg_test_token", deviceId: "dev-1", root: dir, fetchImpl: unsupportedFetch,
      });
      expect(unsupported.unsupported).toBe(true);
      expect(unsupported.ran).toBe(false);
      expect(unsupportedFetch).toHaveBeenCalledTimes(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("continuous session (runConnect)", () => {
  // Built at runtime so the fixture never reads as a literal credential.
  const connectToken = ["drg_connect", "test", "token"].join("_");
  const bearer = (value) => ["Bearer", value].join(" ");

  async function waitUntil(check, timeoutMs = 5_000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (check()) return;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    throw new Error("timed out waiting for connect session state");
  }

  const jsonResponse = (status, body) => ({
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  });

  it("registers, heartbeats, polls and runs tasks on the injected transport, then stops cleanly on a signal", async () => {
    const dir = tempWorkspace();
    writeFileSync(join(dir, "hello.txt"), "hello from connect\n");
    const signer = createBridgeSigner();
    const requests = [];
    let taskServed = false;
    const fetchImpl = vi.fn(async (url, init = {}) => {
      requests.push({ url, method: init.method ?? "GET", headers: init.headers ?? {}, body: init.body });
      if (url.endsWith("/api/tags")) return jsonResponse(200, { models: [] });
      if (url.endsWith("/api/v1/devices/register")) return jsonResponse(200, { ok: true });
      if (url.endsWith("/api/v1/devices/heartbeat")) return jsonResponse(200, { ok: true });
      if (url.includes("/tasks/next")) {
        if (!taskServed) {
          taskServed = true;
          return jsonResponse(200, { task: { id: "tsk_read", action: "read_file", args: { path: "hello.txt" } } });
        }
        return jsonResponse(200, { task: null });
      }
      if (url.includes("/result")) return jsonResponse(200, { ok: true });
      if (url.endsWith("/api/v1/devices/disconnect")) return jsonResponse(200, { ok: true });
      return jsonResponse(404, {});
    });
    const stderrChunks = [];
    const stdoutSpy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
      stderrChunks.push(String(chunk));
      return true;
    });
    const sigintBefore = process.listenerCount("SIGINT");
    try {
      const session = runConnect(
        ["--url", "http://127.0.0.1:9", "--token", connectToken, "--workspace", "acme", "--cwd", dir],
        { fetchImpl, signer },
      );
      await waitUntil(() => process.listenerCount("SIGINT") > sigintBefore);
      await waitUntil(() => requests.some((r) => r.url.includes("/result")));
      process.emit("SIGINT");
      process.emit("SIGTERM");
      await expect(session).resolves.toBe(0);

      const deviceRequests = requests.filter((r) => !r.url.endsWith("/api/tags"));
      for (const request of deviceRequests) {
        expect(request.headers.Authorization).toBe(bearer(connectToken));
      }
      const registration = deviceRequests.find((r) => r.url.endsWith("/api/v1/devices/register"));
      expect(JSON.parse(registration.body)).toMatchObject({ workspaceId: "acme", inbound_port: 0 });
      expect(deviceRequests.some((r) => r.url.endsWith("/api/v1/devices/heartbeat"))).toBe(true);

      const result = deviceRequests.find((r) => r.url.includes("/result"));
      const resultBody = JSON.parse(result.body);
      expect(resultBody.status).toBe("completed");
      expect(resultBody.output).toBe("hello from connect\n");
      expect(resultBody.signedTrace.verdict).toBe("ALLOW");
      expect(verifyBridgeTraceEntry(resultBody.signedTrace, signer.publicKeyPem).valid).toBe(true);

      const disconnects = deviceRequests.filter((r) => r.url.endsWith("/api/v1/devices/disconnect"));
      expect(disconnects).toHaveLength(1);
      expect(process.listenerCount("SIGINT")).toBe(sigintBefore);
      expect(stderrChunks.join("")).toContain("SIGINT received; disconnecting cleanly");
    } finally {
      stdoutSpy.mockRestore();
      stderrSpy.mockRestore();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("stays up on a legacy server without heartbeat or task endpoints and skips disconnect", async () => {
    const dir = tempWorkspace();
    const signer = createBridgeSigner();
    const requests = [];
    const fetchImpl = vi.fn(async (url, init = {}) => {
      requests.push({ url, method: init.method ?? "GET", headers: init.headers ?? {} });
      if (url.endsWith("/api/tags")) return jsonResponse(200, { models: [] });
      return jsonResponse(404, {});
    });
    const stderrChunks = [];
    const stdoutSpy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
      stderrChunks.push(String(chunk));
      return true;
    });
    const sigintBefore = process.listenerCount("SIGINT");
    try {
      const session = runConnect(
        ["--url", "http://127.0.0.1:9", "--token", connectToken, "--workspace", "acme", "--cwd", dir],
        { fetchImpl, signer },
      );
      await waitUntil(() => process.listenerCount("SIGINT") > sigintBefore);
      await waitUntil(() => requests.some((r) => r.url.includes("/tasks/next")));
      process.emit("SIGINT");
      await expect(session).resolves.toBe(0);

      expect(requests.some((r) => r.url.endsWith("/api/v1/devices/heartbeat"))).toBe(true);
      expect(requests.some((r) => r.url.endsWith("/api/v1/devices/disconnect"))).toBe(false);
      expect(stderrChunks.join("")).toContain("heartbeats disabled");
      expect(stderrChunks.join("")).toContain("does not expose the device task queue");
      expect(process.listenerCount("SIGINT")).toBe(sigintBefore);
    } finally {
      stdoutSpy.mockRestore();
      stderrSpy.mockRestore();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
