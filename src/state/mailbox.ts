/**
 * state/mailbox.ts — durable session-to-session messages.
 *
 * Dirgha already has the two halves this needs, so it builds neither:
 *
 *  - **SQLite** (public domain, already adopted) owns durability and the
 *    atomic claim. The guarded `UPDATE ... WHERE delivered_at IS NULL` is the
 *    delivery claim, exactly the pattern `claimNextDeviceTask` uses in the
 *    control plane and `ReplayGuard` mirrors in `fleet/host-session.ts`.
 *  - **The existing local session store** (`~/.dirgha/dirgha.db`, WAL,
 *    `state/db.ts`) owns the file. This module adds one table to it; it does
 *    not open a second database, start a daemon, bind a port or call a cloud
 *    relay.
 *
 * Delivery policy, mirroring the host-session rules:
 *
 *  1. **At most once.** `claim()` picks the oldest undelivered row, then
 *     updates it with `WHERE delivered_at IS NULL`. If the update changed no
 *     row another reader won the race, and this caller gets nothing rather
 *     than the same message twice.
 *  2. **Idempotent send.** The caller may supply the id; a second send of the
 *     same id is refused (`MAILBOX-DUPLICATE`), never duplicated.
 *  3. **Refuse, do not evict.** A recipient at its backlog cap refuses new
 *     mail (`MAILBOX-FULL`). Nothing already queued is dropped.
 *  4. **A dead recipient is not a lost message.** The row outlives the
 *     process; the next `inbox --wait` or `read` delivers it once.
 *  5. **The body never reaches a log.** Only id, endpoints, byte count and
 *     attempt are logged. `body` is returned to the caller of `read`/`wait`,
 *     never written to the audit sink.
 */

import { randomUUID } from "node:crypto";
import { appendFileSync } from "node:fs";
import { ensurePrivateDirSync, PRIVATE_FILE_MODE, restrictFilePermissionsSync } from "../utils/fs.js";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Database } from "better-sqlite3";
import { openDb } from "./db.js";
import { MAILBOX_SCHEMA } from "./mailbox-schema.js";
import {
  assertRealDispatchAllowed,
  makeDryRunPlan,
  renderDryRunPlan,
  type DryRunPlan,
} from "../safety/dry-run.js";

/** Codes are part of the CLI contract; a caller greps the first token. */
export const MAILBOX_DUPLICATE_CODE = "MAILBOX-DUPLICATE";
export const MAILBOX_FULL_CODE = "MAILBOX-FULL";
export const MAILBOX_NOT_FOUND_CODE = "MAILBOX-NOT-FOUND";
export const MAILBOX_NOT_YOURS_CODE = "MAILBOX-NOT-YOURS";
export const MAILBOX_BAD_REQUEST_CODE = "MAILBOX-BAD-REQUEST";
export const MAILBOX_UNAVAILABLE_CODE = "MAILBOX-UNAVAILABLE";
export const MAILBOX_BODY_TOO_LARGE_CODE = "MAILBOX-BODY-TOO-LARGE";

/** How much undelivered mail one recipient may hold before send refuses. */
export const MAX_MAILBOX_BACKLOG = 512;
/** How large one body may be. Bounded so the row and any preview stay cheap. */
export const MAX_MAILBOX_BODY_BYTES = 64 * 1024;
/** Default poll interval for `inbox --wait`. */
export const MAILBOX_POLL_MS = 250;

/** A session id is a filename-safe token; `:` is excluded for the DAG grammar. */
const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export type MailboxErrorCode =
  | typeof MAILBOX_DUPLICATE_CODE
  | typeof MAILBOX_FULL_CODE
  | typeof MAILBOX_NOT_FOUND_CODE
  | typeof MAILBOX_NOT_YOURS_CODE
  | typeof MAILBOX_BAD_REQUEST_CODE
  | typeof MAILBOX_UNAVAILABLE_CODE
  | typeof MAILBOX_BODY_TOO_LARGE_CODE;

export class MailboxError extends Error {
  constructor(
    readonly code: MailboxErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "MailboxError";
  }
}

/** One stored message. `deliveredAt`/`readAt` are epoch milliseconds or null. */
export interface MailboxMessage {
  id: string;
  fromSession: string;
  toSession: string;
  body: string;
  createdAt: number;
  deliveredAt: number | null;
  readAt: number | null;
  attempt: number;
}

export interface MailboxSendInput {
  from: string;
  to: string;
  body: string;
  /** Caller-supplied idempotency key. Generated when absent. */
  id?: string;
}

/** The plan a dry-run send prints. It carries no database handle. */
export interface MailboxSendPlan {
  readonly dryRun: true;
  readonly action: "mailbox.send";
  readonly from: string;
  readonly to: string;
  readonly id: string;
  readonly bytes: number;
  readonly plan: DryRunPlan;
}

export type MailboxLogEventKind =
  | "agent-mail.sent"
  | "agent-mail.claimed"
  | "agent-mail.read"
  | "agent-mail.refused";

/**
 * Metadata only. There is deliberately no `body` field: a logger cannot leak
 * what it is never handed.
 */
export interface MailboxLogEvent {
  kind: MailboxLogEventKind;
  at: string;
  id?: string;
  from?: string;
  to?: string;
  bytes?: number;
  attempt?: number;
  code?: string;
}

export type MailboxLogger = (event: MailboxLogEvent) => void;

export interface MailboxOptions {
  db: Database;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  log?: MailboxLogger;
  maxBacklog?: number;
  maxBodyBytes?: number;
}

export interface MailboxWaitOptions {
  timeoutMs: number;
  pollMs?: number;
}

interface Row {
  id: string;
  from_session: string;
  to_session: string;
  body: string;
  created_at: number;
  delivered_at: number | null;
  read_at: number | null;
  attempt: number;
}

const SELECT_BY_ID = "SELECT * FROM agent_mail WHERE id = ?";
const SELECT_NEXT_UNDELIVERED = `
  SELECT * FROM agent_mail
   WHERE to_session = ? AND delivered_at IS NULL
   ORDER BY created_at ASC, rowid ASC
   LIMIT 1`;
const SELECT_INBOX = `
  SELECT * FROM agent_mail
   WHERE to_session = ? AND delivered_at IS NULL
   ORDER BY created_at ASC, rowid ASC
   LIMIT ?`;
const SELECT_INBOX_ALL = `
  SELECT * FROM agent_mail
   WHERE to_session = ?
   ORDER BY created_at ASC, rowid ASC
   LIMIT ?`;
const COUNT_UNDELIVERED = `
  SELECT COUNT(*) AS total FROM agent_mail
   WHERE to_session = ? AND delivered_at IS NULL`;
const INSERT = `
  INSERT INTO agent_mail
    (id, from_session, to_session, body, created_at, delivered_at, read_at, attempt)
  VALUES (?, ?, ?, ?, ?, NULL, NULL, 0)`;
const CLAIM = `
  UPDATE agent_mail
     SET delivered_at = ?, attempt = attempt + 1
   WHERE id = ? AND delivered_at IS NULL`;
const MARK_READ = `
  UPDATE agent_mail
     SET read_at = ?,
         delivered_at = COALESCE(delivered_at, ?),
         attempt = attempt + CASE WHEN delivered_at IS NULL THEN 1 ELSE 0 END
   WHERE id = ? AND read_at IS NULL`;

function toMessage(row: Row): MailboxMessage {
  return {
    id: String(row.id),
    fromSession: String(row.from_session),
    toSession: String(row.to_session),
    body: String(row.body),
    createdAt: Number(row.created_at),
    deliveredAt: row.delivered_at === null ? null : Number(row.delivered_at),
    readAt: row.read_at === null ? null : Number(row.read_at),
    attempt: Number(row.attempt),
  };
}

function assertSession(label: string, value: string): string {
  const id = String(value ?? "").trim();
  if (!SESSION_ID.test(id)) {
    throw new MailboxError(
      MAILBOX_BAD_REQUEST_CODE,
      `a ${label} session id is 1-128 characters of A-Z a-z 0-9 . _ -; got ${JSON.stringify(value)}`,
    );
  }
  return id;
}

interface ValidatedSend {
  from: string;
  to: string;
  body: string;
  bytes: number;
  id: string;
}

/** Pure validation shared by `send` and the dry-run planner. Touches no database. */
function validateSendInput(
  input: MailboxSendInput,
  maxBodyBytes: number,
): ValidatedSend {
  const from = assertSession("from", input.from);
  const to = assertSession("to", input.to);
  const body = typeof input.body === "string" ? input.body : "";
  if (body.length === 0) {
    throw new MailboxError(MAILBOX_BAD_REQUEST_CODE, "a message body is required");
  }
  const bytes = Buffer.byteLength(body, "utf8");
  if (bytes > maxBodyBytes) {
    throw new MailboxError(
      MAILBOX_BODY_TOO_LARGE_CODE,
      `body is ${bytes} bytes; the cap is ${maxBodyBytes}`,
    );
  }
  const id = (input.id ?? randomUUID()).trim();
  if (!id || id.length > 128) {
    throw new MailboxError(
      MAILBOX_BAD_REQUEST_CODE,
      "a message id is 1-128 characters",
    );
  }
  return { from, to, body, bytes, id };
}

/**
 * Plan a send without opening a mailbox or touching a database. This is the
 * dry-run for the mail-send flow: same validation as `send`, zero writes, no
 * audit event.
 */
export function planMailboxSend(
  input: MailboxSendInput,
  options: { maxBodyBytes?: number } = {},
): MailboxSendPlan {
  const maxBodyBytes = Math.max(1, options.maxBodyBytes ?? MAX_MAILBOX_BODY_BYTES);
  const { from, to, bytes, id } = validateSendInput(input, maxBodyBytes);
  const plan = makeDryRunPlan("mail-send", `deliver one message ${id} from ${from} to ${to}`, [
    `validate sender and recipient session ids`,
    `validate body (${bytes} bytes, cap ${maxBodyBytes})`,
    `insert agent_mail row ${id} (delivered_at NULL, attempt 0)`,
    `append agent-mail.sent audit event`,
    `return the stored message id`,
  ]);
  return { dryRun: true, action: "mailbox.send", from, to, id, bytes, plan };
}

/** Render a send plan exactly as the CLI prints it. */
export function renderMailboxSendPlan(plan: MailboxSendPlan): string {
  return renderDryRunPlan(plan.plan);
}

function isConstraintViolation(error: unknown): boolean {
  const code = (error as { code?: unknown })?.code;
  return typeof code === "string" && code.startsWith("SQLITE_CONSTRAINT");
}

/**
 * Default sink: the append-only audit JSONL, synchronously so a test can read
 * it straight after the call. Errors are swallowed — an unavailable audit log
 * must not fail a send that already committed.
 */
export function auditMailboxSink(event: MailboxLogEvent): void {
  try {
    const dir = join(homedir(), ".dirgha", "audit");
    ensurePrivateDirSync(dir);
    const file = join(dir, "events.jsonl");
    appendFileSync(
      file,
      JSON.stringify({ ts: event.at, ...event }) + "\n",
      { encoding: "utf8", mode: PRIVATE_FILE_MODE },
    );
    restrictFilePermissionsSync(file);
  } catch {
    /* best effort: audit is a degraded feature, not a fatal one */
  }
}

/** Create the table on a database that predates it (and on a fresh :memory:). */
export function ensureMailboxSchema(db: Database): void {
  db.exec(MAILBOX_SCHEMA);
}

/**
 * The mailbox over one SQLite connection. Two processes may each hold their
 * own connection to the same WAL file; `immediate` transactions serialise the
 * claim so a message is delivered to exactly one of them.
 */
export class Mailbox {
  private readonly db: Database;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly log: MailboxLogger;
  private readonly maxBacklog: number;
  private readonly maxBodyBytes: number;

  constructor(options: MailboxOptions) {
    this.db = options.db;
    this.now = options.now ?? (() => Date.now());
    this.sleep =
      options.sleep ??
      ((ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    this.log = options.log ?? auditMailboxSink;
    this.maxBacklog = Math.max(1, options.maxBacklog ?? MAX_MAILBOX_BACKLOG);
    this.maxBodyBytes = Math.max(1, options.maxBodyBytes ?? MAX_MAILBOX_BODY_BYTES);
  }

  /** Plan a send without touching the database. */
  planSend(input: MailboxSendInput): MailboxSendPlan {
    return planMailboxSend(input, { maxBodyBytes: this.maxBodyBytes });
  }

  /** Write one message. A repeated id is refused, not overwritten. */
  send(input: MailboxSendInput): MailboxMessage {
    const { from, to, body, bytes, id } = validateSendInput(input, this.maxBodyBytes);
    // Last line before the write: a dry-run can never reach this adapter.
    assertRealDispatchAllowed("mail-send");
    const createdAt = this.now();

    const write = this.db.transaction((): MailboxMessage => {
      const existing = this.db.prepare(SELECT_BY_ID).get(id) as Row | undefined;
      if (existing) {
        throw new MailboxError(
          MAILBOX_DUPLICATE_CODE,
          `message ${id} already exists; a re-send is refused, not duplicated`,
        );
      }
      const pending = this.db.prepare(COUNT_UNDELIVERED).get(to) as
        | { total: number }
        | undefined;
      if (Number(pending?.total ?? 0) >= this.maxBacklog) {
        throw new MailboxError(
          MAILBOX_FULL_CODE,
          `${to} has ${Number(pending?.total ?? 0)} undelivered messages (cap ${this.maxBacklog}); refusing rather than evicting queued mail`,
        );
      }
      this.db
        .prepare(INSERT)
        .run(id, from, to, body, createdAt);
      return toMessage(this.db.prepare(SELECT_BY_ID).get(id) as Row);
    });

    let message: MailboxMessage;
    try {
      message = write.immediate();
    } catch (error) {
      if (error instanceof MailboxError) {
        this.log({
          kind: "agent-mail.refused",
          at: new Date(this.now()).toISOString(),
          id,
          from,
          to,
          bytes,
          code: error.code,
        });
        throw error;
      }
      if (isConstraintViolation(error)) {
        this.log({
          kind: "agent-mail.refused",
          at: new Date(this.now()).toISOString(),
          id,
          from,
          to,
          bytes,
          code: MAILBOX_DUPLICATE_CODE,
        });
        throw new MailboxError(
          MAILBOX_DUPLICATE_CODE,
          `message ${id} already exists; a re-send is refused, not duplicated`,
        );
      }
      throw error;
    }

    this.log({
      kind: "agent-mail.sent",
      at: new Date(createdAt).toISOString(),
      id: message.id,
      from,
      to,
      bytes,
    });
    return message;
  }

  /**
   * Claim the oldest undelivered message for `to`, or null. The guarded UPDATE
   * is the whole at-most-once guarantee: exactly one caller can change the row.
   */
  claim(toSession: string): MailboxMessage | null {
    const to = assertSession("to", toSession);
    const claimed = this.db.transaction((): MailboxMessage | null => {
      const row = this.db.prepare(SELECT_NEXT_UNDELIVERED).get(to) as
        | Row
        | undefined;
      if (!row) return null;
      const update = this.db
        .prepare(CLAIM)
        .run(this.now(), String(row.id));
      if (Number(update.changes) !== 1) return null;
      return toMessage(this.db.prepare(SELECT_BY_ID).get(String(row.id)) as Row);
    });
    const message = claimed.immediate();
    if (message) {
      this.log({
        kind: "agent-mail.claimed",
        at: new Date(message.deliveredAt ?? this.now()).toISOString(),
        id: message.id,
        from: message.fromSession,
        to: message.toSession,
        attempt: message.attempt,
      });
    }
    return message;
  }

  /**
   * Poll for one message until the deadline. Null means the bounded wait
   * expired; the caller turns that into a named failure rather than an empty
   * answer.
   */
  async wait(
    toSession: string,
    options: MailboxWaitOptions,
  ): Promise<MailboxMessage | null> {
    const to = assertSession("to", toSession);
    const timeoutMs = Math.max(0, options.timeoutMs);
    const pollMs = Math.max(1, options.pollMs ?? MAILBOX_POLL_MS);
    const deadline = this.now() + timeoutMs;
    for (;;) {
      const message = this.claim(to);
      if (message) return message;
      const remaining = deadline - this.now();
      if (remaining <= 0) return null;
      await this.sleep(Math.max(1, Math.min(pollMs, remaining)));
    }
  }

  /** Return the body to its recipient and mark it read. Only the recipient may. */
  read(id: string, readerSession: string): MailboxMessage {
    const reader = assertSession("reader", readerSession);
    const row = this.db.prepare(SELECT_BY_ID).get(String(id ?? "").trim()) as
      | Row
      | undefined;
    if (!row) {
      throw new MailboxError(
        MAILBOX_NOT_FOUND_CODE,
        `no message ${JSON.stringify(id)}; it was never sent or the id is wrong`,
      );
    }
    const message = toMessage(row);
    if (message.toSession !== reader) {
      throw new MailboxError(
        MAILBOX_NOT_YOURS_CODE,
        `message ${message.id} is addressed to another session; its body is not returned`,
      );
    }
    if (message.readAt === null) {
      const mark = this.db.transaction((): void => {
        this.db.prepare(MARK_READ).run(this.now(), this.now(), message.id);
      });
      mark.immediate();
    }
    const after = toMessage(
      this.db.prepare(SELECT_BY_ID).get(message.id) as Row,
    );
    this.log({
      kind: "agent-mail.read",
      at: new Date(after.readAt ?? this.now()).toISOString(),
      id: after.id,
      from: after.fromSession,
      to: after.toSession,
      attempt: after.attempt,
    });
    return after;
  }

  /** List a session's mail. Undelivered only unless `includeDelivered`. */
  inbox(
    toSession: string,
    options: { includeDelivered?: boolean; limit?: number } = {},
  ): MailboxMessage[] {
    const to = assertSession("to", toSession);
    const limit = Math.min(Math.max(options.limit ?? 50, 1), 200);
    const sql = options.includeDelivered ? SELECT_INBOX_ALL : SELECT_INBOX;
    const rows = this.db.prepare(sql).all(to, limit) as Row[];
    return rows.map(toMessage);
  }

  /** List what a session sent (oldest first). Useful for auditing a reply. */
  sent(fromSession: string, limit = 50): MailboxMessage[] {
    const from = assertSession("from", fromSession);
    const rows = this.db
      .prepare(
        `SELECT * FROM agent_mail WHERE from_session = ?
          ORDER BY created_at ASC, rowid ASC LIMIT ?`,
      )
      .all(from, Math.min(Math.max(limit, 1), 200)) as Row[];
    return rows.map(toMessage);
  }

  /** Undelivered count for a recipient, used by `send` and by tests. */
  pending(toSession: string): number {
    const to = assertSession("to", toSession);
    const row = this.db.prepare(COUNT_UNDELIVERED).get(to) as
      | { total: number }
      | undefined;
    return Number(row?.total ?? 0);
  }
}

/**
 * Open the mailbox on the existing local session store. No second database,
 * no daemon, no port.
 */
export function openMailbox(
  options: Partial<Omit<MailboxOptions, "db">> = {},
): Mailbox {
  let db: Database;
  try {
    db = openDb();
  } catch (error) {
    throw new MailboxError(
      MAILBOX_UNAVAILABLE_CODE,
      error instanceof Error ? error.message : String(error),
    );
  }
  ensureMailboxSchema(db);
  return new Mailbox({ db, ...options });
}
