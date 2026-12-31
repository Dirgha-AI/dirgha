import { afterEach, describe, expect, it, vi } from "vitest";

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
vi.mock("../subcommands/index.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../subcommands/index.js")>();
  return {
    ...original,
    loadSubcommand: async (verb: string) => verb === "linear-code"
      ? { name: "linear-code", description: "local profiles", run: startup.run }
      : original.loadSubcommand(verb),
  };
});

async function readOnlyList(args: string[]): Promise<void> {
  const originalArgv = process.argv;
  const originalExitCode = process.exitCode;
  const listenersBefore = ["uncaughtException", "unhandledRejection"].map(event =>
    [event, new Set(process.listeners(event))] as const,
  );
  const streams = [process.stdout, process.stderr, process.stdin] as const;
  const streamListeners = streams.map(stream => [stream, new Set(stream.listeners("error"))] as const);
  startup.run.mockReset();
  startup.run.mockResolvedValue(2);
  try {
    process.argv = [process.execPath, "dirgha", "linear-code", "list", ...args];
    await import("../main.js");
    await vi.waitFor(() => expect(startup.run).toHaveBeenCalledOnce());
    expect(startup.run).toHaveBeenCalledWith(["list", ...args], { cwd: process.cwd() });
    await vi.waitFor(() => expect(process.exitCode).toBe(2));
    for (const service of [startup.hydrateKeyStore, startup.hydrateKeyPool, startup.checkUpdate,
      startup.createExtensions, startup.loadExtensions, startup.trackCommand]) {
      expect(service).not.toHaveBeenCalled();
    }
  } finally {
    process.argv = originalArgv;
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
    vi.resetModules();
  });

  it("dispatches the raw list argv without startup services or telemetry, preserving its exit code", async () => {
    await readOnlyList(["--missing", "--config", "/missing.json", "--json"]);
  });
});
