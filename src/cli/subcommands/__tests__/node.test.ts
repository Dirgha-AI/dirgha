import { mkdir, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { nodeSubcommand } from "../node.js";
import { assertHermeticHome, capture } from "./capture-stdio.js";

assertHermeticHome();

const stateDir = () => join(homedir(), ".dirgha");

afterEach(async () => {
  vi.restoreAllMocks();
  await rm(join(stateDir(), "node.pid"), { force: true });
});

describe("dirgha node", () => {
  it("prints usage for --help and with no subcommand", async () => {
    const help = await capture(() => nodeSubcommand.run(["--help"], { cwd: process.cwd() }));
    expect(help.code).toBe(0);
    expect(help.out).toContain("dirgha node start");

    const none = await capture(() => nodeSubcommand.run([], { cwd: process.cwd() }));
    expect(none.code).toBe(0);
    expect(none.out).toContain("Earn Dirgha Credits");
  });

  it("reports no node running for status and stop when no PID file exists", async () => {
    const status = await capture(() => nodeSubcommand.run(["status"], { cwd: process.cwd() }));
    expect(status.code).toBe(0);
    expect(status.out).toContain("No node running.");

    const stop = await capture(() => nodeSubcommand.run(["stop"], { cwd: process.cwd() }));
    expect(stop.code).toBe(0);
    expect(stop.out).toContain("No node running.");
  });

  it("cleans up a stale PID file for status and stop", async () => {
    await mkdir(stateDir(), { recursive: true });
    await writeFile(join(stateDir(), "node.pid"), "9999999", "utf8");

    const status = await capture(() => nodeSubcommand.run(["status"], { cwd: process.cwd() }));
    expect(status.code).toBe(0);
    expect(status.out).toContain("No node running.");
    await expect(
      import("node:fs/promises").then((fs) => fs.stat(join(stateDir(), "node.pid"))),
    ).rejects.toThrow();
  });

  it("requires login for start and invite", async () => {
    const start = await capture(() => nodeSubcommand.run(["start"], { cwd: process.cwd() }));
    expect(start.code).toBe(1);
    expect(start.err).toContain("Login required");

    const invite = await capture(() => nodeSubcommand.run(["invite"], { cwd: process.cwd() }));
    expect(invite.code).toBe(1);
    expect(invite.err).toContain("Login required");
  });

  it("rejects an unknown subcommand with exit code 2", async () => {
    const { code, err } = await capture(() => nodeSubcommand.run(["mine"], { cwd: process.cwd() }));
    expect(code).toBe(2);
    expect(err).toContain('Unknown subcommand "mine"');
  });
});
