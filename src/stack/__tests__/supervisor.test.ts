/**
 * Offline lifecycle tests for supervised stack services.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { afterEach, describe, expect, it } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import { createServer, type Server } from "node:http";
import { createServer as createTcpServer, type Server as TcpServer } from "node:net";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  stackServicesStatePath,
  stackServicesStatus,
  startStackServices,
  stopStackServices,
} from "../supervisor.js";

const directories: string[] = [];
const statePaths: string[] = [];
const servers: Array<Server | TcpServer> = [];
const children: ChildProcess[] = [];

async function tempDir(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "dirgha-stack-services-"));
  directories.push(directory);
  return directory;
}

async function healthServer(): Promise<{ server: Server; url: string }> {
  const server = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end('{"ok":true}');
  });
  servers.push(server);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected TCP address");
  return { server, url: `http://127.0.0.1:${address.port}/health` };
}

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected TCP address");
  const port = address.port;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

afterEach(async () => {
  for (const statePath of statePaths.splice(0)) {
    try {
      await stopStackServices(statePath);
    } catch {
      // The test may already have removed the state or deliberately corrupted it.
    }
  }
  for (const child of children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  }
  for (const server of servers.splice(0)) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  await Promise.all(directories.splice(0).map((directory) => rm(directory, {
    recursive: true,
    force: true,
    maxRetries: 5,
    retryDelay: 100,
  })));
});

describe("stack service supervisor", () => {
  it("starts, health-checks, records and stops a service without persisting env values", async () => {
    const directory = await tempDir();
    const { url } = await healthServer();
    const statePath = stackServicesStatePath(directory);
    statePaths.push(statePath);
    const state = await startStackServices({
      probe: {
        command: [process.execPath, "-e", "setInterval(() => {}, 1000)"],
        env: { DIRGHA_TEST_SECRET: "not-for-the-state-file" },
        health: { type: "http", url },
        startupTimeoutMs: 3_000,
        shutdownTimeoutMs: 1_000,
      },
    }, directory, statePath);

    expect(state.services).toHaveLength(1);
    expect(state.services[0]?.pid).toBeGreaterThan(0);
    expect(state.services[0]?.processIdentity).toBeTruthy();
    const persisted = await readFile(statePath, "utf8");
    expect(JSON.parse(persisted).schema).toBe("dirgha.stack-services/1");
    expect(persisted).not.toContain("not-for-the-state-file");
    expect(await stackServicesStatus(statePath)).toMatchObject({
      running: true,
      services: [{ name: "probe", running: true, health: "healthy" }],
    });

    await stopStackServices(statePath);
    expect(await stackServicesStatus(statePath)).toEqual({ running: false, services: [] });
  }, 15_000);

  it("cleans up started services when a later service fails its health check", async () => {
    const directory = await tempDir();
    const { url } = await healthServer();
    const statePath = stackServicesStatePath(directory);
    statePaths.push(statePath);

    await expect(startStackServices({
      healthy: {
        command: [process.execPath, "-e", "setInterval(() => {}, 1000)"],
        health: { type: "http", url },
      },
      broken: {
        command: [process.execPath, "-e", "process.exit(1)"],
        health: { type: "http", url },
        startupTimeoutMs: 1_000,
      },
    }, directory, statePath)).rejects.toThrow(/exited before becoming healthy/);

    expect(await stackServicesStatus(statePath)).toEqual({ running: false, services: [] });
  }, 15_000);

  it("rejects a service that exits during the post-health stability window", async () => {
    const directory = await tempDir();
    // The child answers its own health endpoint and exits 30 ms after the
    // first answer, so the exit lands inside the supervisor's post-health
    // stability window regardless of platform startup latency.
    const port = await freePort();
    const url = `http://127.0.0.1:${port}/health`;
    const statePath = stackServicesStatePath(directory);
    statePaths.push(statePath);
    const script = [
      'const http = require("node:http");',
      "const server = http.createServer((_req, res) => {",
      '  res.writeHead(200, { "content-type": "application/json" });',
      "  res.end('{\"ok\":true}');",
      "  setTimeout(() => process.exit(1), 30);",
      "});",
      'server.listen(Number(process.env.DIRGHA_TEST_PORT), "127.0.0.1");',
    ].join("\n");

    await expect(startStackServices({
      shortLived: {
        command: [process.execPath, "-e", script],
        env: { DIRGHA_TEST_PORT: String(port) },
        health: { type: "http", url },
        startupTimeoutMs: 3_000,
      },
    }, directory, statePath)).rejects.toThrow(/exited before becoming healthy/);

    expect(await stackServicesStatus(statePath)).toEqual({ running: false, services: [] });
  }, 15_000);

  it("supports TCP health probes", async () => {
    const directory = await tempDir();
    const server = createTcpServer((socket) => socket.end());
    servers.push(server);
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected TCP address");
    const statePath = stackServicesStatePath(directory);
    statePaths.push(statePath);
    await startStackServices({
      probe: {
        command: [process.execPath, "-e", "setInterval(() => {}, 1000)"],
        health: { type: "tcp", host: "127.0.0.1", port: address.port },
      },
    }, directory, statePath);
    expect(await stackServicesStatus(statePath)).toMatchObject({
      running: true,
      services: [{ name: "probe", running: true, health: "healthy" }],
    });
    await stopStackServices(statePath);
  }, 15_000);

  it("rejects a service that exits immediately even without a health probe", async () => {
    const directory = await tempDir();
    const statePath = stackServicesStatePath(directory);
    statePaths.push(statePath);
    await expect(startStackServices({
      shortLived: { command: [process.execPath, "-e", "process.exit(0)"] },
    }, directory, statePath)).rejects.toThrow(/exited before becoming healthy/);
    expect(await stackServicesStatus(statePath)).toEqual({ running: false, services: [] });
  }, 15_000);

  it("cleans up state when a service command cannot be spawned", async () => {
    const directory = await tempDir();
    const statePath = stackServicesStatePath(directory);
    statePaths.push(statePath);
    await expect(startStackServices({
      missing: { command: ["dirgha-command-that-does-not-exist-2026-12-08"] },
    }, directory, statePath)).rejects.toThrow();
    expect(await stackServicesStatus(statePath)).toEqual({ running: false, services: [] });
  }, 15_000);

  it("refuses to start when a state file already exists", async () => {
    const directory = await tempDir();
    const { url } = await healthServer();
    const statePath = stackServicesStatePath(directory);
    statePaths.push(statePath);
    await startStackServices({
      probe: {
        command: [process.execPath, "-e", "setInterval(() => {}, 1000)"],
        health: { type: "http", url },
      },
    }, directory, statePath);
    await expect(startStackServices({}, directory, statePath)).rejects.toThrow(/already exists/);
  }, 15_000);

  it("does not signal a process whose identity differs from the recorded identity", async () => {
    const directory = await tempDir();
    const statePath = stackServicesStatePath(directory);
    statePaths.push(statePath);
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    children.push(child);
    await new Promise<void>((resolve, reject) => {
      child.once("spawn", resolve);
      child.once("error", reject);
    });
    await mkdir(dirname(statePath), { recursive: true });
    await writeFile(statePath, JSON.stringify({
      schema: "dirgha.stack-services/1",
      startedAt: new Date().toISOString(),
      services: [{
        name: "unrelated",
        pid: child.pid,
        processIdentity: "different-process",
        command: [process.execPath],
        cwd: directory,
        startedAt: new Date().toISOString(),
        shutdownTimeoutMs: 100,
      }],
    }), "utf8");

    await stopStackServices(statePath);
    expect(child.exitCode).toBeNull();
    expect(child.signalCode).toBeNull();
  }, 15_000);

  it("rejects malformed state instead of signalling an invalid PID", async () => {
    const directory = await tempDir();
    const statePath = stackServicesStatePath(directory);
    statePaths.push(statePath);
    await mkdir(dirname(statePath), { recursive: true });
    await writeFile(statePath, JSON.stringify({
      schema: "dirgha.stack-services/1",
      startedAt: new Date().toISOString(),
      services: [{ name: "bad", pid: -1, processIdentity: "x" }],
    }), "utf8");
    await expect(stopStackServices(statePath)).rejects.toThrow(/invalid stack services state/);
  });
});
