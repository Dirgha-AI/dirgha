import { afterEach, describe, expect, it, vi } from "vitest";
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

afterEach(() => {
  vi.restoreAllMocks();
});

describe("dirgha memory ledger CLI", () => {
  it("remembers, recalls, forgets and verifies as JSON", async () => {
    const dir = await cwd();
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

  it("returns usage errors when actor or reason is missing", async () => {
    const dir = await cwd();
    const out = captureStdout();
    expect(
      await memorySubcommand.run(["remember", "k", "text", "--json"], { cwd: dir }),
    ).toBe(2);
    expect((JSON.parse(out.join("")) as { ok: boolean }).ok).toBe(false);
    out.length = 0;
    expect(
      await memorySubcommand.run(["forget", "k", "--actor", "a", "--json"], { cwd: dir }),
    ).toBe(2);
  });
});
