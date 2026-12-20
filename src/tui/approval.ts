/**
 * Approval prompt. Synchronously reads a single-char response from
 * stdin; falls back to a line-based prompt when stdin is not a TTY
 * (e.g., piped invocations).
 */

import type { ApprovalBus } from "../kernel/types.js";
import { style, defaultTheme } from "./theme.js";
import { createInterface } from "node:readline";
import type { NotificationSound } from "./notification-sound.js";

export interface TuiApprovalBusOptions {
  /** Optional sound alerts fired on request/resolution. */
  sound?: NotificationSound;
}

export function createTuiApprovalBus(
  autoApproveTools: Set<string> = new Set(),
  opts: TuiApprovalBusOptions = {},
): ApprovalBus {
  const sound = opts.sound;
  let denyAll = false;
  return {
    requiresApproval(toolName: string): boolean {
      // A deny-all decision must still route through request() so the
      // kernel sees an explicit refusal instead of skipping the gate.
      if (denyAll) return true;
      return !autoApproveTools.has(toolName);
    },
    async request(req) {
      if (denyAll) {
        sound?.notify("approval_denied");
        return "deny";
      }
      sound?.notify("approval_requested");
      const banner = style(
        defaultTheme.warning,
        `\n⚠ Approve ${req.tool}? (y/n/a=always/d=deny-all) [n]`,
      );
      process.stdout.write(`${banner}\n`);
      process.stdout.write(style(defaultTheme.muted, `  ${req.summary}\n`));
      if (req.diff) {
        const preview = truncate(req.diff, 1200);
        process.stdout.write(`${preview}\n`);
      }
      process.stdout.write("> ");
      const answer = (await readOneChar()).toLowerCase();
      const granted = answer === "a" || answer === "y";
      sound?.notify(granted ? "approval_granted" : "approval_denied");
      switch (answer) {
        case "a":
          autoApproveTools.add(req.tool);
          return "approve_once";
        case "d":
          denyAll = true;
          return "deny_always";
        case "n":
          return "deny";
        case "y":
          return "approve_once";
        default:
          return "deny";
      }
    },
  };
}

function readOneChar(): Promise<string> {
  return new Promise((resolve, reject) => {
    if (!process.stdin.isTTY) {
      const rl = createInterface({
        input: process.stdin,
        output: process.stdout,
      });

      let rlSettled = false;

      // Resolve with empty string if the readline interface closes before a response.
      rl.once("close", () => {
        if (!rlSettled) { rlSettled = true; resolve(""); }
      });

      rl.once("error", (err: Error) => {
        if (!rlSettled) { rlSettled = true; rl.close(); reject(err); }
      });

      rl.question("", (ans) => {
        if (!rlSettled) { rlSettled = true; rl.close(); resolve(ans.trim()); }
      });
      return;
    }
    let settled = false;
    const cleanup = (): void => {
      process.stdin.off("data", onData);
      process.stdin.off("error", onError);
      process.stdin.off("end", onEnd);
      process.stdin.off("close", onEnd);
      try {
        process.stdin.setRawMode(false);
        process.stdin.pause();
      } catch {
        return;
      }
    };
    const onEnd = (): void => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve("");
    };
    const onData = (buf: Buffer): void => {
      if (settled) return;
      settled = true;
      cleanup();

      while (process.stdin.read() !== null) {
        // discard buffered bytes after the initial keypress
      }

      resolve(buf.toString("utf8"));
    };
    const onError = (err: Error): void => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };
    process.stdin.setRawMode(true);
    process.stdin.resume();
    process.stdin.once("data", onData);
    process.stdin.once("error", onError);
    process.stdin.once("end", onEnd);
    process.stdin.once("close", onEnd);
  });
}

function truncate(s: string, max: number): string {
  return s.length <= max ? s : `${s.slice(0, max - 1)}…`;
}
