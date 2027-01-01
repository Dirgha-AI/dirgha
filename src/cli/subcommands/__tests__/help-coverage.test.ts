/**
 * Every subcommand must answer `--help` with usage on stdout and exit 0.
 * A verb without a help handler either errors or falls through to the agent
 * prompt, so `dirgha help <verb>` (and `<verb> --help`) must never run work.
 */
import { tmpdir } from "node:os";
import { describe, expect, it } from "vitest";
import { SUBCOMMAND_MANIFEST } from "../index.js";
import { assertHermeticHome, capture } from "./capture-stdio.js";

describe("subcommand --help coverage", () => {
  it("prints usage and exits 0 for every manifest verb", async () => {
    assertHermeticHome();
    const failures: string[] = [];
    const cwd = tmpdir();
    for (const entry of SUBCOMMAND_MANIFEST) {
      const cmd = await entry.load();
      for (const arg of ["--help", "-h", "help"]) {
        const { code, out, err } = await capture(() =>
          cmd.run([arg], { cwd }),
        );
        const text = `${out}\n${err}`.trim();
        if (code !== 0 || out.trim() === "" || !/help|usage/i.test(out)) {
          failures.push(`${entry.name} ${arg}: code=${code} ${text.slice(0, 100)}`);
        }
      }
    }
    expect(failures).toEqual([]);
  }, 180_000);
});
