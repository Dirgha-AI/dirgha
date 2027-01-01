/**
 * Approval prompt. Synchronously reads a single-char response from
 * stdin; falls back to a line-based prompt when stdin is not a TTY
 * (e.g., piped invocations).
 *
 * Keys: y approve once · a approve for this session · A approve always
 * (saves a durable rule for the project) · n deny once · d deny all.
 * Default (empty, EOF, unrecognised, timeout, abort) is deny.
 *
 * Optional quorum-backed approvals (`opts.approvals`): the prompt is backed
 * by a canonical approval record and this terminal can only deny (n/d,
 * Enter, Escape). y/a keep waiting. The action is approved only when the
 * persisted record reaches approved with verified quorum votes.
 */

import type { ApprovalBus, ApprovalDecision } from "../kernel/types.js";
import { style, defaultTheme } from "./theme.js";
import { createInterface } from "node:readline";
import type { NotificationSound } from "./notification-sound.js";
import {
  openQuorumApproval,
  type TuiApprovalOutcome,
  type TuiQuorumApprovalsOptions,
} from "./approval-quorum.js";
import {
  createDurableApprovalStore,
  type DurableApprovalStore,
  type DurableApprovalStoreOptions,
} from "../safety/approval-bus.js";

export interface TuiApprovalOptions {
  /** Bounded wait for a keypress; resolves deny on timeout. */
  timeoutMs?: number;
  /** Optional sound alerts fired on request/resolution. */
  sound?: NotificationSound;
  /**
   * Quorum-backed approvals. When set, the keypress can only deny and the
   * persisted record is the only source of an approval.
   */
  approvals?: TuiQuorumApprovalsOptions;
  /**
   * Durable allow-always rules. Defaults to the project store at
   * <cwd>/.dirgha/approval-rules.json; pass false to disable, a custom
   * options object for another path/scope/expiry, or an existing store.
   * Quorum-backed approvals do not use the durable allow store.
   */
  durableApprovals?: DurableApprovalStore | DurableApprovalStoreOptions | false;
}

export function createTuiApprovalBus(
  autoApproveTools: Set<string> = new Set(),
  opts: TuiApprovalOptions = {},
): ApprovalBus {
  const timeoutMs = opts.timeoutMs ?? 45_000;
  const sound = opts.sound;
  const approvals = opts.approvals;
  const durable =
    approvals !== undefined || opts.durableApprovals === false
      ? undefined
      : isDurableApprovalStore(opts.durableApprovals)
        ? opts.durableApprovals
        : createDurableApprovalStore(opts.durableApprovals ?? {});
  let denyAll = false;

  const requestWithApprovals = async (
    req: {
      id: string;
      tool: string;
      summary: string;
      diff?: string;
      input?: unknown;
      signal?: AbortSignal;
    },
    approvalsConfig: TuiQuorumApprovalsOptions,
  ): Promise<ApprovalDecision> => {
    const opened = await openQuorumApproval(req.tool, req.input, {
      ...approvalsConfig,
      ...(req.signal ? { signal: req.signal } : {}),
    });
    if (!opened.ok) {
      sound?.notify("approval_denied");
      process.stdout.write(
        style(defaultTheme.muted, `  approval refused: ${opened.outcome.reason}\n`),
      );
      return "deny";
    }
    const session = opened.session;
    const printOutcome = (outcome: TuiApprovalOutcome): void => {
      process.stdout.write(
        style(
          outcome.allowed ? defaultTheme.success : defaultTheme.muted,
          `  approval ${session.approvalId}: ${outcome.status}${outcome.reason ? ` — ${outcome.reason}` : ""}\n`,
        ),
      );
    };

    if (session.record.status !== "pending") {
      const outcome = await session.wait();
      printOutcome(outcome);
      sound?.notify(outcome.allowed ? "approval_granted" : "approval_denied");
      return outcome.allowed ? "approve_once" : "deny";
    }

    const initial = session.quorum();
    // Deliberately no live progress refresh on this path. The readline
    // fallback owns stdout/stdin in raw or line mode, so rewriting the pending
    // "> " line from a timer would interleave with (and corrupt) the keypress
    // read. The Ink prompt subscribes to `session.subscribe` instead; here the
    // count is a snapshot at open and the durable wait still settles exactly.
    process.stdout.write(
      style(
        defaultTheme.warning,
        `\n⚠ Approve ${req.tool}? quorum approval ${session.approvalId}` +
          `${initial ? ` (${initial.met}/${initial.required} signed approvers when the prompt opened)` : ""}\n`,
      ),
    );
    process.stdout.write(style(defaultTheme.muted, `  ${req.summary}\n`));
    process.stdout.write(
      style(
        defaultTheme.muted,
        `  This terminal cannot approve it. Signed approvers vote from their own\n` +
          `  sessions: dirgha approvals approve ${session.approvalId} --ticket=<s2-ticket.json>\n`,
      ),
    );
    process.stdout.write("  [n] deny  [d] deny all  (y keeps waiting)\n> ");

    sound?.notify("approval_requested");
    // The keypress reader is cancelled when the durable wait finishes.
    const cancelKeys = new AbortController();
    const waitFirst = session.wait().then((outcome) => ({ kind: "wait" as const, outcome }));
    const keyFirst = (async (): Promise<{ kind: "key"; answer: string }> => {
      while (!cancelKeys.signal.aborted) {
        const answer = await readOneChar(0, cancelKeys.signal).catch(() => "");
        if (cancelKeys.signal.aborted) return { kind: "key", answer: "" };
        const trimmed = answer.trim().toLowerCase();
        if (trimmed === "y" || trimmed === "a") {
          process.stdout.write(style(defaultTheme.muted, "  still waiting for approvers…\n> "));
          continue;
        }
        return { kind: "key", answer: trimmed };
      }
      return { kind: "key", answer: "" };
    })();

    const first = await Promise.race([waitFirst, keyFirst]);
    if (first.kind === "wait") {
      cancelKeys.abort();
      printOutcome(first.outcome);
      sound?.notify(first.outcome.allowed ? "approval_granted" : "approval_denied");
      return first.outcome.allowed ? "approve_once" : "deny";
    }

    // A keypress can only refuse. Deny is always safe, so it settles even if
    // the record was approved concurrently.
    if (first.answer === "d") denyAll = true;
    await session.deny(
      first.answer === "d" ? "denied from TUI (deny all)" : "denied from TUI prompt",
    );
    sound?.notify("approval_denied");
    return first.answer === "d"
      ? "deny_always"
      : first.answer === "n"
        ? "deny_once"
        : "deny";
  };

  return {
    requiresApproval(toolName: string): boolean {
      // A deny-all decision must still route through request() so the
      // kernel sees an explicit refusal instead of skipping the gate.
      if (denyAll) return true;
      if (autoApproveTools.has(toolName)) return false;
      return !durable?.allows(toolName);
    },
    canPrompt(): boolean {
      return process.stdin.isTTY === true;
    },
    async request(req) {
      if (denyAll) {
        sound?.notify("approval_denied");
        return "deny";
      }
      if (durable?.allows(req.tool)) {
        sound?.notify("approval_granted");
        return "approve";
      }
      if (approvals) return requestWithApprovals(req, approvals);
      sound?.notify("approval_requested");
      const durableOption = durable ? "/A=always(save)" : "";
      const banner = style(
        defaultTheme.warning,
        `\n⚠ Approve ${req.tool}? (y=once/a=session${durableOption}/n=deny/d=deny-all) [n]`,
      );
      process.stdout.write(`${banner}\n`);
      process.stdout.write(style(defaultTheme.muted, `  ${req.summary}\n`));
      if (durable?.loadError) {
        process.stdout.write(
          style(defaultTheme.muted, `  saved allow rules unavailable: ${durable.loadError}\n`),
        );
      }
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
      const rawTrimmed = answer.trim();
      const trimmed = rawTrimmed.toLowerCase();
      if (trimmed === "a" && rawTrimmed === "A") {
        const saved = durable?.saveAllow(req.tool);
        if (!saved) {
          sound?.notify("approval_denied");
          return "deny";
        }
        autoApproveTools.add(req.tool);
        process.stdout.write(
          style(
            defaultTheme.muted,
            `  allow-always saved for ${req.tool} (${saved.source}, until ${saved.expiresAt})\n`,
          ),
        );
        sound?.notify("approval_granted");
        return "approve_session";
      }
      const granted = trimmed === "a" || trimmed === "y";
      sound?.notify(granted ? "approval_granted" : "approval_denied");
      switch (trimmed) {
        case "a":
          autoApproveTools.add(req.tool);
          return "approve_session";
        case "d":
          denyAll = true;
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

function readOneChar(timeoutMs: number, signal?: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const armTimer = (onTimeout: () => void): void => {
      if (timeoutMs <= 0) return;
      timer = setTimeout(onTimeout, timeoutMs);
    };
    const clearTimer = (): void => {
      if (timer !== undefined) clearTimeout(timer);
    };
    if (signal?.aborted) {
      resolve("");
      return;
    }
    // Set by each branch: stops the pending read so the promise settles.
    let abortRead: (() => void) | null = null;
    const onAbort = (): void => abortRead?.();
    signal?.addEventListener("abort", onAbort, { once: true });
    const detach = (): void => signal?.removeEventListener("abort", onAbort);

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
        detach();
        resolve(value);
      };
      abortRead = () => {
        try { rl.close(); } catch { /* ignore */ }
        settle("");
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
        detach();
        rl.close();
        reject(err);
      });

      rl.question("", (ans) => {
        if (!rlSettled) {
          rlSettled = true;
          clearTimer();
          detach();
          rl.close();
          resolve(ans.trim());
        }
      });
      return;
    }
    let settled = false;
    const cleanup = (): void => {
      clearTimer();
      detach();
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
    abortRead = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve("");
    };
    process.stdin.setRawMode(true);
    process.stdin.resume();
    process.stdin.once("data", onData);
    process.stdin.once("error", onError);
    process.stdin.once("end", onEnd);
    process.stdin.once("close", onEnd);
  });
}

function isDurableApprovalStore(value: unknown): value is DurableApprovalStore {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as DurableApprovalStore).allows === "function"
  );
}

function truncate(s: string, max: number): string {
  return s.length <= max ? s : `${s.slice(0, max - 1)}…`;
}
