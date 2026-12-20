/**
 * The shipped inline-edit adapter: one ephemeral, read-only Session per
 * request on the existing turn pipeline.
 *
 * The app server has no bare completion endpoint, so a request runs as a
 * normal Turn in its own throwaway Session: created read-only (the model is
 * asked for text, never tools), streamed through `item.delta`, interrupted
 * on abort, and deleted afterwards. Keeping this behind `InlineEditAdapter`
 * means the popover and its tests never depend on the runtime, and a future
 * dedicated completion method only changes this file.
 */

import type { Item, ItemDelta, Turn } from "../../../generated/app-server";
import type {
  AnyRpcNotification,
  ClientRuntime,
} from "../../../rpc/contracts";
import {
  buildInlineEditPrompt,
  extractProposal,
  type InlineEditAdapter,
} from "./inlineEdit";

export interface RuntimeInlineEditOptions {
  projectId: string;
  workspacePath?: string | null;
}

export const INLINE_EDIT_THREAD_PREFIX = "Inline edit";

function isTerminal(turn: Pick<Turn, "status"> | null): boolean {
  return (
    turn !== null &&
    (turn.status === "completed" ||
      turn.status === "failed" ||
      turn.status === "interrupted")
  );
}

function abortError(): Error {
  return new DOMException("The inline edit was cancelled.", "AbortError");
}

function assistantText(items: readonly Item[]): string {
  return items
    .filter((item) => item.kind === "assistant_message")
    .map((item) =>
      typeof item.payload.text === "string" ? item.payload.text : "",
    )
    .join("");
}

export function createRuntimeInlineEditAdapter(
  runtime: ClientRuntime,
  options: RuntimeInlineEditOptions,
): InlineEditAdapter {
  return async (request, { signal, onChunk }) => {
    if (signal.aborted) throw abortError();
    const file = request.filePath.split("/").pop() ?? request.filePath;
    const { thread } = await runtime.request("thread/start", {
      projectId: options.projectId,
      title: `${INLINE_EDIT_THREAD_PREFIX}: ${file}`,
      mode: "code",
      ...(options.workspacePath
        ? { workspacePath: options.workspacePath }
        : {}),
    });
    const threadId = thread.id;
    let turnId: string | null = null;
    let unsubscribe: (() => void) | null = null;
    let settled = false;
    let streamed = "";
    let resolveDone: () => void = () => {};
    const done = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });
    const aborted = new Promise<never>((_, reject) => {
      if (signal.aborted) reject(abortError());
      else {
        signal.addEventListener("abort", () => reject(abortError()), {
          once: true,
        });
      }
    });
    // Never leave a floating rejection behind when the turn wins the race.
    aborted.catch(() => {});

    const consume = (note: AnyRpcNotification) => {
      if (note.method === "item.delta") {
        const delta: ItemDelta = note.params;
        if (
          delta.threadId !== threadId ||
          delta.turnId !== turnId ||
          delta.channel !== "text"
        ) {
          return;
        }
        streamed += delta.delta;
        onChunk(delta.delta);
      } else if (note.method === "turn.completed") {
        if (note.params.threadId !== threadId || note.params.turnId !== turnId) {
          return;
        }
        settled = true;
        resolveDone();
      }
    };
    const pending: AnyRpcNotification[] = [];
    const listener = (note: AnyRpcNotification) => {
      if (turnId === null) pending.push(note);
      else consume(note);
    };

    try {
      // Read-only before the model runs: an inline edit must not be able to
      // touch the workspace as a side effect of the proposal.
      await runtime.request("thread/permission/update", {
        threadId,
        accessPreset: "read_only",
      });
      unsubscribe = await runtime.onNotification(listener);
      const snapshot = await runtime.request("turn/start", {
        threadId,
        prompt: buildInlineEditPrompt(request),
        messageId: `desktop-inline-${crypto.randomUUID()}`,
      });
      turnId = snapshot.turn.id;
      for (const note of pending.splice(0)) consume(note);

      if (!settled && !isTerminal(snapshot.turn)) {
        await Promise.race([done, aborted]);
      }
      if (signal.aborted) throw abortError();

      const read = await runtime.request("turn/read", { turnId });
      if (read.turn.status !== "completed") {
        throw new Error(
          read.turn.errorMessage ??
            `The inline edit ${read.turn.status === "interrupted" ? "was interrupted" : `failed (${read.turn.status})`}.`,
        );
      }
      const text = streamed || assistantText(read.items);
      return extractProposal(text);
    } finally {
      unsubscribe?.();
      if (turnId) {
        try {
          if (!settled) {
            await runtime.request("turn/interrupt", { threadId, turnId });
          }
        } catch {
          // The turn may already be gone; deletion below is the backstop.
        }
      }
      try {
        await runtime.request("thread/delete", { threadId });
      } catch {
        // An ephemeral Session that outlives a failed delete is harmless.
      }
    }
  };
}
