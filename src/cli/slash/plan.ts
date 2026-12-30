/**
 * /plan — show or toggle plan mode.
 *
 *   /plan            show the current mode
 *   /plan status     same
 *   /plan on         switch to read-only plan mode (persisted)
 *   /plan off        switch back to act mode (persisted)
 *
 * Plan mode is the existing read-only execution mode (`context/mode.ts`):
 * mutating tools are hard-denied by the mode enforcement layer, so this
 * command only flips the same switch `/mode plan` uses and never bypasses
 * the CLI native command filter.
 */

import type { SlashCommand } from "./types.js";
import { modePreamble, saveMode, type Mode } from "../../context/mode.js";

const USAGE = "Usage: /plan [on|off|status]";

export const planCommand: SlashCommand = {
  name: "plan",
  description: "Show or toggle read-only plan mode: /plan [on|off|status]",
  async execute(args, ctx) {
    const action = (args[0] ?? "status").toLowerCase();
    const current: Mode = ctx.getMode();
    if (action === "status") {
      return [
        `Current mode: ${current}`,
        current === "plan"
          ? "Plan mode is ON (read-only: no writes, shells or commits)."
          : "Plan mode is OFF. Use /plan on to switch to plan mode.",
        "",
        modePreamble(current),
      ].join("\n");
    }
    if (action !== "on" && action !== "off") {
      return `${USAGE}\nUnknown argument "${args[0]}".`;
    }
    const next: Mode = action === "on" ? "plan" : current === "plan" ? "act" : current;
    if (action === "off" && current !== "plan") {
      return `Plan mode is already OFF (current mode: ${current}).`;
    }
    await saveMode(next);
    ctx.setMode(next);
    return action === "on"
      ? "Plan mode ON (read-only: no writes, shells or commits). Use /plan off to leave."
      : `Plan mode OFF. Mode set to ${next}.`;
  },
};
