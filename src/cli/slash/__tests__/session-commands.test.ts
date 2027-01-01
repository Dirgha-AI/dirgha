import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Message } from "../../../kernel/types.js";
import type { SlashContext } from "../../slash.js";
import {
  SessionStore,
  createSessionStore,
  formatSessionPicker,
  type Session,
} from "../../../context/session.js";
import { renameSessionTitle } from "../../../context/session-fork.js";
import { recordTurnCheckpoint } from "../../../context/workspace-checkpoints.js";
import { resumeCommand } from "../resume.js";
import { renameCommand } from "../rename.js";
import { sessionCommand } from "../session.js";
import { querySession, registerSession } from "../../../state/index.js";
import { forkCommand, cloneCommand } from "../fork.js";
import { rewindCommand } from "../rewind.js";
import { builtinSlashCommands } from "../index.js";
import { resumeSubcommand } from "../../subcommands/resume.js";

function makeCtx(overrides: Partial<SlashContext> & {
  session: Session;
  store: SessionStore;
}): SlashContext {
  const { session, store, ...rest } = overrides;
  const base: SlashContext = {
    model: "test-model",
    sessionId: session.id,
    setModel: () => undefined,
    showHelp: () => "",
    compact: async () => "",
    clear: () => undefined,
    listSessions: async () => formatSessionPicker(await store.listSummaries()),
    loadSession: async (id: string) => `loaded ${id}`,
    listSkills: async () => "",
    showCost: () => "",
    exit: () => undefined,
    getToken: () => null,
    setToken: () => undefined,
    apiBase: () => "https://api.dirgha.ai",
    upgradeUrl: () => "https://dirgha.ai/billing/upgrade",
    status: () => undefined,
    requestKey: () => undefined,
    getMode: () => "act",
    setMode: () => undefined,
    getTheme: () => "readable",
    setTheme: () => undefined,
    getSandbox: () => "off",
    setSandbox: () => undefined,
    getSession: () => session,
    getSessionStore: () => store,
    getProvider: () => null,
    getSummaryModel: () => "test-model",
    cwd: process.cwd(),
    ...rest,
  };
  return base;
}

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

describe("session slash commands", () => {
  let root: string;
  let store: SessionStore;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "slash-session-"));
    store = new SessionStore(join(root, "sessions"));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("registers /rewind, /fork, /clone and /rename as builtins", () => {
    const names = builtinSlashCommands.map((c) => c.name);
    expect(names).toEqual(expect.arrayContaining(["rewind", "fork", "clone", "rename", "resume"]));
  });

  it("/rename and /session rename persist the session name for the picker", async () => {
    const session = await store.create("named-1");
    const ctx = makeCtx({ session, store });
    const out = await renameCommand.execute(["My", "Feature", "Work"], ctx);
    expect(out).toContain('renamed to "My Feature Work"');

    const other = await store.create("named-2");
    const out2 = await sessionCommand.execute(["rename", "named-2", "Second Session"], ctx);
    expect(out2).toContain("renamed to \"Second Session\"");

    const summaries = await store.listSummaries();
    expect(summaries.find((s) => s.id === "named-1")?.title).toBe("My Feature Work");
    expect(summaries.find((s) => s.id === "named-2")?.title).toBe("Second Session");
    expect(await other.messages()).toEqual([]);
  });

  it("/session delete removes a saved session and its state index entry, but not the active one", async () => {
    const session = await store.create("active-1");
    await store.create("drop-1");
    await registerSession("drop-1");
    expect(await querySession("drop-1")).not.toBeNull();
    const ctx = makeCtx({ session, store });

    const deleted = await sessionCommand.execute(["delete", "drop-1"], ctx);
    expect(deleted).toContain('Deleted session "drop-1"');
    expect(existsSync(join(store.directory, "drop-1.jsonl"))).toBe(false);
    expect(await querySession("drop-1")).toBeNull();

    const refused = await sessionCommand.execute(["delete", "active-1"], ctx);
    expect(refused).toContain("Cannot delete the active session");
    expect(existsSync(join(store.directory, "active-1.jsonl"))).toBe(true);

    const missing = await sessionCommand.execute(["delete", "ghost"], ctx);
    expect(missing).toContain('Session "ghost" not found');
  });

  it("/resume without an id prints a picker with name, id and updated", async () => {
    const session = await store.create("pick-1");
    await renameSessionTitle(session, "Picker Session");
    const ctx = makeCtx({ session, store });
    const out = await resumeCommand.execute([], ctx);
    expect(out).toContain("Resume picker");
    expect(out).toContain("Picker Session");
    expect(out).toContain("[pick-1]");
    expect(out).toMatch(/20\d\d-\d\d-\d\d \d\d:\d\d/);
  });

  it("/resume <id> switches the active session when supported", async () => {
    const session = await store.create("cur-1");
    const target = await store.create("target-1");
    const switchSession = vi.fn(async (id: string) => `switched ${id}`);
    const ctx = makeCtx({ session, store, switchSession });
    const out = await resumeCommand.execute([target.id], ctx);
    expect(switchSession).toHaveBeenCalledWith("target-1");
    expect(out).toBe("switched target-1");
  });

  it("/fork and /clone create new sessions and leave the parent intact", async () => {
    const parent = await store.create("parent-slash");
    await parent.append({
      type: "message",
      ts: "2026-12-19T00:00:01.000Z",
      message: { role: "user", content: "hello" },
    });
    const parentBytes = readFileSync(parent.path);
    const switched: string[] = [];
    const ctx = makeCtx({
      session: parent,
      store,
      switchSession: async (id: string) => {
        switched.push(id);
        return `Switched to ${id}.`;
      },
    });

    const forkOut = await forkCommand.execute(["fork", "name"], ctx);
    expect(forkOut).toContain("Forked");
    expect(forkOut).toContain("parent-slash unchanged");
    expect(switched.length).toBe(1);
    expect(switched[0]).not.toBe("parent-slash");
    expect(readFileSync(parent.path).equals(parentBytes)).toBe(true);

    const cloneOut = await cloneCommand.execute(["clone", "name"], ctx);
    expect(cloneOut).toContain("Cloned");
    expect(switched.length).toBe(2);
    expect(readFileSync(parent.path).equals(parentBytes)).toBe(true);
    const summaries = await store.listSummaries();
    expect(summaries.some((s) => s.title === "fork name")).toBe(true);
    expect(summaries.some((s) => s.title === "clone name")).toBe(true);
  });

  it("/rewind lists checkpoints and restores workspace + history", async () => {
    const workspace = join(root, "ws");
    mkdirSync(workspace, { recursive: true });
    const session = await store.create("rewind-slash");
    const defaultSnapshots = join(process.env.HOME!, ".dirgha", "checkpoints", "workspace");
    writeFileSync(join(workspace, "file.txt"), "v1", "utf8");
    await recordTurnCheckpoint(session, { cwd: workspace, turn: 1, label: "t1", rootDir: defaultSnapshots });
    await session.append({
      type: "message",
      ts: "2026-12-19T00:00:01.000Z",
      message: { role: "user", content: "turn one" },
    });
    writeFileSync(join(workspace, "file.txt"), "v2", "utf8");
    await recordTurnCheckpoint(session, { cwd: workspace, turn: 2, label: "t2", rootDir: defaultSnapshots });
    await session.append({
      type: "message",
      ts: "2026-12-19T00:00:02.000Z",
      message: { role: "user", content: "turn two" },
    });
    writeFileSync(join(workspace, "file.txt"), "v3", "utf8");
    await recordTurnCheckpoint(session, { cwd: workspace, turn: 3, label: "t3", rootDir: defaultSnapshots });
    await session.append({
      type: "message",
      ts: "2026-12-19T00:00:03.000Z",
      message: { role: "user", content: "turn three" },
    });
    writeFileSync(join(workspace, "file.txt"), "v4", "utf8");
    writeFileSync(join(workspace, "stray.txt"), "stray", "utf8");

    let reloaded: Message[] = [];
    const ctx = makeCtx({
      session,
      store,
      cwd: workspace,
      reloadHistory: (messages: Message[]) => {
        reloaded = messages;
      },
    });

    const listOut = await rewindCommand.execute([], ctx);
    expect(listOut).toContain("turn 1");
    expect(listOut).toContain("turn 3");

    const out = await rewindCommand.execute(["3"], ctx);
    expect(out).toContain("Rewound to turn 3");
    expect(readFileSync(join(workspace, "file.txt"), "utf8")).toBe("v3");
    expect(reloaded.map((m) => m.content)).toEqual(["turn one", "turn two"]);

    const out2 = await rewindCommand.execute(["1"], ctx);
    expect(out2).toContain("Rewound to turn 1");
    expect(readFileSync(join(workspace, "file.txt"), "utf8")).toBe("v1");
    expect(reloaded.map((m) => m.content)).toEqual([]);
  });
});

describe("dirgha resume picker + crash tolerance", () => {
  it("prints picker with no id and inspects a session with a truncated tail", async () => {
    const store = createSessionStore();
    const id = `resume-pick-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const session = await store.create(id);
    await session.append({
      type: "message",
      ts: "2026-12-19T00:00:01.000Z",
      message: { role: "user", content: "valid message" },
    });
    await session.append({
      type: "message",
      ts: "2026-12-19T00:00:02.000Z",
      message: { role: "assistant", content: "valid answer" },
    });
    await renameSessionTitle(session, "Resume Picker Test");
    // Truncated tail simulating a crash mid-turn.
    appendFileSync(session.path, '{"type":"message","ts":"2026-12-19T00:00:02.000Z","message":{"role":"assistant","content":"TRUNC', "utf8");

    const picker = await capture(() => resumeSubcommand.run([]));
    expect(picker.code).toBe(0);
    expect(picker.out).toContain("Resume picker");
    expect(picker.out).toContain("Resume Picker Test");
    expect(picker.out).toContain(`[${id}]`);

    const inspect = await capture(() => resumeSubcommand.run([id]));
    expect(inspect.code).toBe(0);
    expect(inspect.out).toContain("2 messages on disk");
    expect(inspect.out).toContain("valid answer");
  });

  it("filters the resume picker by transcript text with --search", async () => {
    const store = createSessionStore();
    const id = `resume-search-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const session = await store.create(id);
    await session.append({
      type: "message",
      ts: "2026-12-19T00:00:03.000Z",
      message: { role: "user", content: "reconcile the ledger totals" },
    });

    const hit = await capture(() => resumeSubcommand.run(["--search", "ledger totals"]));
    expect(hit.code).toBe(0);
    expect(hit.out).toContain(`[${id}]`);
    expect(hit.out).toContain("ledger totals");

    const none = await capture(() => resumeSubcommand.run(["--search", "no-such-phrase-xyz"]));
    expect(none.code).toBe(0);
    expect(none.out).toContain("No saved sessions match");
  });
});
