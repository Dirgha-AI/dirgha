/**
 * Approval prompt. Synchronously reads a single-char response from
 * stdin; falls back to a line-based prompt when stdin is not a TTY
 * (e.g., piped invocations).
 *
 * Keys: y approve once · a approve for this session · n deny once ·
 * d deny all. Default (empty, EOF, unrecognised, timeout, abort) is deny.
 */

import type { ApprovalBus } from "../kernel/types.js";
import { style, defaultTheme } from "./theme.js";
import { createInterface } from "node:readline";

export interface TuiApprovalOptions {
  /** Bounded wait for a keypress; resolves deny on timeout. */
  timeoutMs?: number;
}

export function createTuiApprovalBus(
  autoApproveTools: Set<string> = new Set(),
  opts: TuiApprovalOptions = {},
): ApprovalBus {
  const timeoutMs = opts.timeoutMs ?? 45_000;
  return {
    requiresApproval(toolName: string): boolean {
      return !autoApproveTools.has(toolName);
    },
    async request(req) {
      const banner = style(
        defaultTheme.warning,
        `\n⚠ Approve ${req.tool}? (y=once/a=session/n=deny/d=deny-all) [n]`,
      );
      process.stdout.write(`${banner}\n`);
      process.stdout.write(style(defaultTheme.muted, `  ${req.summary}\n`));
      if (req.diff) {
        const preview = truncate(req.diff, 1200);
        process.stdout.write(`${preview}\n`);
      }
      process.stdout.write("> ");
      let answer: string;
      try {
        answer = await readOneChar(timeoutMs);
      } catch {
        return "deny";
      }
      switch (answer.trim().toLowerCase()) {
        case "a":
          // Session-only allowlist; never persisted.
          autoApproveTools.add(req.tool);
          return "approve_session";
        case "d":
          return "deny_always";
        case "n":
          return "deny_once";
        case "y":
          return "approve_once";
        default:
          return "deny";
      }
    },
  };
}

function readOneChar(timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const armTimer = (onTimeout: () => void): void => {
      if (timeoutMs <= 0) return;
      timer = setTimeout(onTimeout, timeoutMs);
    };
    const clearTimer = (): void => {
      if (timer !== undefined) clearTimeout(timer);
    };

    if (!process.stdin.isTTY) {
      const rl = createInterface({
        input: process.stdin,
        output: process.stdout,
      });

      let rlSettled = false;
      const settle = (value: string): void => {
        if (rlSettled) return;
        rlSettled = true;
        clearTimer();
        resolve(value);
      };
      armTimer(() => {
        try { rl.close(); } catch { /* ignore */ }
        settle("");
      });

      // Resolve with empty string if the readline interface closes before a response.
      rl.once("close", () => settle(""));

      rl.once("error", (err: Error) => {
        if (rlSettled) return;
        rlSettled = true;
        clearTimer();
        rl.close();
        reject(err);
      });

      rl.question("", (ans) => {
        if (!rlSettled) {
          rlSettled = true;
          clearTimer();
          rl.close();
          resolve(ans.trim());
        }
      });
      return;
    }
    let settled = false;
    const cleanup = (): void => {
      clearTimer();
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
    armTimer(() => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve("");
    });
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
