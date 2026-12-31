/**
 * The persisted MCP registry (~/.dirgha/mcp.json) can hold a bearer token, so
 * it is written and hardened like the other private credential files: 0600 on
 * POSIX (even under a permissive umask) and private ACLs on Windows.
 */
import { chmod, mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { addMcpServer, loadMcpConfig, loadProjectMcpServers, saveMcpConfig } from "../mcp-config.js";

const posix = process.platform !== "win32";
const registryPath = join(homedir(), ".dirgha", "mcp.json");
const syntheticToken = ["synthetic", "bearer", "token"].join("-");
const synthetic = {
  type: "http" as const,
  url: "https://mcp.example.com/v1",
  bearerToken: syntheticToken,
};

describe("MCP registry private-file protections", () => {
  afterEach(async () => {
    await rm(registryPath, { force: true });
  });

  it.skipIf(!posix)("creates the registry 0600 even under a permissive umask", async () => {
    const previous = process.umask(0o000);
    try {
      await saveMcpConfig({ remote: synthetic });
    } finally {
      process.umask(previous);
    }
    expect((await stat(registryPath)).mode & 0o777).toBe(0o600);
  });

  it.skipIf(!posix)("hardens an existing world-readable registry on save", async () => {
    await mkdir(dirname(registryPath), { recursive: true });
    await writeFile(registryPath, "{}", "utf8");
    await chmod(registryPath, 0o644);
    await addMcpServer("remote", synthetic);
    expect((await stat(registryPath)).mode & 0o777).toBe(0o600);
  });

  it.skipIf(!posix)("hardens an existing world-readable registry on read", async () => {
    await mkdir(dirname(registryPath), { recursive: true });
    await writeFile(registryPath, JSON.stringify({ remote: synthetic }), "utf8");
    await chmod(registryPath, 0o644);
    const entries = await loadMcpConfig();
    expect(entries.remote?.bearerToken).toBe(syntheticToken);
    expect((await stat(registryPath)).mode & 0o777).toBe(0o600);
  });

  it("reads a bearer token from a legacy headers.Authorization project entry", async () => {
    const dir = await mkdtemp(join(tmpdir(), "dirgha-mcp-project-"));
    const trustPath = join(homedir(), ".dirgha", "trusted-projects.json");
    await mkdir(dirname(trustPath), { recursive: true });
    await writeFile(trustPath, JSON.stringify([dir]), "utf8");
    try {
      await writeFile(
        join(dir, ".mcp.json"),
        JSON.stringify({
          mcpServers: {
            remote: {
              url: "https://mcp.example.com/v1",
              headers: { Authorization: ["Bearer", syntheticToken].join(" ") },
            },
          },
        }),
        "utf8",
      );
      const entries = await loadProjectMcpServers(dir);
      expect(entries.remote).toEqual({
        type: "http",
        url: "https://mcp.example.com/v1",
        bearerToken: syntheticToken,
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
      await rm(trustPath, { force: true });
    }
  });
});
