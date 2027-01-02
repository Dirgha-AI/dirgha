import { afterEach, describe, expect, it, vi } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { extractLinearCodeCliTail } from "../linear-code-options.js";

const startup = vi.hoisted(() => ({
  hydrateKeyStore: vi.fn(async () => undefined),
  hydrateKeyPool: vi.fn(async () => undefined),
  checkUpdate: vi.fn(() => undefined),
  createExtensions: vi.fn(() => ({ api: {}, registry: {} })),
  loadExtensions: vi.fn(async () => ({ failed: [] })),
  trackCommand: vi.fn(async () => undefined),
  run: vi.fn(async (_argv: string[]) => 0),
}));

vi.mock("../../auth/keystore.js", () => ({ hydrateEnvFromKeyStore: startup.hydrateKeyStore }));
vi.mock("../../auth/keypool.js", () => ({ hydrateEnvFromPool: startup.hydrateKeyPool }));
vi.mock("../update-check.js", () => ({ checkStartupUpdate: startup.checkUpdate, isUpdateCheckDisabled: () => false }));
vi.mock("../../extensions/api.js", () => ({ createExtensionAPI: startup.createExtensions, loadExtensions: startup.loadExtensions }));
vi.mock("../../telemetry/sender.js", () => ({ trackCommand: startup.trackCommand }));
function mockLinearCodeBarrel(): void {
  vi.doMock("../subcommands/index.js", async (importOriginal) => {
    const original = await importOriginal<typeof import("../subcommands/index.js")>();
    return {
      ...original,
      loadSubcommand: async (verb: string) => verb === "linear-code"
        ? { name: "linear-code", description: "local profiles", run: startup.run }
        : original.loadSubcommand(verb),
    };
  });
}

let startupInvocation = 0;

async function readOnlyList(tail: string[], preVerb: string[] = []): Promise<void> {
  const originalArgv = [...process.argv];
  const originalExitCode = process.exitCode;
  const listenersBefore = ["uncaughtException", "unhandledRejection"].map(event =>
    [event, new Set(process.listeners(event))] as const,
  );
  const streams = [process.stdout, process.stderr, process.stdin] as const;
  const streamListeners = streams.map(stream => [stream, new Set(stream.listeners("error"))] as const);
  startup.run.mockReset();
  startup.run.mockResolvedValue(2);
  vi.resetModules();
  mockLinearCodeBarrel();
  try {
    // The entry point imports the argv array itself; keep that identity rather
    // than replacing process.argv, which its later imports would not observe.
    process.argv.splice(0, process.argv.length, process.execPath, "dirgha", ...preVerb, "linear-code", ...tail);
    // main() reads argv at import time. Use a distinct module instance; a
    // repeated import can otherwise complete after argv has been restored.
    await import(/* @vite-ignore */ `../main.js?linear-code-startup=${++startupInvocation}`);
    await vi.waitFor(() => expect(startup.run).toHaveBeenCalledOnce());
    expect(startup.run).toHaveBeenCalledWith([...preVerb, ...tail], { cwd: process.cwd() });
    await vi.waitFor(() => expect(process.exitCode).toBe(2));
    for (const service of [startup.hydrateKeyStore, startup.hydrateKeyPool, startup.checkUpdate,
      startup.createExtensions, startup.loadExtensions, startup.trackCommand]) {
      expect(service).not.toHaveBeenCalled();
    }
  } finally {
    process.argv.splice(0, process.argv.length, ...originalArgv);
    process.exitCode = originalExitCode;
    for (const [event, previous] of listenersBefore) {
      for (const listener of process.listeners(event)) if (!previous.has(listener)) process.removeListener(event, listener);
    }
    for (const [stream, previous] of streamListeners) {
      for (const listener of stream.listeners("error")) if (!previous.has(listener)) stream.removeListener("error", listener);
    }
  }
}

describe("linear-code list startup", () => {
  afterEach(() => {
    vi.clearAllMocks();
  });

  it("dispatches raw list argv without startup services or telemetry, preserving its exit code", async () => {
    await readOnlyList(["list", "--missing", "--config", "/missing.json", "--json"]);
  });

  it.each([
    ["--json", "--config", "/missing.json", "list"],
    ["--config=/missing.json", "list", "--json"],
    ["--timeout-ms=bad", "--json", "list", "--config", "/missing.json"],
    ["--environment", "checkout", "--json", "list"],
    ["--session-id=session", "--mcp", "--reprepare", "list"],
  ])("recognizes and forwards option-first list argv inertly: %s", async (...tail) => {
    await readOnlyList(tail);
  });

  it.each([
    ["--config", "/explicit.json"],
    ["--config=/explicit.json"],
    ["-e", "checkout"],
    ["-i", "ENG-42"],
    ["-s", "session"],
    ["-e=checkout"],
    ["-i=ENG-42"],
    ["-s=session"],
    ["-e=checkout", "-i=ENG-42", "-s=session"],
  ])("forwards an explicit pre-verb config without losing it or starting unrelated services: %s", async (...preVerb) => {
    await readOnlyList(["list", "--json"], preVerb);
  });
});

describe("linear-code raw CLI argv", () => {
  it("preserves its own pre-verb flags and values without treating a config value as the verb", () => {
    expect(extractLinearCodeCliTail([
      "--config", "linear-code", "--plain", "linear-code", "--config=explicit.json", "list", "--json",
    ])).toEqual(["--config", "linear-code", "--config=explicit.json", "list", "--json"]);
  });

  it("keeps global options out of the subcommand tail and legacy post-verb arguments byte-for-byte", () => {
    expect(extractLinearCodeCliTail([
      "--theme", "high-contrast-dark", "--json", "linear-code", "--", "linear-code", "--config", "literal",
    ])).toEqual(["--json", "--", "linear-code", "--config", "literal"]);
  });

  it("uses explicit --config before linear-code rather than the environment in the built CLI", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "dirgha-linear-code-built-list-"));
    const home = path.join(root, "home");
    await mkdir(path.join(root, "repository"));
    await mkdir(home);
    const config = path.join(root, "config.json");
    await writeFile(config, JSON.stringify({ version: 1, environments: [
      { id: "demo", repository: "repository", issues: ["B2"], commands: { test: [process.execPath, "test.js"] } },
    ] }));
    const repository = fileURLToPath(new URL("../../../", import.meta.url));
    const executable = fileURLToPath(new URL("../../../bin/dirgha.mjs", import.meta.url));
    for (const argv of [
      ["--config", config, "--json", "linear-code", "list"],
      [`--config=${config}`, "--json", "linear-code", "list"],
      ["linear-code", "--json", "--config", config, "list"],
      ["linear-code", "--json", `--config=${config}`, "list"],
    ]) {
      const result = spawnSync(process.execPath, [executable, ...argv], {
        cwd: repository, encoding: "utf8", timeout: 20_000, windowsHide: true,
        env: {
          PATH: process.env.PATH ?? "", HOME: home, TMPDIR: tmpdir(),
          LINEAR_CODE_CONFIG: path.join(root, "wrong-environment.json"),
          DIRGHA_NO_UPDATE_CHECK: "",
        },
      });
      expect(result.error).toBeUndefined();
      expect(result.status, result.stderr).toBe(0);
      expect(result.stderr).toBe("");
      expect(JSON.parse(result.stdout)).toEqual({
        environments: [{ id: "demo", repository: await realpath(path.join(root, "repository")), issues: ["B2"], commands: { test: [process.execPath, "test.js"] } }],
        activeOnly: true,
      });
    }
    expect(await readdir(home)).toEqual([]);
  }, 45_000);
});
