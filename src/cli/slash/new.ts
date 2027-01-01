/**
 * /new — start a fresh conversation. Creates a new session in the store
 * and switches the REPL to it; the previous session stays on disk and can
 * be reopened with /resume. Without a store (headless), the transcript is
 * cleared instead.
 */

import { randomUUID } from "node:crypto";
import type { SlashCommand } from "./types.js";

export const newCommand: SlashCommand = {
  name: "new",
  description: "Start a new session (the current one stays on disk)",
  async execute(_args, ctx) {
    const store = ctx.getSessionStore();
    if (!store) {
      ctx.clear();
      return "Started a new conversation.";
    }
    const created = await store.create(randomUUID());
    if (ctx.switchSession) {
      try {
        const switched = await ctx.switchSession(created.id);
        return `New session → ${created.id}. The previous session stays on disk (/resume to return).\n${switched}`;
      } catch {
        /* fall through to the plain acknowledgement */
      }
    }
    ctx.clear();
    return `New session → ${created.id}. The previous session stays on disk (/resume to return).`;
  },
};
