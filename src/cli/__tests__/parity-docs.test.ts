import { describe, expect, it } from "vitest";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../../", import.meta.url));

async function readDocs(path: string): Promise<string> {
  return readFile(new URL(path, `file://${root}`), "utf8");
}

describe("CLI parity documentation", () => {
  it("documents MCP source captions and runtime control signals on the CLI page", async () => {
    const cli = await readDocs("docs/CLI-HOOKS-HEADLESS.md");
    expect(cli).toContain("<server>_<tool>");
    expect(cli).toContain("<server>:<prompt>");
    expect(cli).toContain("question");
    expect(cli).toContain("doom_loop");
    expect(cli).toContain("The user answered:");
    expect(cli).toContain("resumable");
  });

  it("tracks M-10, R-13, and X-02 in the CLI parity evidence table", async () => {
    const evidence = await readDocs("docs/validation/cli-evidence.md");
    expect(evidence).toMatch(/\| M-10 \|/);
    expect(evidence).toMatch(/\| R-13 \|/);
    expect(evidence).toMatch(/\| X-02 \|/);
  });
});
