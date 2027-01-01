import { afterEach, describe, expect, it } from "vitest";
import { appendFile, rm } from "node:fs/promises";
import { capture, assertHermeticHome } from "../subcommands/__tests__/capture-stdio.js";
import { shellSubcommand } from "../subcommands/shell.js";
import { isShellHistoryEnabled, readShellHistory, shellHistoryPath } from "../shell-history.js";

const ctx = { cwd: process.cwd() };
const posixOnly = process.platform === "win32" ? it.skip : it;

afterEach(async () => {
  await rm(shellHistoryPath(), { force: true });
});

describe("dirgha shell history", () => {
  it("records each -c command and lists it newest first", async () => {
    assertHermeticHome();

    await capture(() => shellSubcommand.run(["-c", "echo one"], ctx));
    await capture(() => shellSubcommand.run(["-c", "echo two"], ctx));

    const records = await readShellHistory();
    expect(records.map((record) => record.command)).toEqual(["echo two", "echo one"]);
    expect(records.every((record) => record.exitCode === 0)).toBe(true);

    const listed = await capture(() => shellSubcommand.run(["history"], ctx));
    expect(listed.code).toBe(0);
    expect(listed.out).toContain("echo two");
    expect(listed.out.indexOf("echo two")).toBeLessThan(listed.out.indexOf("echo one"));

    const listedJson = await capture(() => shellSubcommand.run(["history", "--json", "--limit", "1"], ctx));
    const envelope = JSON.parse(listedJson.out.trim()) as { ok: boolean; data: { records: { command: string }[] } };
    expect(envelope.ok).toBe(true);
    expect(envelope.data.records).toHaveLength(1);
    expect(envelope.data.records[0].command).toBe("echo two");
  });

  posixOnly("stops recording when DIRGHA_SHELL_HISTORY is off", async () => {
    const previous = process.env.DIRGHA_SHELL_HISTORY;
    process.env.DIRGHA_SHELL_HISTORY = "off";
    try {
      expect(isShellHistoryEnabled()).toBe(false);
      await capture(() => shellSubcommand.run(["-c", "echo hidden"], ctx));
      expect(await readShellHistory()).toEqual([]);
    } finally {
      if (previous === undefined) delete process.env.DIRGHA_SHELL_HISTORY;
      else process.env.DIRGHA_SHELL_HISTORY = previous;
    }
  });

  it("skips malformed history lines instead of failing", async () => {
    await capture(() => shellSubcommand.run(["-c", "echo kept"], ctx));
    await appendFile(shellHistoryPath(), "not json\n");
    const records = await readShellHistory();
    expect(records.map((record) => record.command)).toEqual(["echo kept"]);
  });
});
