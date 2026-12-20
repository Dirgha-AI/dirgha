/**
 * `dirgha agent` — the local inter-session mailbox (M14) plus Agent Card and
 * task lifecycle over it (M19).
 *
 *   dirgha agent send <session> "<message>" [--from <session>] [--id <id>] [--dry-run] [--json]
 *   dirgha agent inbox [<session>] [--wait <seconds>] [--all] [--json]
 *   dirgha agent read <id> [--session <session>] [--json]
 *   dirgha agent card [--session <s>] [--file <path>] [--json]
 *   dirgha agent task create <session> "<message>" [--from <s>] [--skill <id>] [--wait <s>] [--json]
 *   dirgha agent task list [<session>] [--json]
 *   dirgha agent task show <id> [--json]
 *   dirgha agent task working|input-required|complete|fail|cancel <id> [--actor <s>] [--message "<q>"] [--reason "<r>"] [--json]
 *   dirgha agent export-task <id> [--file <path>] [--json]
 *   dirgha agent import-task <file> [--json]
 *
 * Every command talks to the same SQLite file a running session already uses
 * (`~/.dirgha/dirgha.db`). No daemon, no port, no network socket: the durable
 * row is the transport. Cards describe that local mailbox truthfully
 * (streaming/pushNotifications stay false; there is no HTTP endpoint). See
 * `docs/agent-bus.md`.
 *
 * Exit codes: 0 success, 1 usage/refusal, 2 `--wait` deadline expired.
 */

import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { env, stderr, stdout } from "node:process";
import type { Subcommand, SubcommandCtx } from "./index.js";
import { parseFlags, type ParsedFlags } from "../flags.js";
import {
  Mailbox,
  MailboxError,
  planMailboxSend,
  renderMailboxSendPlan,
  type MailboxMessage,
  openMailbox,
} from "../../state/mailbox.js";
import {
  AGENT_CARD_INVALID_CODE,
  AGENT_TASK_BAD_REQUEST_CODE,
  AgentTaskError,
  agentSkillsFromRegistry,
  buildAgentCard,
  openAgentTaskStore,
  validateAgentCard,
  type AgentSkill,
  type AgentTaskStore,
  type TaskView,
} from "../../state/agent-tasks.js";
import { builtInTools } from "../../tools/index.js";
import { generateEd25519Keypair } from "../../safety/lokahi-crypto.js";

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
  if (error instanceof AgentTaskError) {
    stderr.write(`${error.code}: ${error.message}\n`);
    return EXIT_FAILED;
  }
  stderr.write(`MAILBOX-FAILED: ${error instanceof Error ? error.message : String(error)}\n`);
  return EXIT_FAILED;
}

const PKG_VERSION: string = (() => {
  try {
    const req = createRequire(import.meta.url);
    const pkg = req("../../../package.json") as { version?: string };
    return typeof pkg.version === "string" ? pkg.version : "0.0.0-dev";
  } catch {
    return "0.0.0-dev";
  }
})();

/** Card skills are derived from the real built-in tool registry, never invented. */
export function registeredAgentSkills(): AgentSkill[] {
  return agentSkillsFromRegistry(builtInTools);
}

function knownSkillIds(): Set<string> {
  return new Set(builtInTools.map((tool) => tool.name));
}

function buildCardFor(session: string) {
  const card = buildAgentCard({
    sessionId: session,
    version: PKG_VERSION,
    skills: registeredAgentSkills(),
  });
  const reasons = validateAgentCard(card, knownSkillIds());
  if (reasons.length > 0) {
    throw new AgentTaskError(
      AGENT_CARD_INVALID_CODE,
      `agent card failed validation: ${reasons.join("; ")}`,
    );
  }
  return card;
}

/**
 * The bundle-signing keypair, persisted under ~/.dirgha/agent-keys/ and
 * created on first export (private key 0600). Import needs no local key:
 * the public key travels inside the bundle.
 */
function loadOrCreateBundlePrivateKey(): string {
  const dir = join(homedir(), ".dirgha", "agent-keys");
  const privatePath = join(dir, "task-bundle.private.pem");
  const publicPath = join(dir, "task-bundle.public.pem");
  if (existsSync(privatePath)) {
    return readFileSync(privatePath, "utf8");
  }
  const keypair = generateEd25519Keypair();
  mkdirSync(dir, { recursive: true });
  writeFileSync(privatePath, keypair.privateKeyPem, { encoding: "utf8", mode: 0o600 });
  writeFileSync(publicPath, keypair.publicKeyPem, "utf8");
  return keypair.privateKeyPem;
}

function openTaskStore(withSigningKey: boolean): AgentTaskStore {
  return openAgentTaskStore(
    withSigningKey
      ? { signingPrivateKeyPem: loadOrCreateBundlePrivateKey() }
      : {},
  );
}

function actorFrom(flags: ParsedFlags["flags"]): string {
  if (typeof flags.actor === "string") return flags.actor;
  return sessionFrom(flags);
}

function reasonFrom(flags: ParsedFlags["flags"]): string | undefined {
  return typeof flags.reason === "string" ? flags.reason : undefined;
}

function renderTask(view: TaskView, json: boolean): void {
  if (json) {
    stdout.write(`${JSON.stringify(view, null, 2)}\n`);
    return;
  }
  const { task } = view;
  stdout.write(
    `task=${task.id} state=${task.state} from=${task.fromSession} ` +
      `to=${task.toSession}${task.skillId ? ` skill=${task.skillId}` : ""} ` +
      `attempt=${task.attempt} created=${new Date(task.createdAt).toISOString()}` +
      `${task.expiresAt !== null ? ` expires=${new Date(task.expiresAt).toISOString()}` : ""}\n`,
  );
  for (const entry of view.history) {
    stdout.write(
      `  ${entry.seq}. ${entry.fromState ?? "none"} -> ${entry.toState} ` +
        `by=${entry.actor} at=${new Date(entry.at).toISOString()}` +
        `${entry.reason ? ` (${entry.reason})` : ""}\n`,
    );
  }
}

function printHelp(): void {
  stdout.write(
    `dirgha agent — durable messages between sessions (local only)

Usage:
  dirgha agent send <session> "<message>"   Send one message (--dry-run: print the plan)
  dirgha agent inbox [<session>]            List undelivered messages
  dirgha agent read <id>                    Read one message and mark it read
  dirgha agent card [--file <path>]         Emit this session's Agent Card JSON
  dirgha agent task create <session> "<m>"  Create a task (submitted) + mailbox request
  dirgha agent task list [<session>]        List tasks for a session (to or from it)
  dirgha agent task show <id>               Show task, history and receipts
  dirgha agent task working <id>            submitted/input-required -> working
  dirgha agent task input-required <id>     working -> input-required [--message "<q>"]
  dirgha agent task complete|fail <id>      working/input-required -> completed/failed
  dirgha agent task cancel <id>             working -> canceled (only from working)
  dirgha agent export-task <id>             Signed JSON bundle for one task
  dirgha agent import-task <file>           Verify + import a bundle (all-or-nothing)

Options:
  --from <session>      Sender (send/create); defaults to $DIRGHA_SESSION_ID or "cli"
  --session <session>   Recipient (inbox/read/card); defaults to $DIRGHA_SESSION_ID or "cli"
  --actor <session>     Actor recorded on a task transition
  --id <id>             Idempotency key (send/task create); a repeated id is refused
  --skill <id>          Registered capability the task needs (task create)
  --wait <seconds>      Block up to this long for one message (inbox); task expiry (create)
  --message "<text>"    Question delivered via the mailbox (task input-required)
  --reason "<text>"     Reason recorded on a task transition
  --file <path>         Write the card/bundle to a file instead of stdout
  --all                 Include delivered messages (inbox)
  --dry-run             Print the send plan; write nothing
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
    case "card":
      return card(rest);
    case "task":
      return task(rest);
    case "export-task":
      return exportTask(rest);
    case "import-task":
      return importTask(rest);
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
    if (flags["dry-run"] === true) {
      // Pure plan: no mailbox is opened, so no database file is created and
      // no audit row is appended.
      const plan = planMailboxSend({ from, to, body, id });
      if (flags.json === true) {
        stdout.write(`${JSON.stringify(plan, null, 2)}\n`);
      } else {
        stdout.write(`${renderMailboxSendPlan(plan)}\n`);
      }
      return EXIT_OK;
    }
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

function writeTextFile(path: string, text: string): void {
  const dir = dirname(path);
  if (dir && dir !== ".") mkdirSync(dir, { recursive: true });
  writeFileSync(path, text, "utf8");
}

function card(argv: string[]): number {
  const parsed = parseFlags(argv);
  const flags = parsed.flags;
  const session = sessionFrom(flags, parsed.positionals[0]);
  try {
    const agentCard = buildCardFor(session);
    const text = `${JSON.stringify(agentCard, null, 2)}\n`;
    if (typeof flags.file === "string") {
      writeTextFile(flags.file, text);
      if (flags.json === true) {
        stdout.write(`${JSON.stringify({ file: flags.file, card: agentCard }, null, 2)}\n`);
      } else {
        stdout.write(`wrote ${flags.file} for session ${session}\n`);
      }
      return EXIT_OK;
    }
    stdout.write(text);
    return EXIT_OK;
  } catch (error) {
    return fail(error);
  }
}

function task(argv: string[]): number {
  const [verb, ...rest] = argv;
  switch (verb) {
    case "create":
      return taskCreate(rest);
    case "list":
      return taskList(rest);
    case "show":
      return taskShow(rest);
    case "working":
      return taskTransition(rest, "working");
    case "input-required":
      return taskInputRequired(rest);
    case "complete":
      return taskTransition(rest, "completed");
    case "fail":
      return taskTransition(rest, "failed");
    case "cancel":
      return taskTransition(rest, "canceled");
    default:
      stderr.write(
        "usage: dirgha agent task create|list|show|working|input-required|complete|fail|cancel ...\n",
      );
      return EXIT_FAILED;
  }
}

function taskCreate(argv: string[]): number {
  const parsed = parseFlags(argv);
  const flags = parsed.flags;
  const [to, ...words] = parsed.positionals;
  const body = words.join(" ").trim();
  if (!to || body.length === 0) {
    stderr.write(
      'usage: dirgha agent task create <session> "<message>" [--from <s>] [--id <id>] [--skill <id>] [--wait <seconds>]\n',
    );
    return EXIT_FAILED;
  }
  const from = typeof flags.from === "string" ? flags.from : defaultSession();
  const skillId = typeof flags.skill === "string" ? flags.skill : undefined;
  if (skillId !== undefined && !knownSkillIds().has(skillId)) {
    stderr.write(
      `${AGENT_TASK_BAD_REQUEST_CODE}: skill ${JSON.stringify(skillId)} is not a registered capability\n`,
    );
    return EXIT_FAILED;
  }
  const waitSeconds = counts(flags.wait);
  if (waitSeconds !== undefined && Number.isNaN(waitSeconds)) {
    stderr.write("usage: --wait takes a non-negative number of seconds\n");
    return EXIT_FAILED;
  }
  try {
    const store = openTaskStore(false);
    const view = store.create({
      from,
      to,
      body,
      id: typeof flags.id === "string" ? flags.id : randomUUID(),
      ...(skillId !== undefined ? { skillId } : {}),
      ...(waitSeconds !== undefined ? { waitSeconds } : {}),
    });
    if (flags.json === true) {
      renderTask(view, true);
    } else {
      stdout.write(
        `created ${view.task.id} state=submitted from=${view.task.fromSession} to=${view.task.toSession}\n`,
      );
    }
    return EXIT_OK;
  } catch (error) {
    return fail(error);
  }
}

/**
 * Read-only listing for one session (dirgha-M20): the desktop agent panel
 * consumes this JSON; `listForSession` already applies expiry, so a task
 * past its deadline lists as failed/expired rather than as still open.
 */
function taskList(argv: string[]): number {
  const parsed = parseFlags(argv);
  const flags = parsed.flags;
  const session = sessionFrom(flags, parsed.positionals[0]);
  try {
    const tasks = openTaskStore(false).listForSession(session);
    if (flags.json === true) {
      stdout.write(`${JSON.stringify({ session, tasks }, null, 2)}\n`);
      return EXIT_OK;
    }
    if (tasks.length === 0) {
      stdout.write(`no tasks for ${session}\n`);
      return EXIT_OK;
    }
    for (const task of tasks) {
      stdout.write(
        `task=${task.id} state=${task.state} from=${task.fromSession} ` +
          `to=${task.toSession}${task.skillId ? ` skill=${task.skillId}` : ""} ` +
          `attempt=${task.attempt} created=${new Date(task.createdAt).toISOString()}` +
          `${task.expiresAt !== null ? ` expires=${new Date(task.expiresAt).toISOString()}` : ""}\n`,
      );
    }
    return EXIT_OK;
  } catch (error) {
    return fail(error);
  }
}

function taskShow(argv: string[]): number {
  const parsed = parseFlags(argv);
  const id = parsed.positionals[0];
  if (!id) {
    stderr.write("usage: dirgha agent task show <id> [--json]\n");
    return EXIT_FAILED;
  }
  try {
    const view = openTaskStore(false).get(id);
    renderTask(view, parsed.flags.json === true);
    return EXIT_OK;
  } catch (error) {
    return fail(error);
  }
}

function taskTransition(
  argv: string[],
  to: "working" | "completed" | "failed" | "canceled",
): number {
  const parsed = parseFlags(argv);
  const flags = parsed.flags;
  const id = parsed.positionals[0];
  if (!id) {
    stderr.write(`usage: dirgha agent task ${to} <id> [--actor <s>] [--reason "<r>"]\n`);
    return EXIT_FAILED;
  }
  try {
    const view = openTaskStore(false).transition(id, to, {
      actor: actorFrom(flags),
      ...(reasonFrom(flags) !== undefined ? { reason: reasonFrom(flags) } : {}),
    });
    renderTask(view, flags.json === true);
    return EXIT_OK;
  } catch (error) {
    return fail(error);
  }
}

function taskInputRequired(argv: string[]): number {
  const parsed = parseFlags(argv);
  const flags = parsed.flags;
  const id = parsed.positionals[0];
  if (!id) {
    stderr.write(
      'usage: dirgha agent task input-required <id> [--actor <s>] [--message "<question>"]\n',
    );
    return EXIT_FAILED;
  }
  try {
    const view = openTaskStore(false).askInput(id, {
      actor: actorFrom(flags),
      ...(typeof flags.message === "string" ? { message: flags.message } : {}),
      ...(reasonFrom(flags) !== undefined ? { reason: reasonFrom(flags) } : {}),
    });
    renderTask(view, flags.json === true);
    return EXIT_OK;
  } catch (error) {
    return fail(error);
  }
}

function exportTask(argv: string[]): number {
  const parsed = parseFlags(argv);
  const flags = parsed.flags;
  const id = parsed.positionals[0];
  if (!id) {
    stderr.write("usage: dirgha agent export-task <id> [--file <path>] [--json]\n");
    return EXIT_FAILED;
  }
  try {
    const store = openTaskStore(true);
    const view = store.get(id);
    const bundle = store.exportBundle(id, buildCardFor(view.task.toSession));
    const text = `${JSON.stringify(bundle, null, 2)}\n`;
    if (typeof flags.file === "string") {
      writeTextFile(flags.file, text);
      if (flags.json === true) {
        stdout.write(
          `${JSON.stringify({ file: flags.file, taskId: id, signerKeyFingerprint: bundle.signer_key_fingerprint }, null, 2)}\n`,
        );
      } else {
        stdout.write(`wrote ${flags.file} for task ${id}\n`);
      }
      return EXIT_OK;
    }
    stdout.write(text);
    return EXIT_OK;
  } catch (error) {
    return fail(error);
  }
}

function importTask(argv: string[]): number {
  const parsed = parseFlags(argv);
  const flags = parsed.flags;
  const file =
    typeof flags.file === "string" ? flags.file : parsed.positionals[0];
  if (!file) {
    stderr.write("usage: dirgha agent import-task <file> [--json]\n");
    return EXIT_FAILED;
  }
  let bundle: unknown;
  try {
    bundle = JSON.parse(readFileSync(file, "utf8")) as unknown;
  } catch (error) {
    stderr.write(
      `AGENT-BUNDLE-INVALID: cannot read bundle ${JSON.stringify(file)}: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    return EXIT_FAILED;
  }
  try {
    const view = openTaskStore(false).importBundle(bundle, {
      knownSkillIds: knownSkillIds(),
    });
    renderTask(view, flags.json === true);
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
