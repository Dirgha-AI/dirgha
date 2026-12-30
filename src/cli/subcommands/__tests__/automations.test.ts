import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { automationsSubcommand } from "../automations.js";

async function cwd(): Promise<string> {
  return mkdtemp(join(tmpdir(), "dirgha-automations-cli-"));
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

describe("dirgha automations CLI", () => {
  it("adds, lists and dry-runs an automation as JSON", async () => {
    const dir = await cwd();
    const out = captureStdout();
    expect(
      await automationsSubcommand.run(
        [
          "add",
          "--name",
          "nightly",
          "--schedule",
          "0 9 * * *",
          "--command",
          "dirgha run nightly",
          "--timezone",
          "UTC",
          "--json",
        ],
        { cwd: dir },
      ),
    ).toBe(0);
    const added = JSON.parse(out.join("")) as { ok: boolean; data: { id: string; nextRunAt: string } };
    expect(added.ok).toBe(true);
    expect(added.data.id).toBe("auto_001");
    expect(added.data.nextRunAt).toMatch(/T09:00:00\.000Z$/);

    out.length = 0;
    expect(await automationsSubcommand.run(["list", "--json"], { cwd: dir })).toBe(0);
    const listed = JSON.parse(out.join("")) as { data: { automations: unknown[] } };
    expect(listed.data.automations).toHaveLength(1);

    out.length = 0;
    expect(
      await automationsSubcommand.run(["run", "auto_001", "--dry-run", "--json"], { cwd: dir }),
    ).toBe(0);
    const dry = JSON.parse(out.join("")) as {
      data: { dryRun: boolean; runId: string; sessionId: string };
    };
    expect(dry.data.dryRun).toBe(true);
    expect(dry.data.runId).toMatch(/^run_auto_001_/);
    expect(dry.data.sessionId).toMatch(/^ses_auto_001_/);
  });

  it("returns a JSON failure envelope for invalid input", async () => {
    const dir = await cwd();
    const out = captureStdout();
    expect(
      await automationsSubcommand.run(
        ["add", "--name", "bad", "--schedule", "nope", "--command", "x", "--json"],
        { cwd: dir },
      ),
    ).toBe(1);
    const parsed = JSON.parse(out.join("")) as { ok: boolean; error: { code: string; message: string } };
    expect(parsed.ok).toBe(false);
    expect(parsed.error.message).toContain("invalid schedule");
  });

  it("pauses, resumes and removes by id", async () => {
    const dir = await cwd();
    captureStdout();
    await automationsSubcommand.run(
      ["add", "--name", "job", "--schedule", "0 * * * *", "--command", "x", "--json"],
      { cwd: dir },
    );
    expect(await automationsSubcommand.run(["pause", "auto_001", "--json"], { cwd: dir })).toBe(0);
    expect(await automationsSubcommand.run(["resume", "auto_001", "--json"], { cwd: dir })).toBe(0);
    expect(await automationsSubcommand.run(["remove", "auto_001", "--json"], { cwd: dir })).toBe(0);
    expect(await automationsSubcommand.run(["remove", "auto_001", "--json"], { cwd: dir })).toBe(1);
  });
});
