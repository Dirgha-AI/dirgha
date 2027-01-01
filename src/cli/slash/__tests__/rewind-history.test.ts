/**
 * Turn-history and interaction parity for the slash commands (rows S-09,
 * T-16, S-15, T-10):
 *   - /undo rewinds the latest turn and returns its prompt to the composer;
 *   - /redo restores the log entries that /undo dropped;
 *   - /btw answers a side question without adding it to the conversation;
 *   - /editor puts the $EDITOR draft into the composer.
 */

import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { SlashContext } from "../../slash.js";
import type { Message } from "../../../kernel/types.js";
import { SessionStore, type Session } from "../../../context/session.js";
import { recordTurnCheckpoint } from "../../../context/workspace-checkpoints.js";
import { btwCommand, editorCommand, redoCommand, undoCommand } from "../rewind.js";

function makeCtx(session: Session, overrides: Partial<SlashContext> = {}): SlashContext {
  return {
    model: "test-model",
    sessionId: session.id,
    setModel: () => undefined,
    showHelp: () => "",
    compact: async () => "",
    clear: () => undefined,
    listSessions: async () => "",
    loadSession: async () => "",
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
    getSessionStore: () => null,
    getProvider: () => null,
    getSummaryModel: () => "test-model",
    ...overrides,
  };
}

describe("turn history and interaction slash commands", () => {
  let root: string;
  let workspace: string;
  let store: SessionStore;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "slash-history-"));
    workspace = join(root, "workspace");
    mkdirSync(workspace, { recursive: true });
    store = new SessionStore(join(root, "sessions"));
    writeFileSync(join(workspace, "alpha.txt"), "v1\n", "utf8");
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  async function seedTwoTurns(): Promise<Session> {
    const snapshots = join(process.env.HOME!, ".dirgha", "checkpoints", "workspace");
    const session = await store.create("history-1");
    await recordTurnCheckpoint(session, { cwd: workspace, turn: 1, rootDir: snapshots });
    await session.append({ type: "message", ts: new Date().toISOString(), message: { role: "user", content: "first" } });
    await session.append({ type: "message", ts: new Date().toISOString(), message: { role: "assistant", content: "done first" } });
    writeFileSync(join(workspace, "alpha.txt"), "v2\n", "utf8");
    await recordTurnCheckpoint(session, { cwd: workspace, turn: 2, rootDir: snapshots });
    await session.append({ type: "message", ts: new Date().toISOString(), message: { role: "user", content: "second" } });
    await session.append({ type: "message", ts: new Date().toISOString(), message: { role: "assistant", content: "done second" } });
    writeFileSync(join(workspace, "alpha.txt"), "v3\n", "utf8");
    return session;
  }

  const texts = (messages: Message[]): unknown[] => messages.map((m) => m.content);

  it("S-09/T-16: /undo rewinds the latest turn, restores the prompt, and /redo restores the log", async () => {
    const session = await seedTwoTurns();
    const prompts: string[] = [];
    const reloaded: Message[][] = [];
    const ctx = makeCtx(session, {
      cwd: workspace,
      submitPrompt: (prompt: string) => prompts.push(prompt),
      reloadHistory: (messages: Message[]) => reloaded.push(messages),
    });

    const undone = await undoCommand.execute([], ctx);
    expect(undone).toContain("Undid turn 2");
    expect(prompts).toEqual(["second"]);
    expect(reloaded.at(-1)?.map((m) => m.content)).toEqual(["first", "done first"]);
    expect((await session.messages()).map((m) => m.content)).toEqual(["first", "done first"]);
    expect(await import("node:fs").then((fs) => fs.readFileSync(join(workspace, "alpha.txt"), "utf8"))).toBe("v2\n");

    const redone = await redoCommand.execute([], ctx);
    expect(redone).toContain("Redid");
    expect(texts(await session.messages())).toEqual(["first", "done first", "second", "done second"]);

    expect(await redoCommand.execute([], ctx)).toBe("Nothing to redo.");
  });

  it("S-15: /btw answers from the provider without adding the answer to the session", async () => {
    const session = await store.create("btw-1");
    await session.append({ type: "message", ts: new Date().toISOString(), message: { role: "user", content: "first" } });
    const fakeProvider = {
      id: "stub",
      async *stream() {
        yield { type: "text_delta", delta: "42" };
      },
    };
    const ctx = makeCtx(session, {
      model: "stub-model",
      getProvider: () => fakeProvider as never,
      getProviderForModel: () => fakeProvider as never,
    });

    const output = await btwCommand.execute(["what", "is", "the", "answer"], ctx);
    expect(output).toContain("42");
    expect(output).toContain("not added to the conversation");
    expect(texts(await session.messages())).toEqual(["first"]);

    expect(await btwCommand.execute([], ctx)).toContain("Usage: /btw");
  });

  it("T-10: /editor loads the $EDITOR draft into the composer", async () => {
    const session = await store.create("editor-1");
    const script = join(root, "fake-editor.sh");
    writeFileSync(script, '#!/bin/sh\nprintf "edited prompt" > "$1"\n', "utf8");
    chmodSync(script, 0o755);
    const previous = process.env.EDITOR;
    process.env.EDITOR = script;
    const prompts: string[] = [];
    try {
      const ctx = makeCtx(session, {
        getProviderForModel: () => null,
        getProvider: () => null,
        submitPrompt: (prompt: string) => prompts.push(prompt),
      });
      const output = await editorCommand.execute([], ctx);
      expect(output).toBe("Draft loaded into the composer.");
      expect(prompts).toEqual(["edited prompt"]);
    } finally {
      if (previous === undefined) delete process.env.EDITOR;
      else process.env.EDITOR = previous;
    }
  });
});
