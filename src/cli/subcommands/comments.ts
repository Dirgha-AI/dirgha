/**
 * `dirgha comments` — anchored comment threads on artifact files (DE-10).
 *
 * Threads are stored in `<artifact dir>/.comments/<id>.md`, so the agent
 * reads the same files a person wrote. `send` prints the send-to-bot draft:
 * the quote and the whole thread, ready to pipe into `dirgha ask`.
 */

import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { stdout } from "node:process";
import {
  CommentStore,
  listCommentThreads,
  sendToBotDraft,
  type CommentStatus,
  type CommentThread,
} from "../../context/artifact-comments.js";
import type { Subcommand } from "./index.js";

const USAGE = `Usage: dirgha comments <command> [options]

Anchored comment threads on an artifact file. Threads are kept in
<artifact dir>/.comments/<id>.md so the agent reads them like any file.

  dirgha comments list [artifact] [--status all|open|resolved] [--json]
  dirgha comments add <artifact> --quote "<text>" --body "<text>" [--author human]
  dirgha comments reply <artifact> <id> --body "<text>" [--author agent]
  dirgha comments set-status <artifact> <id> <open|resolved>
  dirgha comments send <artifact> <id>     Print the send-to-bot draft
`;

const VALUE_FLAGS = new Set(["--status", "--quote", "--body", "--author"]);

function parse(argv: string[]): {
  positionals: string[];
  flags: Record<string, string>;
} {
  const positionals: string[] = [];
  const flags: Record<string, string> = {};
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]!;
    if (token === "--json") {
      flags.json = "1";
      continue;
    }
    if (VALUE_FLAGS.has(token)) {
      flags[token.slice(2)] = argv[index + 1] ?? "";
      index += 1;
      continue;
    }
    positionals.push(token);
  }
  return { positionals, flags };
}

function printThread(thread: CommentThread, json: string | undefined): void {
  if (json) {
    stdout.write(`${JSON.stringify(thread, null, 2)}\n`);
    return;
  }
  stdout.write(`Comment ${thread.id} · ${thread.artifact} · ${thread.status}\n`);
  stdout.write(`  > ${thread.anchor.quote}\n`);
  for (const message of thread.messages) {
    stdout.write(`  ${message.author}: ${message.body}\n`);
  }
}

export const commentsSubcommand: Subcommand = {
  name: "comments",
  description: "Anchored comment threads on artifact files",
  async run(argv, ctx): Promise<number> {
    if (argv.length === 0 || argv[0] === "--help" || argv[0] === "-h" || argv[0] === "help") {
      stdout.write(USAGE);
      return 0;
    }
    const { positionals, flags } = parse(argv);
    const [command, ...rest] = positionals;

    switch (command) {
      case "list": {
        const status = flags.status ?? "all";
        if (status !== "all" && status !== "open" && status !== "resolved") {
          stdout.write(`dirgha comments: unknown --status "${status}"\n`);
          return 2;
        }
        const threads = rest[0]
          ? await new CommentStore(resolve(ctx.cwd, rest[0])).list(status)
          : await listCommentThreads(join(ctx.cwd, ".comments"), status);
        if (flags.json) {
          stdout.write(`${JSON.stringify(threads, null, 2)}\n`);
        } else if (threads.length === 0) {
          stdout.write("No comment threads.\n");
        } else {
          for (const thread of threads) printThread(thread, undefined);
        }
        return 0;
      }
      case "add": {
        const artifact = rest[0];
        const quote = flags.quote;
        const body = flags.body;
        if (!artifact || !quote || !body) {
          stdout.write(USAGE);
          return 2;
        }
        const path = resolve(ctx.cwd, artifact);
        const text = await readFile(path, "utf8").catch(() => undefined);
        if (text === undefined) {
          stdout.write(`dirgha comments: cannot read ${artifact}\n`);
          return 1;
        }
        const start = text.indexOf(quote);
        if (start === -1) {
          stdout.write(`dirgha comments: quote not found in ${artifact}\n`);
          return 1;
        }
        const thread = await new CommentStore(path).create({
          quote,
          body,
          author: flags.author ?? "human",
          start,
        });
        printThread(thread, flags.json);
        return 0;
      }
      case "reply": {
        const [artifact, id] = rest;
        if (!artifact || !id || !flags.body) {
          stdout.write(USAGE);
          return 2;
        }
        try {
          const thread = await new CommentStore(resolve(ctx.cwd, artifact)).reply(
            id,
            flags.body,
            flags.author ?? "agent",
          );
          printThread(thread, flags.json);
          return 0;
        } catch (error) {
          stdout.write(`dirgha comments: ${(error as Error).message}\n`);
          return 1;
        }
      }
      case "set-status": {
        const [artifact, id, next] = rest;
        if (!artifact || !id || (next !== "open" && next !== "resolved")) {
          stdout.write(USAGE);
          return 2;
        }
        try {
          const thread = await new CommentStore(
            resolve(ctx.cwd, artifact),
          ).setStatus(id, next as CommentStatus);
          printThread(thread, flags.json);
          return 0;
        } catch (error) {
          stdout.write(`dirgha comments: ${(error as Error).message}\n`);
          return 1;
        }
      }
      case "send": {
        const [artifact, id] = rest;
        if (!artifact || !id) {
          stdout.write(USAGE);
          return 2;
        }
        const thread = await new CommentStore(resolve(ctx.cwd, artifact)).read(id);
        if (!thread) {
          stdout.write(`dirgha comments: no comment thread "${id}"\n`);
          return 1;
        }
        stdout.write(`${sendToBotDraft(thread)}\n`);
        return 0;
      }
      default:
        stdout.write(USAGE);
        return 2;
    }
  },
};
