/**
 * `dirgha agent` — the local inter-session mailbox.
 *
 *   dirgha agent send <session> "<message>" [--from <session>] [--id <id>] [--json]
 *   dirgha agent inbox [<session>] [--wait <seconds>] [--all] [--json]
 *   dirgha agent read <id> [--session <session>] [--json]
 *
 * Every command talks to the same SQLite file a running session already uses
 * (`~/.dirgha/dirgha.db`). No daemon, no port, no network socket: the durable
 * row is the transport. See `docs/agent-bus.md`.
 *
 * Exit codes: 0 success, 1 usage/refusal, 2 `--wait` deadline expired.
 */

import { randomUUID } from "node:crypto";
import { env, stderr, stdout } from "node:process";
import type { Subcommand, SubcommandCtx } from "./index.js";
import { parseFlags, type ParsedFlags } from "../flags.js";
import {
  Mailbox,
  MailboxError,
  type MailboxMessage,
  openMailbox,
} from "../../state/mailbox.js";

const EXIT_OK = 0;
const EXIT_FAILED = 1;
const EXIT_TIMEOUT = 2;

function defaultSession(): string {
  const fromEnv = env.DIRGHA_SESSION_ID?.trim();
  return fromEnv && fromEnv.length > 0 ? fromEnv : "cli";
}

function sessionFrom(flags: Record<string, string | boolean>, positional?: string): string {
  if (typeof flags.session === "string") return flags.session;
  if (positional) return positional;
  return defaultSession();
}

function counts(value: string | boolean | undefined): number | undefined {
  if (value === undefined) return undefined;
  const raw = typeof value === "string" ? value.trim() : "";
  if (raw === "") return undefined;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : NaN;
}

function render(message: MailboxMessage, json: boolean): void {
  if (json) {
    stdout.write(`${JSON.stringify(message, null, 2)}\n`);
    return;
  }
  const created = new Date(message.createdAt).toISOString();
  stdout.write(
    `id=${message.id} from=${message.fromSession} to=${message.toSession} ` +
      `created=${created} attempt=${message.attempt}` +
      `${message.readAt ? " read" : message.deliveredAt ? " delivered" : " undelivered"}\n`,
  );
}

function renderBody(message: MailboxMessage, json: boolean): void {
  if (json) {
    stdout.write(`${JSON.stringify(message, null, 2)}\n`);
    return;
  }
  stdout.write(message.body.endsWith("\n") ? message.body : `${message.body}\n`);
}

function fail(error: unknown): number {
  if (error instanceof MailboxError) {
    stderr.write(`${error.code}: ${error.message}\n`);
    return EXIT_FAILED;
  }
  stderr.write(`MAILBOX-FAILED: ${error instanceof Error ? error.message : String(error)}\n`);
  return EXIT_FAILED;
}

function printHelp(): void {
  stdout.write(
    `dirgha agent — durable messages between sessions (local only)

Usage:
  dirgha agent send <session> "<message>"   Send one message
  dirgha agent inbox [<session>]            List undelivered messages
  dirgha agent read <id>                    Read one message and mark it read

Options:
  --from <session>      Sender (send); defaults to $DIRGHA_SESSION_ID or "cli"
  --session <session>   Recipient (inbox/read); defaults to $DIRGHA_SESSION_ID or "cli"
  --id <id>             Idempotency key (send); a repeated id is refused
  --wait <seconds>      Block up to this long for one message (inbox)
  --all                 Include delivered messages (inbox)
  --json                Machine-readable output

Exit codes: 0 ok, 1 refused/usage, 2 --wait timed out.
No message body is ever written to the audit log.
`,
  );
}

function printInbox(messages: MailboxMessage[], json: boolean, session: string): void {
  if (json) {
    stdout.write(`${JSON.stringify({ session, messages }, null, 2)}\n`);
    return;
  }
  if (messages.length === 0) {
    stdout.write(`no messages for ${session}\n`);
    return;
  }
  for (const message of messages) render(message, false);
}

export async function runAgent(argv: string[], _ctx?: SubcommandCtx): Promise<number> {
  const [action, ...rest] = argv;
  if (!action || action === "help" || action === "--help" || action === "-h") {
    printHelp();
    return EXIT_OK;
  }

  switch (action) {
    case "send":
      return send(rest);
    case "inbox":
      return inbox(rest);
    case "read":
      return read(rest);
    default:
      stderr.write(`agent: unknown subcommand "${action}"\n`);
      printHelp();
      return EXIT_FAILED;
  }
}

function send(argv: string[]): number {
  const parsed: ParsedFlags = parseFlags(argv);
  const flags = parsed.flags;
  const [to, ...words] = parsed.positionals;
  const body = words.join(" ").trim();
  if (!to || body.length === 0) {
    stderr.write('usage: dirgha agent send <session> "<message>" [--from <session>] [--id <id>]\n');
    return EXIT_FAILED;
  }
  const from =
    typeof flags.from === "string" ? flags.from : defaultSession();
  const id = typeof flags.id === "string" ? flags.id : randomUUID();

  try {
    const mailbox = openMailbox();
    const message = mailbox.send({ from, to, body, id });
    if (flags.json === true) {
      stdout.write(
        `${JSON.stringify(
          {
            id: message.id,
            from: message.fromSession,
            to: message.toSession,
            createdAt: message.createdAt,
            attempt: message.attempt,
          },
          null,
          2,
        )}\n`,
      );
    } else {
      stdout.write(`sent ${message.id} from=${message.fromSession} to=${message.toSession}\n`);
    }
    return EXIT_OK;
  } catch (error) {
    return fail(error);
  }
}

async function inbox(argv: string[]): Promise<number> {
  const parsed = parseFlags(argv);
  const flags = parsed.flags;
  const session = sessionFrom(flags, parsed.positionals[0]);
  const seconds = flags.wait === true ? 30 : counts(flags.wait);

  try {
    const mailbox: Mailbox = openMailbox();

    if (seconds !== undefined) {
      if (Number.isNaN(seconds)) {
        stderr.write("usage: --wait takes a non-negative number of seconds\n");
        return EXIT_FAILED;
      }
      const message = await mailbox.wait(session, { timeoutMs: seconds * 1000 });
      if (!message) {
        stderr.write(
          `MAILBOX-TIMEOUT: no message for ${session} within ${seconds}s; nothing was delivered\n`,
        );
        return EXIT_TIMEOUT;
      }
      renderBody(message, flags.json === true);
      return EXIT_OK;
    }

    const messages = mailbox.inbox(session, {
      includeDelivered: flags.all === true,
      limit: 50,
    });
    printInbox(messages, flags.json === true, session);
    return EXIT_OK;
  } catch (error) {
    return fail(error);
  }
}

function read(argv: string[]): number {
  const parsed = parseFlags(argv);
  const flags = parsed.flags;
  const id = parsed.positionals[0];
  if (!id) {
    stderr.write("usage: dirgha agent read <id> [--session <session>]\n");
    return EXIT_FAILED;
  }
  const session = sessionFrom(flags);

  try {
    const mailbox = openMailbox();
    const message = mailbox.read(id, session);
    renderBody(message, flags.json === true);
    return EXIT_OK;
  } catch (error) {
    return fail(error);
  }
}

export const agentSubcommand: Subcommand = {
  name: "agent",
  description: "Send and receive durable messages between local sessions",
  run: runAgent,
};
