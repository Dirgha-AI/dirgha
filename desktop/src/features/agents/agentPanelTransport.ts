/**
 * Agent panel transport (dirgha-M20) — the desktop mailbox's data layer.
 *
 * Discovery (see docs/desktop-agent-panel.md): the webview cannot spawn a
 * process, and the house backend pattern (frontend -> Tauri `rpc_request` ->
 * Python App Server) has no mailbox method. Adding App Server RPC methods
 * plus generated types for a read-mostly panel is not bounded, so the panel
 * talks to this small interface instead. The production implementation
 * (`CliAgentTransport`) shells the existing Dirgha CLI as an argv array —
 * `dirgha agent inbox --json`, `dirgha agent task list|show|... --json`,
 * `dirgha agent send --json` — through an injected runner. The desktop
 * runner is the thin Tauri command in `desktopAgentTransport.ts`; tests
 * inject fixture runners. There is no shared-database coupling and no new
 * server: the CLI's JSON is the whole contract.
 *
 * Integrate-first (POLICY.md): no new dependency. The CLI, React, and Tauri
 * are adopted components already pinned in this tree; spawning uses the
 * host's argv-array process API, never a shell string, so user text can
 * never be reinterpreted as shell syntax. JSON shapes are checked with the
 * small hand validators below (zod is not in this tree — the same call the
 * M19 CLI made in `src/state/agent-tasks.ts`).
 */

export const TASK_STATES = [
  "submitted",
  "working",
  "input-required",
  "completed",
  "failed",
  "canceled",
] as const;

export type TaskState = (typeof TASK_STATES)[number];

export const TERMINAL_TASK_STATES: ReadonlySet<TaskState> = new Set([
  "completed",
  "failed",
  "canceled",
]);

/** One `agent_mail` row as `dirgha agent inbox --all --json` prints it. */
export interface InboxMessage {
  id: string;
  fromSession: string;
  toSession: string;
  body: string;
  createdAt: number;
  deliveredAt: number | null;
  readAt: number | null;
  attempt: number;
}

/** One `agent_tasks` row as `dirgha agent task list --json` prints it. */
export interface AgentTaskSummary {
  id: string;
  fromSession: string;
  toSession: string;
  skillId: string | null;
  state: TaskState;
  attempt: number;
  createdAt: number;
  expiresAt: number | null;
  updatedAt: number;
}

/** What `dirgha agent send --json` prints on success. */
export interface SentMessage {
  id: string;
  from: string;
  to: string;
  createdAt: number;
  attempt: number;
}

export type TaskTransitionVerb =
  | "working"
  | "input-required"
  | "complete"
  | "fail"
  | "cancel";

export interface SendMessageInput {
  from: string;
  to: string;
  body: string;
}

export interface TaskTransitionInput {
  id: string;
  verb: TaskTransitionVerb;
  actor: string;
  /** Only for `input-required`; carried as one `--message=<value>` token. */
  message?: string;
}

/** The panel's whole backend surface. Everything else is presentation. */
export interface AgentPanelTransport {
  listInbox(session: string): Promise<InboxMessage[]>;
  listTasks(session: string): Promise<AgentTaskSummary[]>;
  sendMessage(input: SendMessageInput): Promise<SentMessage>;
  createTask(input: SendMessageInput): Promise<AgentTaskSummary>;
  taskTransition(input: TaskTransitionInput): Promise<AgentTaskSummary>;
}

/** Result of running the CLI once. `exitCode` is the process exit code. */
export interface CliRunResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

/**
 * Runs the Dirgha CLI with an argv array (never a shell string). The desktop
 * implementation is a Tauri command; tests use fixtures. A runner signals
 * "no CLI binary" by throwing {@link AgentCliMissingError} (or any error
 * carrying code `ENOENT` / `AGENT_CLI_NOT_FOUND`, which the transport maps).
 */
export type CliRunner = (argv: string[]) => Promise<CliRunResult>;

/** The `dirgha` binary (or a desktop host for it) is not available. */
export class AgentCliMissingError extends Error {
  readonly code = "AGENT_CLI_MISSING";
  constructor(message = "the `dirgha` CLI was not found on PATH") {
    super(message);
    this.name = "AgentCliMissingError";
  }
}

/** The CLI ran but its stdout was not the JSON shape the contract requires. */
export class AgentCliMalformedError extends Error {
  readonly code = "AGENT_CLI_MALFORMED";
  constructor(readonly detail: string) {
    super(`the CLI output could not be read: ${detail}`);
    this.name = "AgentCliMalformedError";
  }
}

/** The CLI ran and refused (non-zero exit); `stderr` carries its exact words. */
export class AgentCliExitedError extends Error {
  readonly code = "AGENT_CLI_EXITED";
  constructor(
    readonly exitCode: number,
    readonly stderr: string,
  ) {
    super(
      stderr
        ? `the CLI exited ${exitCode}: ${stderr}`
        : `the CLI exited ${exitCode} with no message`,
    );
    this.name = "AgentCliExitedError";
  }
}

/** The panel itself refused the input before anything was sent to the CLI. */
export class AgentPanelBadRequestError extends Error {
  readonly code = "AGENT_PANEL_BAD_REQUEST";
  constructor(message: string) {
    super(message);
    this.name = "AgentPanelBadRequestError";
  }
}

/* ------------------------------ argv shapes ------------------------------ */
/*
 * The exact argv arrays are exported so tests (and reviewers) can pin the
 * contract. Bodies go after `--`: the CLI flag parser treats everything
 * after `--` as positional text, so a body beginning with `-` still arrives
 * intact, and as ONE array element it can never become shell syntax because
 * no shell is involved at any layer.
 */

export function inboxArgv(session: string): string[] {
  return ["agent", "inbox", session, "--all", "--json"];
}

export function taskListArgv(session: string): string[] {
  return ["agent", "task", "list", session, "--json"];
}

export function sendArgv(input: SendMessageInput): string[] {
  return [
    "agent",
    "send",
    input.to,
    "--from",
    input.from,
    "--json",
    "--",
    input.body,
  ];
}

export function taskCreateArgv(input: SendMessageInput): string[] {
  return [
    "agent",
    "task",
    "create",
    input.to,
    "--from",
    input.from,
    "--json",
    "--",
    input.body,
  ];
}

export function taskTransitionArgv(input: TaskTransitionInput): string[] {
  const argv = [
    "agent",
    "task",
    input.verb,
    input.id,
    "--actor",
    input.actor,
    "--json",
  ];
  if (input.verb === "input-required" && input.message !== undefined) {
    // `--key=value` form: the value survives even if it starts with `-`,
    // which the space-separated form would swallow as a boolean flag.
    argv.splice(argv.length - 1, 0, `--message=${input.message}`);
  }
  return argv;
}

/* ------------------------------- validation ------------------------------ */

/** Mirrors the CLI's session-id rule (`src/state/mailbox.ts`). */
const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

function assertSessionId(label: string, value: string): string {
  const id = String(value ?? "").trim();
  if (!SESSION_ID.test(id)) {
    throw new AgentPanelBadRequestError(
      `a ${label} session id is 1-128 characters of A-Z a-z 0-9 . _ -; got ${JSON.stringify(value)}`,
    );
  }
  return id;
}

function assertBody(body: string): string {
  if (typeof body !== "string" || body.trim().length === 0) {
    throw new AgentPanelBadRequestError("a message body is required");
  }
  return body;
}

export function isTaskState(value: unknown): value is TaskState {
  return (
    typeof value === "string" &&
    (TASK_STATES as readonly string[]).includes(value)
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function fail(path: string, expected: string): never {
  throw new AgentCliMalformedError(`${path} ${expected}`);
}

function stringField(record: Record<string, unknown>, key: string, path: string): string {
  const value = record[key];
  if (typeof value !== "string") fail(path, "must be a string");
  return value;
}

function numberField(record: Record<string, unknown>, key: string, path: string): number {
  const value = record[key];
  if (typeof value !== "number" || !Number.isFinite(value)) {
    fail(path, "must be a finite number");
  }
  return value;
}

function nullableNumberField(
  record: Record<string, unknown>,
  key: string,
  path: string,
): number | null {
  const value = record[key];
  if (value === null) return null;
  if (typeof value !== "number" || !Number.isFinite(value)) {
    fail(path, "must be a finite number or null");
  }
  return value;
}

/* --------------------------------- parsing ------------------------------- */

export function parseInboxJson(text: string): InboxMessage[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new AgentCliMalformedError(
      `inbox output is not JSON (${error instanceof Error ? error.message : String(error)}); first bytes: ${JSON.stringify(text.slice(0, 80))}`,
    );
  }
  if (!isRecord(parsed)) fail("inbox output", "must be a JSON object");
  const messages = parsed["messages"];
  if (!Array.isArray(messages)) fail("inbox.messages", "must be an array");
  return messages.map((entry, index) => {
    const path = `inbox.messages[${index}]`;
    if (!isRecord(entry)) fail(path, "must be an object");
    return {
      id: stringField(entry, "id", `${path}.id`),
      fromSession: stringField(entry, "fromSession", `${path}.fromSession`),
      toSession: stringField(entry, "toSession", `${path}.toSession`),
      body: stringField(entry, "body", `${path}.body`),
      createdAt: numberField(entry, "createdAt", `${path}.createdAt`),
      deliveredAt: nullableNumberField(entry, "deliveredAt", `${path}.deliveredAt`),
      readAt: nullableNumberField(entry, "readAt", `${path}.readAt`),
      attempt: numberField(entry, "attempt", `${path}.attempt`),
    };
  });
}

function parseTaskRecord(value: unknown, path: string): AgentTaskSummary {
  if (!isRecord(value)) fail(path, "must be an object");
  const state = value["state"];
  if (!isTaskState(state)) {
    fail(`${path}.state`, `must be one of ${TASK_STATES.join(", ")}; got ${JSON.stringify(state)}`);
  }
  const skillId = value["skillId"];
  if (skillId !== null && typeof skillId !== "string") {
    fail(`${path}.skillId`, "must be a string or null");
  }
  return {
    id: stringField(value, "id", `${path}.id`),
    fromSession: stringField(value, "fromSession", `${path}.fromSession`),
    toSession: stringField(value, "toSession", `${path}.toSession`),
    skillId,
    state,
    attempt: numberField(value, "attempt", `${path}.attempt`),
    createdAt: numberField(value, "createdAt", `${path}.createdAt`),
    expiresAt: nullableNumberField(value, "expiresAt", `${path}.expiresAt`),
    updatedAt: numberField(value, "updatedAt", `${path}.updatedAt`),
  };
}

export function parseTaskListJson(text: string): AgentTaskSummary[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new AgentCliMalformedError(
      `task list output is not JSON (${error instanceof Error ? error.message : String(error)}); first bytes: ${JSON.stringify(text.slice(0, 80))}`,
    );
  }
  if (!isRecord(parsed)) fail("task list output", "must be a JSON object");
  const tasks = parsed["tasks"];
  if (!Array.isArray(tasks)) fail("task list.tasks", "must be an array");
  return tasks.map((entry, index) => parseTaskRecord(entry, `tasks[${index}]`));
}

export function parseSentJson(text: string): SentMessage {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new AgentCliMalformedError(
      `send output is not JSON (${error instanceof Error ? error.message : String(error)}); first bytes: ${JSON.stringify(text.slice(0, 80))}`,
    );
  }
  if (!isRecord(parsed)) fail("send output", "must be a JSON object");
  return {
    id: stringField(parsed, "id", "send.id"),
    from: stringField(parsed, "from", "send.from"),
    to: stringField(parsed, "to", "send.to"),
    createdAt: numberField(parsed, "createdAt", "send.createdAt"),
    attempt: numberField(parsed, "attempt", "send.attempt"),
  };
}

/** `task create` / transitions print a TaskView; the panel needs its task. */
export function parseTaskViewJson(text: string, label: string): AgentTaskSummary {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new AgentCliMalformedError(
      `${label} output is not JSON (${error instanceof Error ? error.message : String(error)}); first bytes: ${JSON.stringify(text.slice(0, 80))}`,
    );
  }
  if (!isRecord(parsed)) fail(`${label} output`, "must be a JSON object");
  return parseTaskRecord(parsed["task"], `${label}.task`);
}

/* -------------------------------- transport ------------------------------ */

function isMissingCliSignal(error: unknown): boolean {
  if (error instanceof AgentCliMissingError) return true;
  if (typeof error === "object" && error !== null) {
    const code = (error as { code?: unknown }).code;
    if (code === "ENOENT" || code === "AGENT_CLI_NOT_FOUND") return true;
  }
  return false;
}

/**
 * Production transport over the CLI. The runner is the only platform seam:
 * in the desktop app it is a Tauri command spawning `dirgha` with this argv
 * array; in tests it is a fixture. Every failure is one of the typed errors
 * above — never an empty list pretending to be an answer.
 */
export class CliAgentTransport implements AgentPanelTransport {
  constructor(private readonly run: CliRunner) {}

  private async invoke(argv: string[]): Promise<string> {
    let result: CliRunResult;
    try {
      result = await this.run(argv);
    } catch (error) {
      if (isMissingCliSignal(error)) {
        throw error instanceof AgentCliMissingError
          ? error
          : new AgentCliMissingError(
              error instanceof Error ? error.message : "the `dirgha` CLI was not found on PATH",
            );
      }
      throw error;
    }
    if (result.exitCode !== 0) {
      throw new AgentCliExitedError(result.exitCode, result.stderr.trim().slice(0, 500));
    }
    return result.stdout;
  }

  async listInbox(session: string): Promise<InboxMessage[]> {
    const id = assertSessionId("inbox", session);
    return parseInboxJson(await this.invoke(inboxArgv(id)));
  }

  async listTasks(session: string): Promise<AgentTaskSummary[]> {
    const id = assertSessionId("task list", session);
    return parseTaskListJson(await this.invoke(taskListArgv(id)));
  }

  async sendMessage(input: SendMessageInput): Promise<SentMessage> {
    const to = assertSessionId("target", input.to);
    const from = assertSessionId("from", input.from);
    const body = assertBody(input.body);
    return parseSentJson(await this.invoke(sendArgv({ from, to, body })));
  }

  async createTask(input: SendMessageInput): Promise<AgentTaskSummary> {
    const to = assertSessionId("target", input.to);
    const from = assertSessionId("from", input.from);
    const body = assertBody(input.body);
    return parseTaskViewJson(
      await this.invoke(taskCreateArgv({ from, to, body })),
      "task create",
    );
  }

  async taskTransition(input: TaskTransitionInput): Promise<AgentTaskSummary> {
    const id = String(input.id ?? "").trim();
    if (!id || id.length > 128) {
      throw new AgentPanelBadRequestError("a task id is 1-128 characters");
    }
    const actor = assertSessionId("actor", input.actor);
    return parseTaskViewJson(
      await this.invoke(taskTransitionArgv({ ...input, actor })),
      "task transition",
    );
  }
}
