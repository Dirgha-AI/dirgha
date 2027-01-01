import { afterEach, describe, expect, it, vi } from "vitest";
import { rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { assertHermeticHome, capture } from "./capture-stdio.js";
import { askSubcommand } from "../ask.js";
import { promptSubcommand, promptStorePath } from "../prompt.js";

const ctx = { cwd: process.cwd() };

afterEach(() => {
  rmSync(join(homedir(), ".dirgha", "prompts.json"), { force: true });
  vi.restoreAllMocks();
});

describe("dirgha prompt", () => {
  it("saves a named prompt, lists it, shows it and removes it", async () => {
    assertHermeticHome();
    expect((await capture(() => promptSubcommand.run(["save", "review", "Review", "the", "diff"], ctx))).code).toBe(0);
    expect(promptStorePath()).toContain("prompts.json");

    const listed = await capture(() => promptSubcommand.run(["list"], ctx));
    expect(listed.out).toContain("review");
    expect(listed.out).toContain("Review the diff");

    const shown = await capture(() => promptSubcommand.run(["show", "review"], ctx));
    expect(shown.out.trim()).toBe("Review the diff");

    const removed = await capture(() => promptSubcommand.run(["rm", "review"], ctx));
    expect(removed.code).toBe(0);
    expect((await capture(() => promptSubcommand.run(["show", "review"], ctx))).code).toBe(1);
  });

  it("runs a saved prompt by name through dirgha ask", async () => {
    await capture(() => promptSubcommand.run(["save", "ship", "Ship the change"], ctx));
    const ask = vi.spyOn(askSubcommand, "run").mockResolvedValue(0);

    const result = await capture(() => promptSubcommand.run(["run", "ship", "--max-turns", "5"], ctx));

    expect(result.code).toBe(0);
    expect(ask).toHaveBeenCalledWith(["Ship the change", "--max-turns", "5"], ctx);
  });

  it("reports a missing prompt instead of running anything", async () => {
    const ask = vi.spyOn(askSubcommand, "run").mockResolvedValue(0);

    const result = await capture(() => promptSubcommand.run(["run", "nope"], ctx));

    expect(result.code).toBe(1);
    expect(result.err).toContain("No saved prompt named 'nope'");
    expect(ask).not.toHaveBeenCalled();
  });
});
