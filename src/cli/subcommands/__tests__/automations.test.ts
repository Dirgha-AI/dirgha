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

  it("executes command events, persists the output and suppresses duplicate ids", async () => {
    const dir = await cwd();
    const out = captureStdout();
    const command = `${JSON.stringify(process.execPath)} -e "process.stdout.write(process.env.DIRGHA_AUTOMATION_PAYLOAD ?? '')"`;
    expect(
      await automationsSubcommand.run(
        ["add", "--name", "event-command", "--event", "invoice.updated", "--command", command, "--cwd", dir, "--json"],
        { cwd: dir },
      ),
    ).toBe(0);
    const added = JSON.parse(out.join(""));
    expect(added.data).toMatchObject({ trigger: "event", event: "invoice.updated", cwd: dir });

    out.length = 0;
    expect(
      await automationsSubcommand.run(
        ["emit", "invoice.updated", "--id", "invoice-42", "--payload", JSON.stringify({ total: 42 }), "--json"],
        { cwd: dir },
      ),
    ).toBe(0);
    const emitted = JSON.parse(out.join(""));
    expect(emitted.ok).toBe(true);
    expect(emitted.data.results).toHaveLength(1);
    expect(emitted.data.results[0]).toMatchObject({
      automationId: added.data.id,
      status: "ok",
      source: "event",
      event: { id: "invoice-42", payload: { total: 42 } },
    });
    expect(emitted.data.results[0].outputTail).toBe('{"total":42}');

    out.length = 0;
    expect(
      await automationsSubcommand.run(["emit", "invoice.updated", "--id", "invoice-42", "--json"], { cwd: dir }),
    ).toBe(0);
    const duplicate = JSON.parse(out.join(""));
    expect(duplicate.data.results[0].status).toBe("skipped-duplicate");
    out.length = 0;
    expect(await automationsSubcommand.run(["emit", "other.event", "--id", "unmatched", "--json"], { cwd: dir })).toBe(0);
    expect(JSON.parse(out.join("")).data.results).toEqual([]);
  });

  it("requires an event id and a JSON object payload", async () => {
    const dir = await cwd();
    const out = captureStdout();
    expect(await automationsSubcommand.run(["emit", "sample", "--json"], { cwd: dir })).toBe(2);
    expect(JSON.parse(out.join("")).error.message).toContain("--id");
    out.length = 0;
    expect(
      await automationsSubcommand.run(["emit", "sample", "--id", "one", "--payload", "[]", "--json"], { cwd: dir }),
    ).toBe(1);
    expect(JSON.parse(out.join("")).error.message).toContain("JSON object");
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
