/**
 * Prompt queue model.
 *
 * While a turn is streaming the user can keep typing. Submissions land in
 * this queue instead of being dropped or interleaved into the running
 * request. Two delivery modes exist:
 *
 *   - `queue` (default): delivered FIFO after the current turn finishes.
 *   - `steer`: delivered at the next step boundary of the *running* turn
 *     (see `steer.ts`), so it redirects the agent without restarting it.
 *
 * Everything here is a pure function over an immutable array so the TUI can
 * keep the queue in React state and tests can exercise every transition
 * without rendering Ink.
 */

export type PromptMode = "queue" | "steer";

export interface QueuedPrompt {
  /** Stable id used for reorder/edit/remove and steer de-duplication. */
  id: string;
  text: string;
  mode: PromptMode;
}

export type QueueCommand =
  | { kind: "list" }
  | { kind: "clear" }
  | { kind: "edit"; index: number; text?: string }
  | { kind: "remove"; index: number }
  | { kind: "move"; index: number; delta: number }
  | { kind: "mode"; index: number; mode: PromptMode }
  | { kind: "help"; reason: string };

export interface QueueCommandOutcome {
  queue: QueuedPrompt[];
  /** Notice to append to the transcript (empty string = nothing to show). */
  output: string;
  /** Set when the user asked to edit an item: put this back in the input box. */
  editText?: string;
}

export const QUEUE_USAGE = [
  "Usage (while a turn is running):",
  "  /queue                          List pending messages",
  "  /queue clear                    Drop every pending message",
  "  /queue edit <n> [text]          Put message <n> back in the input (or replace it)",
  "  /queue rm <n>                   Remove message <n>",
  "  /queue up <n>                   Move message <n> one slot earlier",
  "  /queue down <n>                 Move message <n> one slot later",
  "  /queue steer <n>                Deliver message <n> at the next step boundary",
  "  /queue queue <n>                Deliver message <n> after the turn instead",
  "Ctrl+T toggles steer mode for the draft; Up pulls the last message back.",
].join("\n");

export function enqueuePrompt(
  queue: readonly QueuedPrompt[],
  item: QueuedPrompt,
): QueuedPrompt[] {
  return [...queue, { ...item, text: item.text.trim() }].filter(
    (q) => q.text.length > 0,
  );
}

export function removeQueued(
  queue: readonly QueuedPrompt[],
  id: string,
): QueuedPrompt[] {
  return queue.filter((q) => q.id !== id);
}

export function editQueued(
  queue: readonly QueuedPrompt[],
  id: string,
  text: string,
): QueuedPrompt[] {
  const next = text.trim();
  if (next.length === 0) return removeQueued(queue, id);
  return queue.map((q) => (q.id === id ? { ...q, text: next } : q));
}

/**
 * Move an item by `delta` slots (negative = earlier). Clamped to the ends;
 * the relative order of every other item is preserved.
 */
export function moveQueued(
  queue: readonly QueuedPrompt[],
  id: string,
  delta: number,
): QueuedPrompt[] {
  const from = queue.findIndex((q) => q.id === id);
  if (from === -1 || delta === 0) return [...queue];
  const to = Math.max(0, Math.min(queue.length - 1, from + delta));
  if (to === from) return [...queue];
  const next = [...queue];
  const [item] = next.splice(from, 1);
  if (!item) return [...queue];
  next.splice(to, 0, item);
  return next;
}

export function setQueuedMode(
  queue: readonly QueuedPrompt[],
  id: string,
  mode: PromptMode,
): QueuedPrompt[] {
  return queue.map((q) => (q.id === id ? { ...q, mode } : q));
}

export function clearQueue(): QueuedPrompt[] {
  return [];
}

/**
 * Everything waiting when the turn ends. Both modes run at this point: a
 * steer that never reached a step boundary must not be stranded.
 */
export function drainForRun(queue: readonly QueuedPrompt[]): QueuedPrompt[] {
  return [...queue];
}

/** Steer-mode items, in submission order, for step-boundary injection. */
export function pendingSteers(
  queue: readonly QueuedPrompt[],
): QueuedPrompt[] {
  return queue.filter((q) => q.mode === "steer");
}

/** Remove every steer-mode item (the ones a boundary just delivered). */
export function drainSteers(
  queue: readonly QueuedPrompt[],
): QueuedPrompt[] {
  return queue.filter((q) => q.mode !== "steer");
}

/**
 * The last item, used by the Up-arrow "edit last" shortcut.
 */
export function lastQueued(
  queue: readonly QueuedPrompt[],
): QueuedPrompt | undefined {
  return queue[queue.length - 1];
}

export function formatQueueItem(item: QueuedPrompt, index: number): string {
  const tag = item.mode === "steer" ? "[steer] " : "";
  const flat = item.text.replace(/\s+/g, " ").trim();
  const text = flat.length <= 80 ? flat : `${flat.slice(0, 79)}…`;
  return `${index + 1}. ${tag}${text}`;
}

/**
 * Parse a `/queue ...` control line typed while a turn is running.
 * Returns null when the input is not a queue command (so it can be queued
 * as a normal prompt). Indices in the result are 0-based; the UI speaks
 * 1-based positions.
 */
export function parseQueueCommand(input: string): QueueCommand | null {
  const trimmed = input.trim();
  if (trimmed !== "/queue" && !trimmed.startsWith("/queue ")) return null;
  const rest = trimmed.slice("/queue".length).trim();
  if (rest.length === 0) return { kind: "list" };
  const [op, ...args] = rest.split(/\s+/);
  const pos = (raw: string | undefined): number | null => {
    if (!raw) return null;
    const n = Number.parseInt(raw, 10);
    return Number.isInteger(n) && n >= 1 ? n - 1 : null;
  };
  switch (op) {
    case "clear":
      return { kind: "clear" };
    case "help":
      return { kind: "help", reason: "Requested." };
    case "edit": {
      const index = pos(args[0]);
      if (index === null) return { kind: "help", reason: "edit needs a position." };
      const text = args.slice(1).join(" ");
      return text.length > 0
        ? { kind: "edit", index, text }
        : { kind: "edit", index };
    }
    case "rm":
    case "remove":
    case "delete": {
      const index = pos(args[0]);
      if (index === null) return { kind: "help", reason: "rm needs a position." };
      return { kind: "remove", index };
    }
    case "up":
    case "down": {
      const index = pos(args[0]);
      if (index === null) return { kind: "help", reason: `${op} needs a position.` };
      return { kind: "move", index, delta: op === "up" ? -1 : 1 };
    }
    case "steer":
    case "queue": {
      const index = pos(args[0]);
      if (index === null) return { kind: "help", reason: `${op} needs a position.` };
      return { kind: "mode", index, mode: op === "steer" ? "steer" : "queue" };
    }
    default:
      return { kind: "help", reason: `Unknown subcommand "${op}".` };
  }
}

/** Apply a parsed queue command. Pure: returns the next queue and a notice. */
export function applyQueueCommand(
  queue: readonly QueuedPrompt[],
  command: QueueCommand,
): QueueCommandOutcome {
  if (command.kind === "list") {
    if (queue.length === 0) return { queue: [...queue], output: "Queue is empty." };
    return {
      queue: [...queue],
      output: ["Pending messages:", ...queue.map(formatQueueItem)].join("\n"),
    };
  }
  if (command.kind === "clear") {
    return {
      queue: [],
      output: queue.length === 0 ? "Queue is empty." : `Cleared ${queue.length} queued message(s).`,
    };
  }
  if (command.kind === "help") {
    return {
      queue: [...queue],
      output: [command.reason, QUEUE_USAGE].filter(Boolean).join("\n"),
    };
  }
  const item = queue[command.index];
  if (!item) {
    return {
      queue: [...queue],
      output: `No queued message at position ${command.index + 1}.`,
    };
  }
  switch (command.kind) {
    case "edit": {
      if (command.text === undefined) {
        return {
          queue: removeQueued(queue, item.id),
          output: "",
          editText: item.text,
        };
      }
      return {
        queue: editQueued(queue, item.id, command.text),
        output: `Message ${command.index + 1} updated.`,
      };
    }
    case "remove":
      return {
        queue: removeQueued(queue, item.id),
        output: `Removed message ${command.index + 1}.`,
      };
    case "move": {
      const moved = moveQueued(queue, item.id, command.delta);
      const newIndex = moved.findIndex((q) => q.id === item.id);
      return {
        queue: moved,
        output:
          newIndex === command.index
            ? `Message ${command.index + 1} is already at the ${command.delta < 0 ? "top" : "bottom"}.`
            : `Moved message ${command.index + 1} to position ${newIndex + 1}.`,
      };
    }
    case "mode":
      return {
        queue: setQueuedMode(queue, item.id, command.mode),
        output:
          command.mode === "steer"
            ? `Message ${command.index + 1} will steer at the next step boundary.`
            : `Message ${command.index + 1} will run after the turn.`,
      };
  }
}
