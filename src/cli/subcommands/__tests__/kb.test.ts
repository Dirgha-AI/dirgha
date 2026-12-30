import { mkdtemp, rm, stat } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const spawnSyncMock = vi.fn(() => ({ status: 0 }));
const execFileSyncMock = vi.fn(() => Buffer.from(""));

vi.mock("node:child_process", () => ({
  spawnSync: (...args: unknown[]) => spawnSyncMock(...args),
  execFileSync: (...args: unknown[]) => execFileSyncMock(...args),
}));

import { kbSubcommand } from "../kb.js";
import { assertHermeticHome, capture } from "./capture-stdio.js";

assertHermeticHome();

const dirs: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  spawnSyncMock.mockClear();
  execFileSyncMock.mockReset();
  execFileSyncMock.mockImplementation(() => Buffer.from(""));
  while (dirs.length > 0) await rm(dirs.pop()!, { recursive: true, force: true });
  await rm(join(homedir(), ".dirgha", "kb"), { recursive: true, force: true });
  await rm(join(homedir(), ".dirgha", "audit"), { recursive: true, force: true });
});

describe("dirgha kb", () => {
  it("prints usage for help", async () => {
    const { code, out } = await capture(() => kbSubcommand.run(["help"], { cwd: process.cwd() }));
    expect(code).toBe(0);
    expect(out).toContain("dirgha kb status");
    expect(out).toContain("KB lives at:");
  });

  it("prints install instructions and exits 1 when openkb is not installed", async () => {
    execFileSyncMock.mockImplementationOnce(() => {
      throw new Error("ENOENT");
    });
    const { code, err } = await capture(() => kbSubcommand.run(["status"], { cwd: process.cwd() }));
    expect(code).toBe(1);
    expect(err).toContain("openkb is not installed.");
  });

  it("seeds the KB root on first use and forwards status to openkb", async () => {
    const { code } = await capture(() => kbSubcommand.run(["status"], { cwd: process.cwd() }));
    expect(code).toBe(0);
    await expect(stat(join(homedir(), ".dirgha", "kb", ".openkb", "config.yaml"))).resolves.toBeTruthy();
    expect(spawnSyncMock).toHaveBeenCalledWith("openkb", ["status"], {
      stdio: "inherit",
      cwd: join(homedir(), ".dirgha", "kb"),
    });
  });

  it("forwards query arguments and rejects an empty question", async () => {
    const ok = await capture(() => kbSubcommand.run(["query", "what", "is", "dirgha"], { cwd: process.cwd() }));
    expect(ok.code).toBe(0);
    expect(spawnSyncMock).toHaveBeenCalledWith("openkb", ["query", "what is dirgha"], expect.any(Object));

    const missing = await capture(() => kbSubcommand.run(["query"], { cwd: process.cwd() }));
    expect(missing.code).toBe(2);
    expect(missing.err).toContain("Missing question.");
  });

  it("forwards raw openkb args after -- and rejects unknown subcommands", async () => {
    const passthrough = await capture(() => kbSubcommand.run(["--", "list", "--json"], { cwd: process.cwd() }));
    expect(passthrough.code).toBe(0);
    expect(spawnSyncMock).toHaveBeenCalledWith("openkb", ["list", "--json"], expect.any(Object));

    const unknown = await capture(() => kbSubcommand.run(["frobnicate"], { cwd: process.cwd() }));
    expect(unknown.code).toBe(1);
    expect(unknown.err).toContain('unknown kb subcommand "frobnicate"');
  });

  it("ingests an explicit directory and returns 0 when every source succeeds", async () => {
    const dir = await mkdtemp(join(tmpdir(), "dirgha-kb-ingest-"));
    dirs.push(dir);
    const { code, out } = await capture(() => kbSubcommand.run(["ingest", dir], { cwd: dir }));
    expect(code).toBe(0);
    expect(out).toContain("Ingesting 1 source");
    expect(spawnSyncMock).toHaveBeenCalledWith("openkb", ["add", dir], expect.any(Object));
  });

  it("skips missing ingest sources and returns 1 when none succeed", async () => {
    const dir = await mkdtemp(join(tmpdir(), "dirgha-kb-ingest-"));
    dirs.push(dir);
    const missing = join(dir, "nope");
    const { code, out } = await capture(() => kbSubcommand.run(["ingest", missing], { cwd: dir }));
    expect(code).toBe(1);
    expect(out).toContain(`skip ${missing} (not present)`);
  });
});
