/**
 * `dirgha plugin` CLI surface: install from a local manifest path,
 * list, disable and uninstall using an isolated plugin root.
 */
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { pluginSubcommand, pluginsRootDir } from "../plugin.js";

const dirs: string[] = [];
const savedEnv = new Map<string, string | undefined>();

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "dirgha-plugin-cli-"));
  dirs.push(dir);
  return dir;
}

async function capture(run: () => Promise<number>): Promise<{
  code: number;
  out: string;
  err: string;
}> {
  const out: string[] = [];
  const err: string[] = [];
  const so = vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
    out.push(String(chunk));
    return true;
  });
  const se = vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
    err.push(String(chunk));
    return true;
  });
  try {
    const code = await run();
    return { code, out: out.join(""), err: err.join("") };
  } finally {
    so.mockRestore();
    se.mockRestore();
  }
}

afterEach(async () => {
  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  savedEnv.clear();
  await Promise.all(
    dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

function setEnv(key: string, value: string | undefined): void {
  if (!savedEnv.has(key)) savedEnv.set(key, process.env[key]);
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

describe("dirgha plugin", () => {
  it("resolves the default plugin root and honours the env override", () => {
    expect(pluginsRootDir({})).toMatch(/\.dirgha[/\\]plugins$/);
    expect(pluginsRootDir({ DIRGHA_PLUGINS_DIR: "/tmp/custom" })).toBe("/tmp/custom");
  });

  it("installs, lists, disables and uninstalls a local manifest", async () => {
    const root = join(await tempDir(), "plugins");
    setEnv("DIRGHA_PLUGINS_DIR", root);
    const manifestPath = join(await tempDir(), "manifest.json");
    await writeFile(
      manifestPath,
      JSON.stringify({
        name: "demo-tools",
        version: "1.0.0",
        tools: [{ name: "hello", description: "Say hello" }],
        permissions: ["fs:read"],
      }),
      "utf8",
    );

    const installed = await capture(() =>
      pluginSubcommand.run(["install", manifestPath], { cwd: process.cwd() }),
    );
    expect(installed.code).toBe(0);
    expect(installed.out).toMatch(/Installed demo-tools@1\.0\.0 \(enabled\)/);

    const listed = await capture(() =>
      pluginSubcommand.run(["list"], { cwd: process.cwd() }),
    );
    expect(listed.out).toMatch(/demo-tools@1\.0\.0\s+enabled.*tools=1/);

    const disabled = await capture(() =>
      pluginSubcommand.run(["disable", "demo-tools"], { cwd: process.cwd() }),
    );
    expect(disabled.code).toBe(0);
    expect(disabled.out).toMatch(/Disabled demo-tools/);

    const tools = await capture(() =>
      pluginSubcommand.run(["tools"], { cwd: process.cwd() }),
    );
    expect(tools.out).toMatch(/No enabled plugin tools/);

    const removed = await capture(() =>
      pluginSubcommand.run(["uninstall", "demo-tools"], { cwd: process.cwd() }),
    );
    expect(removed.code).toBe(0);
    expect(removed.out).toMatch(/Uninstalled demo-tools/);
  });

  it("rejects a bad manifest and permission-gated enable, printing help on demand", async () => {
    setEnv("DIRGHA_PLUGINS_DIR", join(await tempDir(), "plugins"));
    setEnv("DIRGHA_PLUGIN_ALLOW_PERMISSIONS", "fs:read");
    const manifestPath = join(await tempDir(), "manifest.json");
    await writeFile(
      manifestPath,
      JSON.stringify({
        name: "shell-tools",
        version: "1.0.0",
        tools: [],
        permissions: ["shell"],
      }),
      "utf8",
    );
    const installed = await capture(() =>
      pluginSubcommand.run(["install", manifestPath], { cwd: process.cwd() }),
    );
    expect(installed.out).toMatch(/disabled — permissions not allowed/);

    const enable = await capture(() =>
      pluginSubcommand.run(["enable", "shell-tools"], { cwd: process.cwd() }),
    );
    expect(enable.code).toBe(1);
    expect(enable.err).toMatch(/not allowed by policy/);

    const badPath = join(await tempDir(), "bad.json");
    await writeFile(badPath, JSON.stringify({ name: "x", version: "nope" }), "utf8");
    const bad = await capture(() =>
      pluginSubcommand.run(["install", badPath], { cwd: process.cwd() }),
    );
    expect(bad.code).toBe(1);
    expect(bad.err).toMatch(/invalid manifest/);

    const help = await capture(() =>
      pluginSubcommand.run(["--help"], { cwd: process.cwd() }),
    );
    expect(help.code).toBe(0);
    expect(help.out).toContain("usage: dirgha plugin");
  });
});
