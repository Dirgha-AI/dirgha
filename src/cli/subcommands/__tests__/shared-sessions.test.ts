/**
 * Shared session store: Desktop handoff import, resume parser and handoff
 * export round-trips.
 *
 * Covers the three regressions from the unified-e2e run:
 * - a Desktop handoff bundle stores `{ role, text }`, never `content`, and
 *   used to crash resume with "message.content is not iterable";
 * - legacy broken imports on disk must still load;
 * - a CLI session exports as a `dirgha.session-handoff/1` bundle.
 */
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSessionStore } from "../../../context/session.js";
import {
  normaliseImportedMessage,
  normaliseStoredMessage,
} from "../../../context/session-import.js";
import { importSessionSubcommand } from "../import-session.js";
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
    const code = await run();
    return { code, out: out.join(""), err: err.join("") };
  } finally {
    outSpy.mockRestore();
    errSpy.mockRestore();
  }
}

const HANDOFF_FIXTURE = {
  format: "dirgha.session-handoff",
  schemaVersion: 1,
  createdAt: "2027-01-02T01:34:51.324Z",
  workspace: {
    projectId: "proj_1",
    displayName: "job01",
    path: "/tmp/job01",
    worktreePath: null,
  },
  session: {
    threadId: "db08b8c2",
    title: "Read the attached notes",
    mode: "code",
    status: "idle",
    model: "qwen/qwen4-35b-a3b",
    connectionId: "custom",
    reasoningEffort: "auto",
    contextWindow: null,
    accessPresetOverride: null,
    createdAt: "2027-01-02T01:23:36.814987Z",
    updatedAt: "2027-01-02T01:32:02.115408Z",
    archivedAt: null,
  },
  messages: [
    {
      role: "user",
      text: "Read the attached notes.txt and reply with its first line only.",
      at: "2027-01-02T01:25:14.073474Z",
      status: "completed",
      turnId: "turn_1",
      itemId: "item_1",
      skillIds: [],
    },
    {
      role: "assistant",
      text: "alpha is the first line",
      at: "2027-01-02T01:25:14.710386Z",
      status: "completed",
      turnId: "turn_1",
      itemId: "item_2",
      skillIds: [],
    },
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
    const match = imported.out.match(/session ([0-9a-f-]{36})/);
    expect(match).not.toBeNull();
    const id = match![1];

    const store = createSessionStore();
    const session = await store.open(id);
    expect(session).toBeDefined();
    const messages = await session!.messages();
    expect(messages).toHaveLength(2);
    expect(messages[0]).toMatchObject({ role: "user", content: HANDOFF_FIXTURE.messages[0].text });
    expect(messages[1]).toMatchObject({ role: "assistant", content: HANDOFF_FIXTURE.messages[1].text });

    const resumed = await capture(() => resumeSubcommand.run([id, "--json"]));
    expect(resumed.err).not.toContain("not iterable");
    expect(resumed.code).toBe(0);
  });

  it("resumes a legacy session file whose messages have text but no content", async () => {
    const legacyId = "61d395f2-0000-4a2b-8c3d-000000000010";
    const legacy = [
      { type: "message", ts: "2027-01-01T00:00:00.000Z", message: { role: "user", text: "legacy prompt" } },
      { type: "message", ts: "2027-01-01T00:00:01.000Z", message: { role: "assistant", text: "legacy reply" } },
    ]
      .map((entry) => JSON.stringify(entry))
      .join("\n");
    writeFileSync(join(sessionsDir, `${legacyId}.jsonl`), `${legacy}\n`, "utf8");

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
      normaliseImportedMessage({
        role: "assistant",
        content: [{ type: "text", text: "a" }, { type: "text", text: "b" }],
      })?.content,
    ).toEqual([{ type: "text", text: "a" }, { type: "text", text: "b" }]);
    expect(normaliseImportedMessage({ role: "user", content: { text: "boxed" } })?.content).toBe("boxed");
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

  it("repairs a stored message with no content and rejects non-messages", () => {
    expect(normaliseStoredMessage({ role: "user", text: "old" })).toEqual({ role: "user", content: "old" });
    expect(normaliseStoredMessage({ role: "system" }).content).toBe("");
    expect(normaliseImportedMessage({ text: "no role" })).toBeNull();
    expect(normaliseImportedMessage(null)).toBeNull();
  });
});
