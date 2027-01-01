/**
 * /share [out-file] — write a verifiable share bundle for the current
 * session (the same bundle `dirgha sessions share` produces). Upload and
 * distribution stay owner-gated: this only writes the local file.
 */

import { resolve } from "node:path";
import { writeShareBundle } from "../../context/session-export.js";
import type { SlashCommand } from "./types.js";

export const shareCommand: SlashCommand = {
  name: "share",
  description: "Write a verifiable share bundle for the current session",
  async execute(args, ctx) {
    const store = ctx.getSessionStore();
    if (!store) return "No active session to share.";
    const sessionId = ctx.sessionId;
    const outFile = resolve(
      ctx.cwd ?? process.cwd(),
      args[0]?.trim() || `dirgha-share-${sessionId.slice(0, 8)}.json`,
    );
    const written = await writeShareBundle({
      store,
      selection: { kind: "single", rootId: sessionId },
      outFile,
    });
    return [
      `Wrote share bundle ${written.file} (${written.manifest.sessions.length} session(s), ${written.files.length} embedded file(s), ${written.bytes} bytes).`,
      `  verify: dirgha sessions verify ${written.file}`,
      "  upload/distribution is owner-gated infrastructure; this command only writes the local bundle.",
    ].join("\n");
  },
};
