import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, writeFile } from "node:fs/promises";
import { PassThrough } from "node:stream";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { automationsSubcommand } from "../automations.js";
import { AutomationService } from "../../../automations/service.js";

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

async function withStdin(text: string, run: () => Promise<number>): Promise<number> {
  const previous = Object.getOwnPropertyDescriptor(process, "stdin");
  const stream = new PassThrough();
  stream.end(text);
  Object.defineProperty(process, "stdin", { configurable: true, value: stream });
  try {
    return await run();
  } finally {
    if (previous) Object.defineProperty(process, "stdin", previous);
  }
}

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

  it("materializes prompt stdin, model options and command files through the real parser", async () => {
    const dir = await cwd();
    const out = captureStdout();
    expect(await withStdin("Review issue 42\n", () => automationsSubcommand.run(
      ["add", "--name", "review", "--event", "issue.updated", "--prompt", "-", "--model", "test-model", "--json"],
      { cwd: dir },
    ))).toBe(0);
    out.length = 0;
    expect(await automationsSubcommand.run(["list", "--json"], { cwd: dir })).toBe(0);
    out.length = 0;
    const filePath = join(dir, "command.txt");
    await writeFile(filePath, "printf 'from a file'\n");
    expect(await automationsSubcommand.run([
      "add", "--name", "file-command", "--event", "other", "--command-file", filePath, "--json",
    ], { cwd: dir })).toBe(0);
    const addedFileCommand = JSON.parse(out.join(""));
    expect(addedFileCommand.data.command).toBe("printf 'from a file'");
    const automations = new AutomationService().list();
    expect(automations.find((a) => a.name === "review")).toMatchObject({ prompt: "Review issue 42", model: "test-model" });
    expect(automations.find((a) => a.name === "file-command")?.command).toBe("printf 'from a file'");
  });

  it("bounds payload literals, file including its @ prefix, and stdin by bytes", async () => {
    const dir = await cwd();
    const out = captureStdout();
    const emit = vi.spyOn(AutomationService.prototype, "emit").mockResolvedValue([]);
    const payloadBytes = 65_536 - Buffer.byteLength(JSON.stringify({ text: "" }));
    const payload = { text: "é".repeat(Math.floor(payloadBytes / 2)) + "x".repeat(payloadBytes % 2) };
    const payloadText = JSON.stringify(payload);
    expect(Buffer.byteLength(payloadText)).toBe(65_536);
    const filePath = join(dir, "payload.json");
    await writeFile(filePath, payloadText);
    expect(await automationsSubcommand.run([
      "emit", "sample", "--id", "size-file", "--payload", `@${filePath}`, "--json",
    ], { cwd: dir })).toBe(0);
    expect(emit).toHaveBeenCalledWith("sample", { id: "size-file", payload });
    emit.mockClear();
    expect(await withStdin(payloadText, () => automationsSubcommand.run([
      "emit", "sample", "--id", "size-default-stdin", "--payload-file", "--json",
    ], { cwd: dir }))).toBe(0);
    expect(emit).toHaveBeenCalledWith("sample", { id: "size-default-stdin", payload });
    emit.mockClear();
    expect(await automationsSubcommand.run([
      "emit", "sample", "--id", "size-named-file", "--payload-file", filePath, "--json",
    ], { cwd: dir })).toBe(0);
    expect(emit).toHaveBeenCalledWith("sample", { id: "size-named-file", payload });
    out.length = 0;
    expect(await automationsSubcommand.run([
      "emit", "sample", "--id", "size-literal", "--payload", `${payloadText}x`, "--json",
    ], { cwd: dir })).toBe(1);
    expect(JSON.parse(out.join("")).error.message).toContain("exceeds 65536 bytes");
    out.length = 0;
    expect(await withStdin(payloadText, () => automationsSubcommand.run([
      "emit", "sample", "--id", "size-stdin", "--payload", "-", "--json",
    ], { cwd: dir }))).toBe(0);
    expect(emit).toHaveBeenLastCalledWith("sample", { id: "size-stdin", payload });
    expect(emit).toHaveBeenCalledTimes(2);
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
