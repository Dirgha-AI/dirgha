/**
 * T-22: `/new` starts a fresh session, `/share` writes a verifiable share
 * bundle for the current session, and `/mcps` aliases `/mcp`.
 */

import { describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { newCommand } from "../new.js";
import { shareCommand } from "../share.js";
import { builtinSlashCommands, builtinSlashCommandManifest } from "../index.js";
import { createSessionStore } from "../../../context/session.js";
import type { SlashContext } from "../../slash.js";

describe("T-22 slash aliases", () => {
  it("aliases /mcps onto the mcp command", () => {
    const entry = builtinSlashCommandManifest.find((c) => c.name === "mcp");
    expect(entry?.aliases).toEqual(["mcps"]);
    const command = builtinSlashCommands.find((c) => c.name === "mcp");
    expect(command?.aliases).toEqual(["mcps"]);
    expect(builtinSlashCommandManifest.some((c) => c.name === "new")).toBe(true);
    expect(builtinSlashCommandManifest.some((c) => c.name === "share")).toBe(true);
  });

  it("creates and switches to a new session with /new", async () => {
    const dir = mkdtempSync(join(tmpdir(), "slash-new-"));
    try {
      const store = createSessionStore(dir);
      const switched: string[] = [];
      let cleared = 0;
      const ctx = {
        sessionId: "old-session",
        getSessionStore: () => store,
        switchSession: async (id: string) => {
          switched.push(id);
          return `Switched to ${id}`;
        },
        clear: () => {
          cleared += 1;
        },
      } as unknown as SlashContext;

      const output = await newCommand.execute([], ctx);
      expect(output).toContain("New session");
      expect(switched).toHaveLength(1);
      expect(switched[0]).not.toBe("old-session");
      expect(cleared).toBe(0);
      expect(await store.list()).toContain(switched[0]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("clears the transcript with /new when there is no session store", async () => {
    let cleared = 0;
    const ctx = {
      sessionId: "old-session",
      getSessionStore: () => null,
      clear: () => {
        cleared += 1;
      },
    } as unknown as SlashContext;
    await expect(newCommand.execute([], ctx)).resolves.toContain("new conversation");
    expect(cleared).toBe(1);
  });

  it("writes a verifiable share bundle for the current session with /share", async () => {
    const dir = mkdtempSync(join(tmpdir(), "slash-share-"));
    try {
      const store = createSessionStore(join(dir, "sessions"));
      const session = await store.create("share-me-1111");
      await session.append({
        type: "title",
        ts: "2027-01-01T10:00:00.000Z",
        title: "Share me",
      });
      await session.append({
        type: "message",
        ts: "2027-01-01T10:00:01.000Z",
        message: { role: "user", content: "hello share" },
      });

      const ctx = {
        sessionId: session.id,
        cwd: dir,
        getSessionStore: () => store,
      } as unknown as SlashContext;

      const output = await shareCommand.execute([], ctx);
      const outFile = join(dir, "dirgha-share-share-me.json");
      expect(output).toContain(outFile);
      expect(existsSync(outFile)).toBe(true);
      expect(output).toContain("upload/distribution is owner-gated");

      const named = await shareCommand.execute(["custom.json"], ctx);
      expect(named).toContain(join(dir, "custom.json"));
      expect(existsSync(join(dir, "custom.json"))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reports /share unavailable without a session store", async () => {
    const ctx = { sessionId: "s", getSessionStore: () => null } as unknown as SlashContext;
    await expect(shareCommand.execute([], ctx)).resolves.toContain("No active session");
  });
});
