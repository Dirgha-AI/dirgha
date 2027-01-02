/**
 * Shared session store: Desktop handoff import and resume parser.
 *
 * A Desktop handoff message stores `{ role, text }`, never `content`, and used
 * to crash resume with "message.content is not iterable"; legacy broken
 * imports already on disk must still load.
 */
import { chmodSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSessionStore } from "../../../context/session.js";
import { normaliseImportedMessage, normaliseStoredMessage } from "../../../context/session-import.js";
import { importSessionSubcommand, parseSessionImport } from "../import-session.js";
import { askSubcommand } from "../ask.js";
import { CUSTOM_PROVIDERS } from "../../../providers/custom-provider.js";
import type { AgentEvent, Provider, StreamRequest } from "../../../kernel/types.js";
import { resumeSubcommand } from "../resume.js";

async function capture(run: () => Promise<number>): Promise<{ code: number; out: string; err: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const outSpy = vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
    out.push(String(chunk));
    return true;
  });
  const errSpy = vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
    err.push(String(chunk));
    return true;
  });
  try {
    return { code: await run(), out: out.join(""), err: err.join("") };
  } finally {
    outSpy.mockRestore();
    errSpy.mockRestore();
  }
}

// Desktop handoff bundle shape (format dirgha.session-handoff/1): messages
// carry `text` and item metadata, not `content`.
const HANDOFF_FIXTURE = {
  format: "dirgha.session-handoff",
  schemaVersion: 1,
  createdAt: "2027-01-02T01:34:51.324Z",
  session: { threadId: "db08b8c2", title: "Read the attached notes", mode: "code", status: "idle" },
  messages: [
    { role: "user", text: "Read the attached notes.txt", at: "2027-01-02T01:25:14.073Z", status: "completed", skillIds: [] },
    { role: "assistant", text: "alpha is the first line", at: "2027-01-02T01:25:14.710Z", status: "completed", skillIds: [] },
  ],
  truncated: 0,
  redactions: 0,
};

describe("desktop handoff import and resume", () => {
  let root: string;
  let sessionsDir: string;
  let savedDir: string | undefined;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "dirgha-shared-sessions-"));
    sessionsDir = join(root, "sessions");
    mkdirSync(sessionsDir, { recursive: true });
    savedDir = process.env.DIRGHA_SESSIONS_DIR;
    process.env.DIRGHA_SESSIONS_DIR = sessionsDir;
  });

  afterEach(() => {
    if (savedDir === undefined) delete process.env.DIRGHA_SESSIONS_DIR;
    else process.env.DIRGHA_SESSIONS_DIR = savedDir;
    rmSync(root, { recursive: true, force: true });
  });

  it("imports a desktop handoff bundle and resumes it without crashing", async () => {
    const bundlePath = join(root, "desktop-handoff.json");
    writeFileSync(bundlePath, JSON.stringify(HANDOFF_FIXTURE), "utf8");

    const imported = await capture(() => importSessionSubcommand.run([bundlePath], { cwd: root }));
    expect(imported.code).toBe(0);
    const id = imported.out.match(/session ([0-9a-f-]{36})/)?.[1] ?? "";
    expect(id).not.toBe("");

    const messages = await (await createSessionStore().open(id))!.messages();
    expect(messages.map((m) => [m.role, m.content])).toEqual([
      ["user", HANDOFF_FIXTURE.messages[0].text],
      ["assistant", HANDOFF_FIXTURE.messages[1].text],
    ]);

    const resumed = await capture(() => resumeSubcommand.run([id, "--json"]));
    expect(resumed.code).toBe(0);
    expect(resumed.err).not.toContain("not iterable");
  });

  it("resumes a legacy session file whose messages have text but no content", async () => {
    const legacyId = "61d395f2-0000-4a2b-8c3d-000000000010";
    const entries = [
      { role: "user", text: "legacy prompt" },
      { role: "assistant", text: "legacy reply" },
    ].map((message, i) => JSON.stringify({ type: "message", ts: `2027-01-01T00:00:0${i}.000Z`, message }));
    writeFileSync(join(sessionsDir, `${legacyId}.jsonl`), `${entries.join("\n")}\n`, "utf8");

    const resumed = await capture(() => resumeSubcommand.run([legacyId]));
    expect(resumed.code).toBe(0);
    expect(resumed.out).toContain("2 messages on disk");
    expect(resumed.out).toContain("legacy reply");
    expect(resumed.err).not.toContain("not iterable");
  });
});

describe("message content normalisation", () => {
  it("reads a desktop handoff message's text field", () => {
    expect(normaliseImportedMessage({ role: "assistant", text: "hi", at: "2027-01-02T00:00:00Z" })).toEqual({
      role: "assistant",
      content: "hi",
    });
  });

  it("accepts a string, a block list and an untyped text block", () => {
    expect(normaliseImportedMessage({ role: "user", content: "plain" })?.content).toBe("plain");
    expect(
      normaliseImportedMessage({ role: "assistant", content: [{ type: "text", text: "a" }, { type: "text", text: "b" }] })?.content,
    ).toEqual([{ type: "text", text: "a" }, { type: "text", text: "b" }]);
    expect(normaliseImportedMessage({ role: "user", content: { text: "boxed" } })?.content).toBe("boxed");
    expect(normaliseImportedMessage({ role: "user", content: { other: 1 } })?.content).toBe('{"other":1}');
  });

  it("keeps tool blocks in a validated shape", () => {
    const message = normaliseImportedMessage({
      role: "assistant",
      content: [
        { type: "tool_use", id: "t1", name: "fs_read", input: { path: "a" } },
        { type: "tool_result", tool_use_id: "t1", content: "ok" },
      ],
    });
    expect(message?.content).toEqual([
      { type: "tool_use", id: "t1", name: "fs_read", input: { path: "a" } },
      { type: "tool_result", toolUseId: "t1", content: "ok", isError: false },
    ]);
  });

  it("repairs only legacy stored messages and leaves valid ones untouched", () => {
    expect(normaliseStoredMessage({ role: "user", text: "old" })).toEqual({ role: "user", content: "old" });
    const signed = { role: "assistant", content: [{ type: "thinking", text: "t", signature: "sig" }] };
    expect(normaliseStoredMessage(signed)).toBe(signed);
    expect(normaliseStoredMessage({ role: "unknown", content: "shape" })).toEqual({
      role: "unknown",
      content: "shape",
    });
    expect(normaliseImportedMessage({ text: "no role" })).toBeNull();
    expect(normaliseImportedMessage(null)).toBeNull();
  });
});

describe("native export preservation and unwritable session store resilience", () => {
  let root: string;
  let savedDir: string | undefined;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "dirgha-shared-sessions-resilience-"));
    savedDir = process.env.DIRGHA_SESSIONS_DIR;
  });

  afterEach(() => {
    CUSTOM_PROVIDERS.delete("resilience-test");
    if (savedDir === undefined) delete process.env.DIRGHA_SESSIONS_DIR;
    else process.env.DIRGHA_SESSIONS_DIR = savedDir;
    rmSync(root, { recursive: true, force: true });
  });

  it("preserves thinking signatures and image blocks when importing a native export", () => {
    const nativeExport = {
      schema: "dirgha.session-export/v1",
      entries: [
        {
          type: "message",
          ts: "2027-01-02T00:00:00.000Z",
          message: {
            role: "assistant",
            content: [
              { type: "thinking", text: "reasoned step", signature: "sig-abc-123" },
              { type: "image", source: { type: "base64", media_type: "image/png", data: "iVBORw0KGgo=" } },
              { type: "text", text: "done" },
            ],
          },
        },
      ],
    };
    const parsed = parseSessionImport(nativeExport);
    expect(parsed.entries).toHaveLength(1);
    const entry = parsed.entries[0]!;
    expect(entry.type).toBe("message");
    if (entry.type === "message") {
      expect(entry.message.content).toEqual(nativeExport.entries[0]!.message.content);
    }
  });

  it("ask warns and continues without failing or hanging when sessions dir is unwritable or uncreatable", async () => {
    const provider: Provider = {
      id: "resilience-test",
      supportsTools: () => false,
      supportsThinking: () => false,
      async *stream(_req: StreamRequest): AsyncIterable<AgentEvent> {
        yield { type: "text_start" };
        yield { type: "text_delta", delta: "ok" };
        yield { type: "text_end" };
        yield { type: "turn_end" };
      },
    };
    CUSTOM_PROVIDERS.set(
      "resilience-test",
      provider as unknown as Parameters<typeof CUSTOM_PROVIDERS.set>[1],
    );

    const readOnlyDir = join(root, "ro-sessions");
    mkdirSync(readOnlyDir, { recursive: true });
    chmodSync(readOnlyDir, 0o500);
    const blockingFile = join(root, "not-a-dir");
    writeFileSync(blockingFile, "x", "utf8");

    try {
      for (const badDir of [readOnlyDir, join(blockingFile, "nested")]) {
        process.env.DIRGHA_SESSIONS_DIR = badDir;
        const res = await capture(() =>
          askSubcommand.run(["-m", "resilience-test/stub", "say hi"], { cwd: root }),
        );
        expect(res.code).toBe(0);
        expect(res.out).toContain("ok");
        expect(res.err).toContain("session persistence unavailable");
      }
    } finally {
      chmodSync(readOnlyDir, 0o700);
    }
  }, 30_000);
});
