import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const mocks = vi.hoisted(() => ({ runHeadless: vi.fn(async () => 0) }));

vi.mock("../headless-run.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../headless-run.js")>();
  return { ...actual, runHeadless: mocks.runHeadless };
});

import { runSubcommand } from "../subcommands/run.js";

const roots: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "dirgha-run-file-"));
  roots.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
  mocks.runHeadless.mockClear();
});

async function captureRun(argv: string[], cwd: string) {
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
    const code = await runSubcommand.run(argv, { cwd });
    return { code, out: out.join(""), err: err.join("") };
  } finally {
    so.mockRestore();
    se.mockRestore();
  }
}

describe("dirgha run --file", () => {
  it("reads the prompt from a file and passes it to the headless runner", async () => {
    const dir = tempDir();
    writeFileSync(join(dir, "prompt.md"), "Summarise the repository\n");
    const { code } = await captureRun(["--file", "prompt.md"], dir);
    expect(code).toBe(0);
    expect(mocks.runHeadless).toHaveBeenCalledWith(
      expect.objectContaining({ prompt: "Summarise the repository" }),
    );
  });

  it("rejects missing, empty or conflicting prompt sources with exit 2", async () => {
    const dir = tempDir();
    writeFileSync(join(dir, "empty.md"), "   \n");

    const missingValue = await captureRun(["--file"], dir);
    expect(missingValue.code).toBe(2);
    expect(missingValue.err).toContain("requires a path");

    const both = await captureRun(["--file", "prompt.md", "inline prompt"], dir);
    expect(both.code).toBe(2);
    expect(both.err).toContain("not both");

    const missing = await captureRun(["--file", "nope.md"], dir);
    expect(missing.code).toBe(2);
    expect(missing.err).toContain("does not exist");

    const empty = await captureRun(["--file", "empty.md"], dir);
    expect(empty.code).toBe(2);
    expect(empty.err).toContain("empty");
  });
});
