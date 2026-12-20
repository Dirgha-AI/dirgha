/**
 * `dirgha hunks` — review a unified diff hunk by hunk and apply only the
 * accepted subset.
 *
 * In a terminal with no explicit selection flags this opens the keyboard
 * review (j/k move, a accept, r reject, A/R all, enter apply, q quit).
 * With `--accept` / `--reject` / `--accept-all` / `--reject-all` it applies
 * the selection directly. `--dry-run` prints the plan without writing.
 */

import { runHunksCommand, stdinKeyInputFactory } from "../../diff/hunks/index.js";
import type { Subcommand } from "./index.js";

export const hunksSubcommand: Subcommand = {
  name: "hunks",
  aliases: ["hunk"],
  description:
    "Review a diff hunk by hunk and apply the accepted subset (accept/reject/partial)",
  async run(argv, ctx): Promise<number> {
    return runHunksCommand(argv, {
      cwd: ctx.cwd,
      write: (text) => process.stdout.write(text),
      openKeyInput: stdinKeyInputFactory(),
      isTTY: process.stdin.isTTY === true,
    });
  },
};
