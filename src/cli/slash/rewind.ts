/**
 * Turn history commands: /rewind, /undo, /redo, /btw and /editor.
 *
 * /rewind lists turn checkpoints or restores the workspace + transcript to
 * the checkpoint taken before a turn. /undo rewinds the latest turn and puts
 * its prompt back in the composer; /redo re-appends the log entries that the
 * last /undo dropped. /btw answers a side question without writing it to the
 * session. /editor composes a prompt in $VISUAL / $EDITOR and hands the draft
 * to the composer.
 */

import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Message } from "../../kernel/types.js";
import type { Session, SessionEntry } from "../../context/session.js";
import { listTurnCheckpoints, rewindToCheckpoint } from "../../context/workspace-checkpoints.js";
import type { SlashCommand } from "./types.js";

type Ctx = Parameters<SlashCommand["execute"]>[1];

interface UndoRecord {
  entries: SessionEntry[];
}

const redoStacks = new Map<string, UndoRecord[]>();

function redoStack(sessionPath: string): UndoRecord[] {
  let stack = redoStacks.get(sessionPath);
  if (!stack) {
    stack = [];
    redoStacks.set(sessionPath, stack);
  }
  return stack;
}

function userPromptText(entry: SessionEntry): string | null {
  if (entry.type !== "message" || entry.message.role !== "user") return null;
  const content = entry.message.content;
  const text =
    typeof content === "string"
      ? content
      : content
          .map((part) => (part.type === "text" ? part.text : ""))
          .join("\n");
  return text.trim() ? text : null;
}

export async function undoTurn(session: Session, ctx: Ctx): Promise<string> {
  const entries = await session.replayAllTrusted();
  const checkpoints = entries.filter((e) => e.type === "checkpoint");
  const last = checkpoints.at(-1);
  if (!last) return "Nothing to undo — no turn checkpoints yet.";
  const dropped = entries.slice(entries.indexOf(last) + 1);
  if (dropped.length === 0) return "Nothing to undo — the latest checkpoint has no turn after it yet.";
  const prompt = dropped
    .map(userPromptText)
    .filter((text): text is string => text !== null)
    .at(-1);
  const result = await rewindToCheckpoint(session, "last", ctx.cwd !== undefined ? { cwd: ctx.cwd } : {});
  redoStack(session.path).push({ entries: dropped });
  ctx.reloadHistory?.(result.messages);
  if (prompt !== undefined) ctx.submitPrompt?.(prompt);
  return `Undid turn ${result.turnCheckpoint.turn} — workspace restored and the prompt returned to the composer (/redo restores).`;
}

export async function redoTurn(session: Session, ctx: Ctx): Promise<string> {
  const record = redoStack(session.path).pop();
  if (!record) return "Nothing to redo.";
  for (const entry of record.entries) await session.append(entry);
  const messages: Message[] = await session.messages().catch(() => []);
  ctx.reloadHistory?.(messages);
  return `Redid the undone turn (${record.entries.length} log entries restored).`;
}

export const rewindCommand: SlashCommand = {
  name: "rewind",
  description: "Restore workspace + transcript to a turn checkpoint (or list them)",
  aliases: ["checkpoints"],
  async execute(args, ctx) {
    const session = ctx.getSession();
    if (!session) return "No active session to rewind.";
    const checkpoints = await listTurnCheckpoints(session);
    if (checkpoints.length === 0) {
      return "No turn checkpoints yet — one is snapshotted before each turn.";
    }
    const op = args[0];
    if (!op || op === "list" || op === "--list") {
      const lines = checkpoints.map((c) => {
        const when = c.ts.slice(0, 19).replace("T", " ");
        const label = c.label ? `  "${c.label.slice(0, 60)}"` : "";
        return `  turn ${c.turn}  ${when}  ${c.checkpointId}${label}`;
      });
      return ["Turn checkpoints (use /rewind <turn|id>):", ...lines].join("\n");
    }
    const result = await rewindToCheckpoint(session, op, {
      ...(ctx.cwd !== undefined ? { cwd: ctx.cwd } : {}),
    });
    ctx.reloadHistory?.(result.messages);
    return `Rewound to turn ${result.turnCheckpoint.turn} — restored workspace at ${result.checkpoint.cwd} (${result.messages.length} messages kept).`;
  },
};

export const undoCommand: SlashCommand = {
  name: "undo",
  description: "Undo the latest turn and return its prompt to the composer",
  async execute(_args, ctx) {
    const session = ctx.getSession();
    if (!session) return "No active session to undo.";
    return undoTurn(session, ctx);
  },
};

export const redoCommand: SlashCommand = {
  name: "redo",
  description: "Redo the turn that /undo reverted",
  async execute(_args, ctx) {
    const session = ctx.getSession();
    if (!session) return "No active session to redo.";
    return redoTurn(session, ctx);
  },
};

const BTW_SYSTEM = `You answer a quick side question from the user. Use the recent conversation only as context; do not continue the task, do not call tools, and keep the answer short.`;

export const btwCommand: SlashCommand = {
  name: "btw",
  aliases: ["side"],
  description: "Ask a side question — answered in a notice, not added to the conversation",
  async execute(args, ctx) {
    const question = args.join(" ").trim();
    if (!question) return "Usage: /btw <question> — the answer is shown once and not added to the conversation.";
    const provider = ctx.getProviderForModel?.(ctx.model) ?? ctx.getProvider?.() ?? null;
    if (!provider) return `Side question unavailable: no provider for ${ctx.model}.`;
    const session = ctx.getSession();
    const recent = session ? (await session.messages().catch(() => [])).slice(-6) : [];
    const messages: Message[] = [
      { role: "system", content: BTW_SYSTEM },
      ...recent,
      { role: "user", content: question },
    ];
    let output = "";
    try {
      for await (const ev of provider.stream({ model: ctx.model, messages, tools: [] })) {
        if (ev.type === "text_delta") output += ev.delta;
      }
    } catch (err) {
      return `Side question failed (${ctx.model}): ${err instanceof Error ? err.message : String(err)}`;
    }
    return `(side question — not added to the conversation)\n${output.trim() || "(no answer)"}`;
  },
};

export const editorCommand: SlashCommand = {
  name: "editor",
  description: "Compose the prompt in $VISUAL / $EDITOR",
  async execute(args, ctx) {
    const editor = (process.env.VISUAL ?? process.env.EDITOR ?? "").trim();
    if (!editor) return "No $VISUAL or $EDITOR set — export EDITOR and run /editor again.";
    const [command, ...editorArgs] = editor.split(/\s+/);
    if (!command) return "No $VISUAL or $EDITOR set — export EDITOR and run /editor again.";
    const dir = await mkdtemp(join(tmpdir(), "dirgha-editor-"));
    const file = join(dir, "prompt.md");
    try {
      await writeFile(file, args.join(" "), "utf8");
      const run = spawnSync(command, [...editorArgs, file], { stdio: "inherit" });
      if (run.error) return `Could not open editor: ${run.error.message}`;
      const draft = (await readFile(file, "utf8")).trim();
      if (!draft) return "Editor returned an empty prompt — nothing changed.";
      if (ctx.submitPrompt) {
        ctx.submitPrompt(draft);
        return "Draft loaded into the composer.";
      }
      return draft;
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
};
