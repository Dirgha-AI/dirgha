import { afterEach, describe, expect, it, vi } from "vitest";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { memorySubcommand } from "../memory.js";

async function cwd(): Promise<string> {
  return mkdtemp(join(tmpdir(), "dirgha-memory-ledger-cli-"));
}

function captureStdout(): string[] {
  const out: string[] = [];
  vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => {
    out.push(String(chunk));
    return true;
  });
  return out;
}

function captureStderr(): string[] {
  const err: string[] = [];
  vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => {
    err.push(String(chunk));
    return true;
  });
  return err;
}

const originalLedgerFile = process.env.DIRGHA_MEMORY_LEDGER_FILE;

afterEach(() => {
  vi.restoreAllMocks();
  if (originalLedgerFile === undefined) delete process.env.DIRGHA_MEMORY_LEDGER_FILE;
  else process.env.DIRGHA_MEMORY_LEDGER_FILE = originalLedgerFile;
});

async function isolatedCwd(): Promise<{ dir: string; ledgerFile: string }> {
  const dir = await cwd();
  const ledgerFile = join(dir, "ledger.jsonl");
  process.env.DIRGHA_MEMORY_LEDGER_FILE = ledgerFile;
  return { dir, ledgerFile };
}

describe("dirgha memory ledger CLI", () => {
  it("remembers, recalls, forgets and verifies as JSON", async () => {
    const { dir, ledgerFile } = await isolatedCwd();
    const out = captureStdout();

    expect(
      await memorySubcommand.run(
        ["remember", "deploy-window", "Fridays", "after", "14:00", "UTC", "--actor", "salik", "--scope", "project", "--json"],
        { cwd: dir },
      ),
    ).toBe(0);
    const remembered = JSON.parse(out.join("")) as {
      ok: boolean;
      data: { entry: { key: string; text: string; actor: string }; deduplicated: boolean };
    };
    expect(remembered.ok).toBe(true);
    expect(remembered.data.entry).toMatchObject({
      key: "deploy-window",
      text: "Fridays after 14:00 UTC",
      actor: "salik",
    });
    expect(remembered.data.deduplicated).toBe(false);
    expect(existsSync(ledgerFile)).toBe(true);

    out.length = 0;
    expect(await memorySubcommand.run(["recall", "deploy", "--json"], { cwd: dir })).toBe(0);
    const recalled = JSON.parse(out.join("")) as { data: { results: Array<{ key: string }> } };
    expect(recalled.data.results.map((r) => r.key)).toEqual(["deploy-window"]);

    out.length = 0;
    expect(
      await memorySubcommand.run(
        ["forget", "deploy-window", "--actor", "salik", "--reason", "changed", "--scope", "project", "--json"],
        { cwd: dir },
      ),
    ).toBe(0);
    expect((JSON.parse(out.join("")) as { data: { tombstone: { type: string } } }).data.tombstone.type).toBe(
      "forget",
    );

    out.length = 0;
    expect(await memorySubcommand.run(["verify", "--json"], { cwd: dir })).toBe(0);
    expect((JSON.parse(out.join("")) as { data: { valid: boolean } }).data.valid).toBe(true);
  });

  it("writes only to the isolated file, never to a developer's home ledger", async () => {
    const { dir, ledgerFile } = await isolatedCwd();
    const out = captureStdout();
    for (const key of ["first-run", "second-run"]) {
      out.length = 0;
      expect(
        await memorySubcommand.run(
          ["remember", key, `value from ${key}`, "--actor", key, "--json"],
          { cwd: dir },
        ),
      ).toBe(0);
      out.length = 0;
      expect(
        await memorySubcommand.run(
          ["forget", key, "--actor", key, "--reason", "run complete", "--json"],
          { cwd: dir },
        ),
      ).toBe(0);
    }
    expect(existsSync(ledgerFile)).toBe(true);
    out.length = 0;
    expect(await memorySubcommand.run(["verify", "--json"], { cwd: dir })).toBe(0);
    expect((JSON.parse(out.join("")) as { data: { records: number } }).data.records).toBe(4);
  });

  it("returns usage errors when actor, reason, scope or source is missing or invalid", async () => {
    const { dir } = await isolatedCwd();
    const out = captureStdout();
    expect(
      await memorySubcommand.run(["remember", "k", "text", "--json"], { cwd: dir }),
    ).toBe(2);
    expect((JSON.parse(out.join("")) as { ok: boolean }).ok).toBe(false);
    out.length = 0;
    expect(
      await memorySubcommand.run(["forget", "k", "--actor", "a", "--json"], { cwd: dir }),
    ).toBe(2);
    out.length = 0;
    expect(
      await memorySubcommand.run(
        ["remember", "k", "text", "--actor", "a", "--scope", "Project", "--json"],
        { cwd: dir },
      ),
    ).toBe(2);
    out.length = 0;
    expect(
      await memorySubcommand.run(
        ["remember", "k", "text", "--actor", "a", "--source", "carrier-pigeon", "--json"],
        { cwd: dir },
      ),
    ).toBe(2);
    out.length = 0;
    expect(
      await memorySubcommand.run(["recall", "--scope", "nope", "--json"], { cwd: dir }),
    ).toBe(2);
  });

  it("reports a corrupt ledger through the structured verify result", async () => {
    const { dir, ledgerFile } = await isolatedCwd();
    const out = captureStdout();
    expect(
      await memorySubcommand.run(
        ["remember", "kept", "value", "--actor", "a1", "--json"],
        { cwd: dir },
      ),
    ).toBe(0);
    writeFileSync(
      ledgerFile,
      readFileSync(ledgerFile, "utf8").replace("value", "tampered"),
      "utf8",
    );
    out.length = 0;
    expect(await memorySubcommand.run(["verify", "--json"], { cwd: dir })).toBe(1);
    const result = JSON.parse(out.join("")) as { data: { valid: boolean; error: string } };
    expect(result.data.valid).toBe(false);
    expect(result.data.error).toContain("hash mismatch");
  });

  it("rejects a value flag with no value, unknown flags and malformed --json", async () => {
    const { dir } = await isolatedCwd();
    const out = captureStdout();
    const err = captureStderr();
    expect(
      await memorySubcommand.run(["remember", "k", "text", "--actor", "a1", "--scope"], { cwd: dir }),
    ).toBe(2);
    expect(err.join("")).toContain("--scope requires a value");
    out.length = 0;
    expect(
      await memorySubcommand.run(["recall", "--json", "--bogus"], { cwd: dir }),
    ).toBe(2);
    expect(out.join("")).toContain("unknown option --bogus");
    out.length = 0;
    err.length = 0;
    expect(
      await memorySubcommand.run(["verify", "--json=maybe"], { cwd: dir }),
    ).toBe(2);
    expect(err.join("")).toContain("--json must be true or false");
    out.length = 0;
    expect(await memorySubcommand.run(["verify", "--json=true"], { cwd: dir })).toBe(0);
  });
});
