import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { exportSessionSubcommand } from "../export-session.js";
import { assertHermeticHome, capture } from "./capture-stdio.js";

assertHermeticHome();

const sessionsDir = () => join(homedir(), ".dirgha", "sessions");
const dirs: string[] = [];

const ENTRIES = [
  { type: "message", ts: "2026-12-27T10:00:00Z", message: { role: "user", content: "hello" } },
  { type: "message", ts: "2026-12-27T10:00:01Z", message: { role: "assistant", content: "world" } },
];

async function seed(): Promise<void> {
  await mkdir(sessionsDir(), { recursive: true });
  await writeFile(
    join(sessionsDir(), "exp-1.jsonl"),
    ENTRIES.map((entry) => JSON.stringify(entry)).join("\n") + "\n",
    "utf8",
  );
}

afterEach(async () => {
  vi.restoreAllMocks();
  await rm(join(homedir(), ".dirgha", "sessions"), { recursive: true, force: true });
  while (dirs.length > 0) await rm(dirs.pop()!, { recursive: true, force: true });
});

describe("dirgha export-session", () => {
  it("prints usage for --help", async () => {
    const { code, out } = await capture(() =>
      exportSessionSubcommand.run(["--help"], { cwd: process.cwd() }),
    );
    expect(code).toBe(0);
    expect(out).toContain("dirgha export-session <id>");
  });

  it("streams a JSON export to stdout", async () => {
    await seed();
    const { code, out } = await capture(() =>
      exportSessionSubcommand.run(["exp-1", "-", "--no-redact"], { cwd: process.cwd() }),
    );
    expect(code).toBe(0);
    const parsed = JSON.parse(out) as {
      id: string;
      entries: unknown[];
      messages: Array<{ content: string }>;
    };
    expect(parsed.id).toBe("exp-1");
    expect(parsed.entries).toHaveLength(2);
    expect(parsed.messages.map((message) => message.content)).toEqual(["hello", "world"]);
    const envelope = parsed as { schema?: string; source?: string; format?: string; redacted?: boolean };
    expect(envelope.schema).toBe("dirgha.export-envelope/v1");
    expect(envelope.source).toBe("dirgha");
    expect(envelope.format).toBe("session-json");
    expect(envelope.redacted).toBe(false);
  });

  it("writes a jsonl export to a file in the given cwd", async () => {
    await seed();
    const outDir = await mkdtemp(join(tmpdir(), "dirgha-export-session-"));
    dirs.push(outDir);
    const outPath = join(outDir, "exported.jsonl");
    const { code, out } = await capture(() =>
      exportSessionSubcommand.run(["exp-1", "exported.jsonl", "--format=jsonl", "--no-redact"], {
        cwd: outDir,
      }),
    );
    expect(code).toBe(0);
    expect(out).toContain("wrote");
    const content = await readFile(outPath, "utf8");
    expect(content.trim().split("\n")).toHaveLength(2);
  });

  it("F-4/F-5: redacts an opaque secret and the home path in the default export", async () => {
    const secret = "DUMMYawssecretkey1234567890abcdefXXXX";
    const homeFile = join(homedir(), "secret-notes.txt");
    await mkdir(sessionsDir(), { recursive: true });
    await writeFile(
      join(sessionsDir(), "exp-secret.jsonl"),
      JSON.stringify({
        type: "message",
        ts: "2026-12-27T10:00:00Z",
        message: { role: "user", content: `token ${secret} at ${homeFile}` },
      }) + "\n",
      "utf8",
    );
    const { code, out } = await capture(() =>
      exportSessionSubcommand.run(["exp-secret", "-"], { cwd: process.cwd() }),
    );
    expect(code).toBe(0);
    expect(out).not.toContain(secret);
    expect(out).not.toContain(homedir());
    expect(out).toContain("secret-notes.txt");
  });

  it("rejects an unknown format, a missing id and an unknown session", async () => {
    const badFormat = await capture(() =>
      exportSessionSubcommand.run(["exp-1", "--format=xml"], { cwd: process.cwd() }),
    );
    expect(badFormat.code).toBe(1);
    expect(badFormat.err).toContain('unknown format "xml"');

    const noId = await capture(() =>
      exportSessionSubcommand.run([], { cwd: process.cwd() }),
    );
    expect(noId.code).toBe(1);
    expect(noId.err).toContain("usage:");

    const missing = await capture(() =>
      exportSessionSubcommand.run(["does-not-exist"], { cwd: process.cwd() }),
    );
    expect(missing.code).toBe(1);
    expect(missing.err).toContain('session "does-not-exist" not found');
  });
});
