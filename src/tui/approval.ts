/**
 * Approval prompt. Synchronously reads a single-char response from
 * stdin; falls back to a line-based prompt when stdin is not a TTY
 * (e.g., piped invocations).
 */

import type { ApprovalBus } from "../kernel/types.js";
import { style, defaultTheme } from "./theme.js";
import { createInterface } from "node:readline";

export function createTuiApprovalBus(
  autoApproveTools: Set<string> = new Set(),
): ApprovalBus {
  return {
    requiresApproval(toolName: string): boolean {
      return !autoApproveTools.has(toolName);
    },
    async request(req) {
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
      const answer = await readOneChar();
      switch (answer.toLowerCase()) {
        case "a":
          autoApproveTools.add(req.tool);
          return "approve_once";
        case "d":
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
