/**
 * /hunks — hunk-level diff review inside the REPL / Ink TUI.
 *
 * Non-interactive by design here (Ink owns stdin): list hunks, or apply an
 * explicit selection. Use `dirgha hunks` in a terminal for the keyboard
 * review, or `/hunks --keys down,accept,apply` for a scripted one.
 */

import { runHunksCommandCaptured } from "../../diff/hunks/index.js";
import type { SlashCommand } from "./types.js";

export const hunksCommand: SlashCommand = {
  name: "hunks",
  aliases: ["hunk"],
  description:
    "Review/apply diff hunks (list, --accept 1,3, --reject 2, --keys ...)",
  async execute(args): Promise<string> {
    return runHunksCommandCaptured(args, process.cwd());
  },
};
