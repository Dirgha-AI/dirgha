/**
 * state/agent-tasks.ts — Agent Card + task lifecycle over the M14 mailbox.
 *
 * dirgha-M19: make the durable mailbox describable in A2A terms without
 * surrendering the differentiator (durable rows, hash-chained receipts, no
 * socket). File/localhost only: there is no HTTP A2A endpoint in this module,
 * and nothing here imports a network module.
 *
 * Integrate-first (POLICY.md):
 *  - The official A2A SDKs are server frameworks (HTTP/JSON-RPC transport).
 *    This milestone forbids a listener and any new dependency, so the SDK
 *    shape is rejected on those grounds; what is adopted is the A2A
 *    *vocabulary* (Agent Card fields, task states) as data over primitives
 *    already in the tree: SQLite + the M14 mailbox for durability,
 *    RFC-8785 canonical JSON + Ed25519 (`safety/lokahi-crypto`) for digests
 *    and bundle signatures, and the built-in tool registry as the source of
 *    card skills. No commodity was rebuilt and no dependency was added, so
 *    there is no new licence obligation.
 *  - zod is not in this tree (verified against package.json/package-lock),
 *    hence the small hand validators below. Adding zod would break the
 *    brief's "no new dependencies" rule for ~80 lines of shape checks.
 *
 * Receipts are per-task hash chains over RFC-8785 canonical JSON
 * (`GENESIS` -> transition 1 -> ...), so an exported bundle verifies offline
 * on its own. Receipts carry ids, states, actor and timestamp only — never a
 * message body — and the log sink never sees a body or a free-text reason.
 */

import { createPrivateKey, createPublicKey, randomUUID } from "node:crypto";
import { appendFileSync } from "node:fs";
import { ensurePrivateDirSync, PRIVATE_FILE_MODE, restrictFilePermissionsSync } from "../utils/fs.js";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Database } from "better-sqlite3";
import {
  canonicalizeJcs,
  sha256Hex,
  signManifestEd25519,
  verifyManifestEd25519,
} from "../safety/lokahi-crypto.js";
import { MAILBOX_SCHEMA } from "./mailbox-schema.js";
import { Mailbox, type MailboxMessage } from "./mailbox.js";
import { openDb } from "./db.js";
import { AGENT_TASK_SCHEMA } from "./agent-task-schema.js";

/** Codes are part of the CLI contract; a caller greps the first token. */
export const AGENT_TASK_NOT_FOUND_CODE = "AGENT-TASK-NOT-FOUND";
export const AGENT_TASK_DUPLICATE_CODE = "AGENT-TASK-DUPLICATE";
export const AGENT_TASK_ILLEGAL_CODE = "AGENT-TASK-ILLEGAL-TRANSITION";
export const AGENT_TASK_BAD_REQUEST_CODE = "AGENT-TASK-BAD-REQUEST";
export const AGENT_TASK_UNAVAILABLE_CODE = "AGENT-TASK-UNAVAILABLE";
export const AGENT_CARD_INVALID_CODE = "AGENT-CARD-INVALID";
export const AGENT_BUNDLE_INVALID_CODE = "AGENT-BUNDLE-INVALID";
export const AGENT_BUNDLE_TAMPERED_CODE = "AGENT-BUNDLE-TAMPERED";

export type AgentTaskErrorCode =
  | typeof AGENT_TASK_NOT_FOUND_CODE
  | typeof AGENT_TASK_DUPLICATE_CODE
  | typeof AGENT_TASK_ILLEGAL_CODE
  | typeof AGENT_TASK_BAD_REQUEST_CODE
  | typeof AGENT_TASK_UNAVAILABLE_CODE
  | typeof AGENT_CARD_INVALID_CODE
  | typeof AGENT_BUNDLE_INVALID_CODE
  | typeof AGENT_BUNDLE_TAMPERED_CODE;

export class AgentTaskError extends Error {
  constructor(
    readonly code: AgentTaskErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "AgentTaskError";
  }
}

/* ------------------------------- lifecycle ------------------------------ */

export const TASK_STATES = [
  "submitted",
  "working",
  "input-required",
  "completed",
  "failed",
  "canceled",
] as const;

export type TaskState = (typeof TASK_STATES)[number];

const TERMINAL_STATES: ReadonlySet<TaskState> = new Set([
  "completed",
  "failed",
  "canceled",
]);

/**
 * The lifecycle. `cancel` is deliberately working-only (brief acceptance);
 * `complete` is working-or-input-required (the happy path ends there).
 */
export const LEGAL_TRANSITIONS: Record<TaskState, readonly TaskState[]> = {
  submitted: ["working", "failed"],
  working: ["input-required", "completed", "failed", "canceled"],
  "input-required": ["working", "completed", "failed"],
  completed: [],
  failed: [],
  canceled: [],
};

export function isTaskState(value: unknown): value is TaskState {
  return typeof value === "string" && (TASK_STATES as readonly string[]).includes(value);
}

export function isTerminalState(state: TaskState): boolean {
  return TERMINAL_STATES.has(state);
}

export function canTransition(from: TaskState, to: TaskState): boolean {
  return LEGAL_TRANSITIONS[from].includes(to);
}

/* -------------------------------- records ------------------------------- */

export interface TaskRecord {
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

export interface TaskHistoryEntry {
  taskId: string;
  seq: number;
  fromState: TaskState | null;
  toState: TaskState;
  actor: string;
  at: number;
  reason: string;
}

export interface TaskLink {
  taskId: string;
  messageId: string;
  kind: "request" | "input" | "reply";
  createdAt: number;
}

export interface TaskReceipt {
  taskId: string;
  /** 1-based position within this task's chain; mirrors the history seq. */
  index: number;
  fromState: TaskState | null;
  toState: TaskState;
  actor: string;
  at: number;
  reason: string;
  prevHash: string;
  hash: string;
}

/** Everything about one task: record + history + linked mail + receipts. */
export interface TaskView {
  task: TaskRecord;
  history: TaskHistoryEntry[];
  links: TaskLink[];
  messages: MailboxMessage[];
  receipts: TaskReceipt[];
}

interface TaskRow {
  id: string;
  from_session: string;
  to_session: string;
  skill_id: string | null;
  state: string;
  attempt: number;
  created_at: number;
  expires_at: number | null;
  updated_at: number;
}

interface HistoryRow {
  task_id: string;
  seq: number;
  from_state: string | null;
  to_state: string;
  actor: string;
  at: number;
  reason: string;
}

interface LinkRow {
  task_id: string;
  message_id: string;
  kind: string;
  created_at: number;
}

interface ReceiptRow {
  seq: number;
  task_id: string;
  from_state: string | null;
  to_state: string;
  actor: string;
  at: number;
  reason: string;
  prev_hash: string;
  hash: string;
}

interface MailRow {
  id: string;
  from_session: string;
  to_session: string;
  body: string;
  created_at: number;
  delivered_at: number | null;
  read_at: number | null;
  attempt: number;
}

/* --------------------------------- card --------------------------------- */

export interface AgentSkill {
  id: string;
  name: string;
  description: string;
  tags: string[];
}

export interface AgentCard {
  name: string;
  description: string;
  version: string;
  capabilities: { streaming: boolean; pushNotifications: boolean };
  supportedInterfaces: Array<{ transport: string; url: string }>;
  preferredTransport: string;
  defaultInputModes: string[];
  defaultOutputModes: string[];
  skills: AgentSkill[];
  coordinatorSessionId: string;
}

const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const SKILL_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const VERSION = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/;
export const LOCAL_MAILBOX_TRANSPORT = "dirgha-local-mailbox";
export const RECEIPT_GENESIS = "GENESIS";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function toTask(row: TaskRow): TaskRecord {
  return {
    id: String(row.id),
    fromSession: String(row.from_session),
    toSession: String(row.to_session),
    skillId: row.skill_id === null ? null : String(row.skill_id),
    state: row.state as TaskState,
    attempt: Number(row.attempt),
    createdAt: Number(row.created_at),
    expiresAt: row.expires_at === null ? null : Number(row.expires_at),
    updatedAt: Number(row.updated_at),
  };
}

function toHistory(row: HistoryRow): TaskHistoryEntry {
  return {
    taskId: String(row.task_id),
    seq: Number(row.seq),
    fromState: row.from_state === null ? null : (row.from_state as TaskState),
    toState: row.to_state as TaskState,
    actor: String(row.actor),
    at: Number(row.at),
    reason: String(row.reason),
  };
}

function toReceipt(row: ReceiptRow, index: number): TaskReceipt {
  return {
    taskId: String(row.task_id),
    index,
    fromState: row.from_state === null ? null : (row.from_state as TaskState),
    toState: row.to_state as TaskState,
    actor: String(row.actor),
    at: Number(row.at),
    reason: String(row.reason),
    prevHash: String(row.prev_hash),
    hash: String(row.hash),
  };
}

function toMail(row: MailRow): MailboxMessage {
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

/**
 * Map a tool-like registry onto card skills. The caller passes the real
 * registry (`builtInTools`); nothing here invents a capability. Skills are
 * sorted by id so the card digest is deterministic.
 */
export function agentSkillsFromRegistry(
  tools: ReadonlyArray<{ name: string; description: string }>,
): AgentSkill[] {
  return tools
    .map((tool) => {
      const firstLine =
        String(tool.description ?? "").split(/\r?\n/)[0]?.trim() ?? "";
      return {
        id: String(tool.name),
        name: String(tool.name),
        description: firstLine.length > 200 ? `${firstLine.slice(0, 197)}...` : firstLine,
        tags: ["built-in-tool"],
      };
    })
    .sort((a, b) => a.id.localeCompare(b.id));
}

/**
 * Validate an Agent Card. `knownSkillIds`, when given, is the registry the
 * card claims to speak for: a skill outside it fails validation. Capability
 * flags must be truthful for this build (no streaming/push endpoint exists),
 * and every interface must be the local mailbox — a card advertising an
 * HTTP transport it cannot serve is refused, not emitted.
 */
export function validateAgentCard(
  card: unknown,
  knownSkillIds?: ReadonlySet<string>,
): string[] {
  const reasons: string[] = [];
  if (!isRecord(card)) return ["card is not a JSON object"];

  if (typeof card.name !== "string" || card.name.trim() === "") {
    reasons.push("name must be a non-empty string");
  }
  if (typeof card.description !== "string" || card.description.trim() === "") {
    reasons.push("description must be a non-empty string");
  }
  if (typeof card.version !== "string" || !VERSION.test(card.version)) {
    reasons.push(`version must be a package version like 2.1.3; got ${JSON.stringify(card.version)}`);
  }

  const caps = card.capabilities;
  if (!isRecord(caps)) {
    reasons.push("capabilities must be an object");
  } else {
    if (caps.streaming !== false) {
      reasons.push("capabilities.streaming must be false: no streaming endpoint is implemented");
    }
    if (caps.pushNotifications !== false) {
      reasons.push("capabilities.pushNotifications must be false: no push endpoint is implemented");
    }
  }

  const ifaces = card.supportedInterfaces;
  if (!Array.isArray(ifaces) || ifaces.length === 0) {
    reasons.push("supportedInterfaces must be a non-empty array");
  } else {
    for (const iface of ifaces) {
      if (!isRecord(iface) || typeof iface.transport !== "string" || typeof iface.url !== "string") {
        reasons.push("each supported interface needs string transport and url");
        continue;
      }
      if (!iface.url.startsWith("local://")) {
        reasons.push(
          `interface url ${JSON.stringify(iface.url)} is not local: this build serves no network endpoint`,
        );
      }
      if (iface.transport !== LOCAL_MAILBOX_TRANSPORT) {
        reasons.push(
          `interface transport ${JSON.stringify(iface.transport)} is not ${JSON.stringify(LOCAL_MAILBOX_TRANSPORT)}: this build serves no ${String(iface.transport)} endpoint`,
        );
      }
    }
  }

  if (typeof card.coordinatorSessionId !== "string" || !SESSION_ID.test(card.coordinatorSessionId)) {
    reasons.push("coordinatorSessionId must be a session id (1-128 chars of A-Z a-z 0-9 . _ -)");
  }

  const skills = card.skills;
  if (!Array.isArray(skills) || skills.length === 0) {
    reasons.push("skills must be a non-empty array derived from a real registry");
  } else {
    const seen = new Set<string>();
    for (const skill of skills) {
      if (!isRecord(skill)) {
        reasons.push("each skill must be an object");
        continue;
      }
      const id = skill.id;
      if (typeof id !== "string" || !SKILL_ID.test(id)) {
        reasons.push(`skill id ${JSON.stringify(id)} is not a valid identifier`);
        continue;
      }
      if (seen.has(id)) reasons.push(`duplicate skill id ${JSON.stringify(id)}`);
      seen.add(id);
      if (typeof skill.name !== "string" || skill.name.trim() === "") {
        reasons.push(`skill ${id} needs a non-empty name`);
      }
      if (typeof skill.description !== "string" || skill.description.trim() === "") {
        reasons.push(`skill ${id} needs a non-empty description`);
      }
      if (knownSkillIds && !knownSkillIds.has(id)) {
        reasons.push(`skill ${JSON.stringify(id)} is not a registered capability`);
      }
    }
  }

  for (const field of ["defaultInputModes", "defaultOutputModes"] as const) {
    const modes = card[field];
    if (modes !== undefined) {
      if (!Array.isArray(modes) || modes.some((m) => typeof m !== "string" || m === "")) {
        reasons.push(`${field} must be an array of non-empty strings`);
      }
    }
  }
  return reasons;
}

/** SHA-256 over the card's RFC-8785 canonical JSON. Deterministic per card. */
export function agentCardDigest(card: AgentCard): string {
  return sha256Hex(canonicalizeJcs(card as unknown as Record<string, unknown>));
}

/**
 * Build (and validate) the card for one session. No timestamp, no hostname,
 * no randomness: the same session + version + registry always yields the
 * same digest. Throws `AGENT-CARD-INVALID`, naming every reason, rather
 * than emitting a card that lies about a capability.
 */
export function buildAgentCard(input: {
  sessionId: string;
  version: string;
  skills: AgentSkill[];
  name?: string;
  description?: string;
}): AgentCard {
  const sessionId = String(input.sessionId ?? "").trim();
  const card: AgentCard = {
    name: input.name?.trim() || `Dirgha Agent ${sessionId}`,
    description:
      input.description?.trim() ||
      "Durable local-mailbox Dirgha agent: Agent Card discovery and task lifecycle over files. No HTTP A2A endpoint is served by this build.",
    version: input.version,
    capabilities: { streaming: false, pushNotifications: false },
    supportedInterfaces: [
      { transport: LOCAL_MAILBOX_TRANSPORT, url: `local://mailbox/${sessionId}` },
    ],
    preferredTransport: LOCAL_MAILBOX_TRANSPORT,
    defaultInputModes: ["text/plain"],
    defaultOutputModes: ["text/plain"],
    skills: [...input.skills].sort((a, b) => a.id.localeCompare(b.id)),
    coordinatorSessionId: sessionId,
  };
  const reasons = validateAgentCard(card);
  if (reasons.length > 0) {
    throw new AgentTaskError(
      AGENT_CARD_INVALID_CODE,
      `agent card failed validation: ${reasons.join("; ")}`,
    );
  }
  return card;
}

/* -------------------------------- receipts ------------------------------ */

function receiptHash(input: {
  taskId: string;
  index: number;
  fromState: TaskState | null;
  toState: TaskState;
  actor: string;
  at: number;
  reason: string;
  prevHash: string;
}): string {
  return sha256Hex(
    canonicalizeJcs({
      taskId: input.taskId,
      index: input.index,
      fromState: input.fromState,
      toState: input.toState,
      actor: input.actor,
      at: input.at,
      reason: input.reason,
      prevHash: input.prevHash,
    }),
  );
}

export interface ReceiptVerification {
  valid: boolean;
  entries: number;
  head: string;
  brokenAtIndex?: number;
  reason?: string;
}

/** Pure per-task chain verification; also used on exported bundles. */
export function verifyReceiptChain(receipts: TaskReceipt[]): ReceiptVerification {
  let prev = RECEIPT_GENESIS;
  for (let i = 0; i < receipts.length; i++) {
    const receipt = receipts[i] as TaskReceipt;
    const expected = receiptHash({
      taskId: receipt.taskId,
      index: receipt.index,
      fromState: receipt.fromState,
      toState: receipt.toState,
      actor: receipt.actor,
      at: receipt.at,
      reason: receipt.reason,
      prevHash: receipt.prevHash,
    });
    if (receipt.index !== i + 1) {
      return { valid: false, entries: receipts.length, head: prev, brokenAtIndex: receipt.index, reason: `receipt index ${receipt.index} breaks the chain at position ${i + 1}` };
    }
    if (receipt.prevHash !== prev || receipt.hash !== expected) {
      return { valid: false, entries: receipts.length, head: prev, brokenAtIndex: receipt.index, reason: `receipt ${receipt.index} hash or link does not match` };
    }
    prev = receipt.hash;
  }
  return { valid: true, entries: receipts.length, head: receipts.length ? prev : RECEIPT_GENESIS };
}

/** Deterministic digest over task + history + receipts + links (no bodies). */
export function taskDigest(view: TaskView): string {
  return sha256Hex(
    canonicalizeJcs({
      task: view.task as unknown as Record<string, unknown>,
      history: view.history as unknown as Record<string, unknown>[],
      links: view.links as unknown as Record<string, unknown>[],
      receipts: view.receipts as unknown as Record<string, unknown>[],
    }),
  );
}

/* --------------------------------- store -------------------------------- */

export type AgentTaskLogEventKind =
  | "agent-task.created"
  | "agent-task.transition"
  | "agent-task.expired"
  | "agent-task.refused"
  | "agent-task.exported"
  | "agent-task.imported";

/** Metadata only: no body and no free-text reason field exists to leak. */
export interface AgentTaskLogEvent {
  kind: AgentTaskLogEventKind;
  at: string;
  id?: string;
  fromState?: TaskState | null;
  toState?: TaskState;
  actor?: string;
  attempt?: number;
  code?: string;
}

export type AgentTaskLogger = (event: AgentTaskLogEvent) => void;

export interface AgentTaskStoreOptions {
  db: Database;
  mailbox: Mailbox;
  now?: () => number;
  log?: AgentTaskLogger;
  signingPrivateKeyPem?: string;
}

export interface CreateTaskInput {
  from: string;
  to: string;
  body: string;
  id?: string;
  skillId?: string;
  /** Seconds until expiry, from `--wait` semantics. Absent = never expires. */
  waitSeconds?: number;
}

export interface TransitionOptions {
  actor: string;
  reason?: string;
}

function assertSession(label: string, value: string): string {
  const id = String(value ?? "").trim();
  if (!SESSION_ID.test(id)) {
    throw new AgentTaskError(
      AGENT_TASK_BAD_REQUEST_CODE,
      `a ${label} session id is 1-128 characters of A-Z a-z 0-9 . _ -; got ${JSON.stringify(value)}`,
    );
  }
  return id;
}

function assertActor(value: string): string {
  const actor = String(value ?? "").trim();
  if (!actor || actor.length > 128) {
    throw new AgentTaskError(AGENT_TASK_BAD_REQUEST_CODE, "an actor id is required (1-128 characters)");
  }
  return actor;
}

export function ensureAgentTaskSchema(db: Database): void {
  db.exec(MAILBOX_SCHEMA);
  db.exec(AGENT_TASK_SCHEMA);
}

export function defaultAgentTaskSink(event: AgentTaskLogEvent): void {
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
    /* best effort, as in the mailbox sink */
  }
}

const SELECT_TASK = "SELECT * FROM agent_tasks WHERE id = ?";
const SELECT_HISTORY =
  "SELECT * FROM agent_task_history WHERE task_id = ? ORDER BY seq ASC";
const SELECT_LINKS =
  "SELECT * FROM agent_task_links WHERE task_id = ? ORDER BY created_at ASC, message_id ASC";
const SELECT_RECEIPTS =
  "SELECT * FROM agent_task_receipts WHERE task_id = ? ORDER BY seq ASC";
const SELECT_MAIL = "SELECT * FROM agent_mail WHERE id = ?";
const LAST_RECEIPT_HASH =
  "SELECT hash FROM agent_task_receipts WHERE task_id = ? ORDER BY seq DESC LIMIT 1";
const COUNT_RECEIPTS =
  "SELECT COUNT(*) AS total FROM agent_task_receipts WHERE task_id = ?";

export class AgentTaskStore {
  private readonly db: Database;
  private readonly mailbox: Mailbox;
  private readonly now: () => number;
  private readonly log: AgentTaskLogger;
  private readonly signingPrivateKeyPem?: string;

  constructor(options: AgentTaskStoreOptions) {
    this.db = options.db;
    this.mailbox = options.mailbox;
    this.now = options.now ?? (() => Date.now());
    this.log = options.log ?? defaultAgentTaskSink;
    this.signingPrivateKeyPem = options.signingPrivateKeyPem;
  }

  private refuse(code: AgentTaskErrorCode, message: string, id?: string): AgentTaskError {
    this.log({
      kind: "agent-task.refused",
      at: new Date(this.now()).toISOString(),
      id,
      code,
    });
    return new AgentTaskError(code, message);
  }

  /** Append one chained receipt inside the caller's transaction. */
  private appendReceipt(input: {
    taskId: string;
    fromState: TaskState | null;
    toState: TaskState;
    actor: string;
    at: number;
    reason: string;
  }): TaskReceipt {
    const count = (
      this.db.prepare(COUNT_RECEIPTS).get(input.taskId) as { total: number } | undefined
    )?.total ?? 0;
    const prev = this.db.prepare(LAST_RECEIPT_HASH).get(input.taskId) as
      | { hash: string }
      | undefined;
    const prevHash = prev ? String(prev.hash) : RECEIPT_GENESIS;
    const receipt: TaskReceipt = {
      ...input,
      index: Number(count) + 1,
      prevHash,
      hash: "",
    };
    receipt.hash = receiptHash(receipt);
    this.db
      .prepare(
        `INSERT INTO agent_task_receipts
           (task_id, from_state, to_state, actor, at, reason, prev_hash, hash)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        receipt.taskId,
        receipt.fromState,
        receipt.toState,
        receipt.actor,
        receipt.at,
        receipt.reason,
        receipt.prevHash,
        receipt.hash,
      );
    return receipt;
  }

  private appendHistory(input: {
    taskId: string;
    fromState: TaskState | null;
    toState: TaskState;
    actor: string;
    at: number;
    reason: string;
  }): void {
    const row = this.db
      .prepare("SELECT COUNT(*) AS total FROM agent_task_history WHERE task_id = ?")
      .get(input.taskId) as { total: number } | undefined;
    this.db
      .prepare(
        `INSERT INTO agent_task_history
           (task_id, seq, from_state, to_state, actor, at, reason)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.taskId,
        Number(row?.total ?? 0) + 1,
        input.fromState,
        input.toState,
        input.actor,
        input.at,
        input.reason,
      );
  }

  private rawTask(id: string): TaskRecord | null {
    const row = this.db.prepare(SELECT_TASK).get(id) as TaskRow | undefined;
    return row ? toTask(row) : null;
  }

  /**
   * Move an overdue non-terminal task to failed/expired. Never deletes:
   * the task, its history, its receipts and its mailbox messages all remain.
   */
  private expireIfNeeded(task: TaskRecord): TaskRecord {
    if (task.expiresAt === null || isTerminalState(task.state)) return task;
    const at = this.now();
    if (at < task.expiresAt) return task;
    const write = this.db.transaction((): TaskRecord => {
      this.appendHistory({
        taskId: task.id,
        fromState: task.state,
        toState: "failed",
        actor: "system",
        at,
        reason: "expired",
      });
      this.appendReceipt({
        taskId: task.id,
        fromState: task.state,
        toState: "failed",
        actor: "system",
        at,
        reason: "expired",
      });
      this.db
        .prepare("UPDATE agent_tasks SET state = 'failed', updated_at = ? WHERE id = ?")
        .run(at, task.id);
      return this.rawTask(task.id) as TaskRecord;
    });
    const expired = write.immediate();
    this.log({
      kind: "agent-task.expired",
      at: new Date(at).toISOString(),
      id: task.id,
      fromState: task.state,
      toState: "failed",
      actor: "system",
      attempt: expired.attempt,
    });
    return expired;
  }

  /** Expire every overdue task; returns the ids that newly failed. */
  sweepExpired(): string[] {
    const rows = this.db
      .prepare(
        `SELECT id FROM agent_tasks
          WHERE expires_at IS NOT NULL AND state NOT IN ('completed', 'failed', 'canceled')
          ORDER BY created_at ASC`,
      )
      .all() as Array<{ id: string }>;
    const swept: string[] = [];
    for (const row of rows) {
      const task = this.rawTask(String(row.id));
      if (!task) continue;
      const after = this.expireIfNeeded(task);
      if (task.state !== after.state) swept.push(task.id);
    }
    return swept;
  }

  /**
   * Create a task in `submitted` and deliver its request body through the
   * mailbox to `to`, exactly as M14 delivers any message. A repeated id is
   * refused before any mail is sent.
   */
  create(input: CreateTaskInput): TaskView {
    const from = assertSession("from", input.from);
    const to = assertSession("to", input.to);
    const body = typeof input.body === "string" ? input.body : "";
    if (body.length === 0) {
      throw this.refuse(AGENT_TASK_BAD_REQUEST_CODE, "a task message body is required");
    }
    const skillId =
      input.skillId === undefined ? null : String(input.skillId).trim();
    if (skillId !== null && !SKILL_ID.test(skillId)) {
      throw this.refuse(
        AGENT_TASK_BAD_REQUEST_CODE,
        `skill id ${JSON.stringify(input.skillId)} is not a valid identifier`,
      );
    }
    if (
      input.waitSeconds !== undefined &&
      (!Number.isFinite(input.waitSeconds) || input.waitSeconds < 0)
    ) {
      throw this.refuse(
        AGENT_TASK_BAD_REQUEST_CODE,
        "--wait takes a non-negative number of seconds",
      );
    }
    const id = (input.id ?? randomUUID()).trim();
    if (!id || id.length > 128) {
      throw this.refuse(AGENT_TASK_BAD_REQUEST_CODE, "a task id is 1-128 characters");
    }
    if (this.rawTask(id)) {
      throw this.refuse(
        AGENT_TASK_DUPLICATE_CODE,
        `task ${id} already exists; a re-create is refused, not duplicated`,
        id,
      );
    }

    const createdAt = this.now();
    const expiresAt =
      input.waitSeconds === undefined ? null : createdAt + input.waitSeconds * 1000;
    const message = this.mailbox.send({
      from,
      to,
      body,
      id: `taskmsg-${id}`,
    });

    const write = this.db.transaction((): TaskView => {
      if (this.rawTask(id)) {
        throw new AgentTaskError(
          AGENT_TASK_DUPLICATE_CODE,
          `task ${id} already exists; a re-create is refused, not duplicated`,
        );
      }
      this.db
        .prepare(
          `INSERT INTO agent_tasks
             (id, from_session, to_session, skill_id, state, attempt, created_at, expires_at, updated_at)
           VALUES (?, ?, ?, ?, 'submitted', 1, ?, ?, ?)`,
        )
        .run(id, from, to, skillId, createdAt, expiresAt, createdAt);
      this.appendHistory({
        taskId: id,
        fromState: null,
        toState: "submitted",
        actor: from,
        at: createdAt,
        reason: "created",
      });
      this.appendReceipt({
        taskId: id,
        fromState: null,
        toState: "submitted",
        actor: from,
        at: createdAt,
        reason: "created",
      });
      this.db
        .prepare(
          `INSERT INTO agent_task_links (task_id, message_id, kind, created_at)
           VALUES (?, ?, 'request', ?)`,
        )
        .run(id, message.id, createdAt);
      return this.viewOf(this.rawTask(id) as TaskRecord);
    });
    let view: TaskView;
    try {
      view = write.immediate();
    } catch (error) {
      if (error instanceof AgentTaskError) {
        this.log({ kind: "agent-task.refused", at: new Date(this.now()).toISOString(), id, code: error.code });
      }
      throw error;
    }
    this.log({
      kind: "agent-task.created",
      at: new Date(createdAt).toISOString(),
      id,
      toState: "submitted",
      actor: from,
      attempt: view.task.attempt,
    });
    return view;
  }

  private viewOf(task: TaskRecord): TaskView {
    const historyRows = this.db.prepare(SELECT_HISTORY).all(task.id) as unknown as HistoryRow[];
    const linkRows = this.db.prepare(SELECT_LINKS).all(task.id) as unknown as LinkRow[];
    const receiptRows = this.db.prepare(SELECT_RECEIPTS).all(task.id) as unknown as ReceiptRow[];
    const links: TaskLink[] = linkRows.map((row) => ({
      taskId: String(row.task_id),
      messageId: String(row.message_id),
      kind: row.kind as TaskLink["kind"],
      createdAt: Number(row.created_at),
    }));
    const messages = links
      .map((link) => this.db.prepare(SELECT_MAIL).get(link.messageId) as MailRow | undefined)
      .filter((row): row is MailRow => row !== undefined)
      .map(toMail);
    return {
      task,
      history: historyRows.map(toHistory),
      links,
      messages,
      receipts: receiptRows.map((row, i) => toReceipt(row, i + 1)),
    };
  }

  /** Full view of one task; expiry is applied first, so a dead task shows failed/expired. */
  get(id: string): TaskView {
    const taskId = String(id ?? "").trim();
    const task = taskId ? this.rawTask(taskId) : null;
    if (!task) {
      throw this.refuse(
        AGENT_TASK_NOT_FOUND_CODE,
        `no task ${JSON.stringify(id)}; it was never created or the id is wrong`,
        taskId || undefined,
      );
    }
    return this.viewOf(this.expireIfNeeded(task));
  }

  /** Tasks addressed to (or sent by) a session, oldest first. */
  listForSession(session: string, limit = 50): TaskRecord[] {
    const who = assertSession("session", session);
    const rows = this.db
      .prepare(
        `SELECT * FROM agent_tasks WHERE to_session = ? OR from_session = ?
          ORDER BY created_at ASC, rowid ASC LIMIT ?`,
      )
      .all(who, who, Math.min(Math.max(limit, 1), 200)) as unknown as TaskRow[];
    return rows.map((row) => this.expireIfNeeded(toTask(row)));
  }

  /**
   * One lifecycle transition. Illegal moves are refused by name
   * (`submitted -> completed` is not invented into a success), and an
   * expired task fails /expired before the requested move is judged.
   */
  transition(id: string, to: TaskState, options: TransitionOptions): TaskView {
    if (!isTaskState(to)) {
      throw this.refuse(AGENT_TASK_BAD_REQUEST_CODE, `unknown task state ${JSON.stringify(to)}`, id);
    }
    const actor = assertActor(options.actor);
    const reason = String(options.reason ?? "").slice(0, 256);
    const current = this.get(id).task;
    if (!canTransition(current.state, to)) {
      throw this.refuse(
        AGENT_TASK_ILLEGAL_CODE,
        `illegal transition ${current.state} -> ${to} for task ${current.id}; refused by name`,
        current.id,
      );
    }
    const at = this.now();
    // Attempt 1 is the submission itself; resuming work after input-required
    // is a further attempt. Other transitions leave the count unchanged.
    const nextAttempt =
      to === "working" && current.state === "input-required"
        ? current.attempt + 1
        : current.attempt;
    const write = this.db.transaction((): TaskView => {
      this.appendHistory({
        taskId: current.id,
        fromState: current.state,
        toState: to,
        actor,
        at,
        reason,
      });
      this.appendReceipt({
        taskId: current.id,
        fromState: current.state,
        toState: to,
        actor,
        at,
        reason,
      });
      this.db
        .prepare("UPDATE agent_tasks SET state = ?, attempt = ?, updated_at = ? WHERE id = ?")
        .run(to, nextAttempt, at, current.id);
      return this.viewOf(this.rawTask(current.id) as TaskRecord);
    });
    const view = write.immediate();
    this.log({
      kind: "agent-task.transition",
      at: new Date(at).toISOString(),
      id: current.id,
      fromState: current.state,
      toState: to,
      actor,
      attempt: view.task.attempt,
    });
    return view;
  }

  start(id: string, actor: string): TaskView {
    return this.transition(id, "working", { actor, reason: "started" });
  }

  complete(id: string, actor: string, reason = "completed"): TaskView {
    return this.transition(id, "completed", { actor, reason });
  }

  fail(id: string, actor: string, reason = "failed"): TaskView {
    return this.transition(id, "failed", { actor, reason });
  }

  cancel(id: string, actor: string, reason = "canceled"): TaskView {
    return this.transition(id, "canceled", { actor, reason });
  }

  /**
   * Ask for input: working -> input-required, with the question delivered
   * through the mailbox to the other party. The question body goes to the
   * recipient's inbox only; history/receipts/log record the transition.
   */
  askInput(
    id: string,
    options: { actor: string; message?: string; reason?: string },
  ): TaskView {
    const actor = assertActor(options.actor);
    const view = this.transition(id, "input-required", {
      actor,
      reason: options.reason ?? "input-required",
    });
    const question = typeof options.message === "string" ? options.message.trim() : "";
    if (question.length > 0) {
      const peer =
        actor === view.task.toSession ? view.task.fromSession : view.task.toSession;
      const message = this.mailbox.send({
        from: actor,
        to: peer,
        body: question,
        id: `taskmsg-${view.task.id}-input-${view.history.length}`,
      });
      const at = this.now();
      this.db
        .prepare(
          `INSERT INTO agent_task_links (task_id, message_id, kind, created_at)
           VALUES (?, ?, 'input', ?)`,
        )
        .run(view.task.id, message.id, at);
      return this.get(view.task.id);
    }
    return this.get(view.task.id);
  }

  /** Record a reply message against a task (kind `reply`). */
  recordReply(id: string, input: { from: string; to: string; body: string }): TaskView {
    const view = this.get(id);
    const message = this.mailbox.send({
      ...input,
      id: `taskmsg-${id}-reply-${view.links.length + 1}`,
    });
    this.db
      .prepare(
        `INSERT INTO agent_task_links (task_id, message_id, kind, created_at)
           VALUES (?, ?, 'reply', ?)`,
        )
        .run(id, message.id, this.now());
    void view;
    return this.get(id);
  }

  verifyReceipts(id: string): ReceiptVerification {
    return verifyReceiptChain(this.get(id).receipts);
  }

  /* ------------------------------ bundles ------------------------------- */

  /**
   * Export one task as a signed JSON bundle (card + task + history + links +
   * messages + receipts). Signed with the store's Ed25519 key over RFC-8785
   * canonical JSON; the public key travels in the bundle so any Dirgha (or a
   * fake peer) can verify it offline.
   */
  exportBundle(id: string, card: AgentCard): TaskBundle {
    if (!this.signingPrivateKeyPem) {
      throw this.refuse(
        AGENT_TASK_UNAVAILABLE_CODE,
        "no bundle signing key is configured on this store",
        id,
      );
    }
    const cardReasons = validateAgentCard(card);
    if (cardReasons.length > 0) {
      throw new AgentTaskError(
        AGENT_CARD_INVALID_CODE,
        `agent card failed validation: ${cardReasons.join("; ")}`,
      );
    }
    const view = this.get(id);
    const publicKeyPem = createPublicKey(createPrivateKey(this.signingPrivateKeyPem))
      .export({ type: "spki", format: "pem" })
      .toString();
    const core = {
      schema: TASK_BUNDLE_SCHEMA,
      card,
      task: view.task,
      history: view.history,
      links: view.links,
      messages: view.messages,
      receipts: view.receipts,
      signer_public_key_pem: publicKeyPem,
    };
    const signed = signManifestEd25519(
      core as unknown as Record<string, unknown>,
      this.signingPrivateKeyPem,
    ).signedManifest;
    this.log({
      kind: "agent-task.exported",
      at: new Date(this.now()).toISOString(),
      id: view.task.id,
      toState: view.task.state,
      attempt: view.task.attempt,
    });
    return signed as unknown as TaskBundle;
  }

  /**
   * Import a bundle after full re-validation: schema, card, lifecycle
   * legality, receipt chain and signature. Every check runs before a single
   * row is written; a tampered bundle imports nothing.
   */
  importBundle(
    bundle: unknown,
    options: { knownSkillIds?: ReadonlySet<string> } = {},
  ): TaskView {
    const verdict = verifyTaskBundle(bundle, options.knownSkillIds);
    if (!verdict.valid) {
      throw this.refuse(
        verdict.code ?? AGENT_BUNDLE_INVALID_CODE,
        `bundle refused: ${verdict.reasons.join("; ")}`,
      );
    }
    const parsed = bundle as TaskBundle;
    const write = this.db.transaction((): TaskView => {
      if (this.rawTask(parsed.task.id)) {
        throw new AgentTaskError(
          AGENT_TASK_DUPLICATE_CODE,
          `task ${parsed.task.id} already exists; import is refused, not duplicated`,
        );
      }
      for (const message of parsed.messages) {
        const existing = this.db.prepare(SELECT_MAIL).get(message.id) as MailRow | undefined;
        if (existing) {
          throw new AgentTaskError(
            AGENT_TASK_DUPLICATE_CODE,
            `message ${message.id} already exists; import is refused, nothing written`,
          );
        }
      }
      const insertMail = this.db.prepare(
        `INSERT INTO agent_mail
           (id, from_session, to_session, body, created_at, delivered_at, read_at, attempt)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const message of parsed.messages) {
        insertMail.run(
          message.id,
          message.fromSession,
          message.toSession,
          message.body,
          message.createdAt,
          message.deliveredAt,
          message.readAt,
          message.attempt,
        );
      }
      this.db
        .prepare(
          `INSERT INTO agent_tasks
             (id, from_session, to_session, skill_id, state, attempt, created_at, expires_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          parsed.task.id,
          parsed.task.fromSession,
          parsed.task.toSession,
          parsed.task.skillId,
          parsed.task.state,
          parsed.task.attempt,
          parsed.task.createdAt,
          parsed.task.expiresAt,
          parsed.task.updatedAt,
        );
      const insertHistory = this.db.prepare(
        `INSERT INTO agent_task_history
           (task_id, seq, from_state, to_state, actor, at, reason)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const entry of parsed.history) {
        insertHistory.run(
          entry.taskId,
          entry.seq,
          entry.fromState,
          entry.toState,
          entry.actor,
          entry.at,
          entry.reason,
        );
      }
      const insertReceipt = this.db.prepare(
        `INSERT INTO agent_task_receipts
           (task_id, from_state, to_state, actor, at, reason, prev_hash, hash)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const receipt of parsed.receipts) {
        insertReceipt.run(
          receipt.taskId,
          receipt.fromState,
          receipt.toState,
          receipt.actor,
          receipt.at,
          receipt.reason,
          receipt.prevHash,
          receipt.hash,
        );
      }
      const insertLink = this.db.prepare(
        `INSERT INTO agent_task_links (task_id, message_id, kind, created_at)
           VALUES (?, ?, ?, ?)`,
      );
      for (const link of parsed.links) {
        insertLink.run(link.taskId, link.messageId, link.kind, link.createdAt);
      }
      return this.viewOf(this.rawTask(parsed.task.id) as TaskRecord);
    });
    let view: TaskView;
    try {
      view = write.immediate();
    } catch (error) {
      if (error instanceof AgentTaskError) {
        this.log({
          kind: "agent-task.refused",
          at: new Date(this.now()).toISOString(),
          id: parsed.task.id,
          code: error.code,
        });
      }
      throw error;
    }
    this.log({
      kind: "agent-task.imported",
      at: new Date(this.now()).toISOString(),
      id: view.task.id,
      toState: view.task.state,
      attempt: view.task.attempt,
    });
    return view;
  }
}

/* -------------------------------- bundles ------------------------------- */

export const TASK_BUNDLE_SCHEMA = "dirgha.agent-task-bundle.v1" as const;

export interface TaskBundle {
  schema: typeof TASK_BUNDLE_SCHEMA;
  card: AgentCard;
  task: TaskRecord;
  history: TaskHistoryEntry[];
  links: TaskLink[];
  messages: MailboxMessage[];
  receipts: TaskReceipt[];
  signer_public_key_pem: string;
  signature_algorithm: "RFC8785-Ed25519";
  /** Signature algorithm identifier, inside the signed bytes. Absent on legacy bundles. */
  alg?: "ed25519";
  signer_key_fingerprint: string;
  signature: string;
}

export interface BundleVerdict {
  valid: boolean;
  code: AgentTaskErrorCode | null;
  reasons: string[];
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

/**
 * Verify a bundle offline. Schema/lifecycle problems are
 * `AGENT-BUNDLE-INVALID`; signature or receipt-chain mismatches are
 * `AGENT-BUNDLE-TAMPERED`. Fails closed: any doubt is a refusal.
 */
export function verifyTaskBundle(
  bundle: unknown,
  knownSkillIds?: ReadonlySet<string>,
): BundleVerdict {
  const invalid = (reasons: string[]): BundleVerdict => ({
    valid: false,
    code: AGENT_BUNDLE_INVALID_CODE,
    reasons,
  });
  const tampered = (reasons: string[]): BundleVerdict => ({
    valid: false,
    code: AGENT_BUNDLE_TAMPERED_CODE,
    reasons,
  });

  if (!isRecord(bundle)) return invalid(["bundle is not a JSON object"]);
  if (bundle.schema !== TASK_BUNDLE_SCHEMA) {
    return invalid([`bundle schema must be ${JSON.stringify(TASK_BUNDLE_SCHEMA)}`]);
  }

  const cardReasons = validateAgentCard(bundle.card, knownSkillIds);
  if (cardReasons.length > 0) return invalid(cardReasons.map((r) => `card: ${r}`));

  const task = bundle.task;
  if (!isRecord(task)) return invalid(["bundle task is not an object"]);
  const taskReasons: string[] = [];
  if (typeof task.id !== "string" || !task.id || task.id.length > 128) {
    taskReasons.push("task.id must be 1-128 characters");
  }
  if (typeof task.fromSession !== "string" || !SESSION_ID.test(task.fromSession)) {
    taskReasons.push("task.fromSession is not a valid session id");
  }
  if (typeof task.toSession !== "string" || !SESSION_ID.test(task.toSession)) {
    taskReasons.push("task.toSession is not a valid session id");
  }
  if (task.skillId !== null && (typeof task.skillId !== "string" || !SKILL_ID.test(task.skillId))) {
    taskReasons.push("task.skillId must be null or a valid skill id");
  }
  if (!isTaskState(task.state)) taskReasons.push(`task.state ${JSON.stringify(task.state)} is not a lifecycle state`);
  if (!Number.isInteger(task.attempt) || (task.attempt as number) < 1) {
    taskReasons.push("task.attempt must be an integer >= 1");
  }
  if (!isFiniteNumber(task.createdAt)) taskReasons.push("task.createdAt must be a number");
  if (task.expiresAt !== null && !isFiniteNumber(task.expiresAt)) {
    taskReasons.push("task.expiresAt must be a number or null");
  }
  if (!isFiniteNumber(task.updatedAt)) taskReasons.push("task.updatedAt must be a number");
  if (taskReasons.length > 0) return invalid(taskReasons);

  const cardSkills = new Set(
    ((bundle.card as AgentCard).skills ?? []).map((s) => s.id),
  );
  if (task.skillId !== null && !cardSkills.has(task.skillId as string)) {
    return invalid([`task.skillId ${JSON.stringify(task.skillId)} is not among the card skills`]);
  }

  const history = bundle.history;
  if (!Array.isArray(history) || history.length === 0) {
    return invalid(["bundle history must be a non-empty array"]);
  }
  const historyReasons: string[] = [];
  let prevState: TaskState | null = null;
  for (let i = 0; i < history.length; i++) {
    const entry = history[i] as TaskHistoryEntry;
    if (!isRecord(entry)) {
      historyReasons.push(`history[${i}] is not an object`);
      continue;
    }
    if (entry.taskId !== task.id) historyReasons.push(`history[${i}].taskId does not match the task`);
    if (entry.seq !== i + 1) historyReasons.push(`history[${i}].seq must be ${i + 1}`);
    if (!isTaskState(entry.toState)) {
      historyReasons.push(`history[${i}].toState ${JSON.stringify(entry.toState)} is not a lifecycle state`);
      continue;
    }
    if (i === 0) {
      if (entry.fromState !== null || entry.toState !== "submitted") {
        historyReasons.push("history[0] must be the creation transition into submitted");
      }
    } else {
      if (entry.fromState !== prevState) {
        historyReasons.push(`history[${i}].fromState must continue from ${JSON.stringify(prevState)}`);
      }
      if (prevState !== null && !canTransition(prevState, entry.toState)) {
        historyReasons.push(`history[${i}] is an illegal transition ${prevState} -> ${entry.toState}`);
      }
    }
    if (typeof entry.actor !== "string" || entry.actor === "") historyReasons.push(`history[${i}].actor is required`);
    if (!isFiniteNumber(entry.at)) historyReasons.push(`history[${i}].at must be a number`);
    if (typeof entry.reason !== "string") historyReasons.push(`history[${i}].reason must be a string`);
    prevState = entry.toState;
  }
  if (prevState !== task.state) {
    historyReasons.push(`history ends at ${JSON.stringify(prevState)} but task.state is ${JSON.stringify(task.state)}`);
  }
  if (historyReasons.length > 0) return invalid(historyReasons);

  const messages = bundle.messages;
  if (!Array.isArray(messages)) return invalid(["bundle messages must be an array"]);
  const messageReasons: string[] = [];
  const messageIds = new Set<string>();
  for (let i = 0; i < messages.length; i++) {
    const message = messages[i] as MailboxMessage;
    if (!isRecord(message)) {
      messageReasons.push(`messages[${i}] is not an object`);
      continue;
    }
    if (typeof message.id !== "string" || !message.id || message.id.length > 128) {
      messageReasons.push(`messages[${i}].id must be 1-128 characters`);
    } else if (messageIds.has(message.id)) {
      messageReasons.push(`duplicate message id ${JSON.stringify(message.id)}`);
    } else {
      messageIds.add(message.id);
    }
    if (typeof message.body !== "string") messageReasons.push(`messages[${i}].body must be a string`);
    if (!isFiniteNumber(message.createdAt)) messageReasons.push(`messages[${i}].createdAt must be a number`);
    if (message.deliveredAt !== null && !isFiniteNumber(message.deliveredAt)) {
      messageReasons.push(`messages[${i}].deliveredAt must be a number or null`);
    }
    if (message.readAt !== null && !isFiniteNumber(message.readAt)) {
      messageReasons.push(`messages[${i}].readAt must be a number or null`);
    }
    if (!Number.isInteger(message.attempt) || (message.attempt as number) < 0) {
      messageReasons.push(`messages[${i}].attempt must be an integer >= 0`);
    }
    const parties = [message.fromSession, message.toSession].sort().join("\u0000");
    const taskParties = [task.fromSession, task.toSession].sort().join("\u0000");
    if (parties !== taskParties) {
      messageReasons.push(`messages[${i}] endpoints do not match the task parties`);
    }
  }
  if (messageReasons.length > 0) return invalid(messageReasons);

  const links = bundle.links;
  if (!Array.isArray(links)) return invalid(["bundle links must be an array"]);
  const linkReasons: string[] = [];
  for (let i = 0; i < links.length; i++) {
    const link = links[i] as TaskLink;
    if (!isRecord(link) || link.taskId !== task.id) {
      linkReasons.push(`links[${i}].taskId does not match the task`);
      continue;
    }
    if (!messageIds.has(link.messageId)) {
      linkReasons.push(`links[${i}] names message ${JSON.stringify(link.messageId)} which is not in the bundle`);
    }
    if (link.kind !== "request" && link.kind !== "input" && link.kind !== "reply") {
      linkReasons.push(`links[${i}].kind ${JSON.stringify(link.kind)} is not request/input/reply`);
    }
    if (!isFiniteNumber(link.createdAt)) linkReasons.push(`links[${i}].createdAt must be a number`);
  }
  if (linkReasons.length > 0) return invalid(linkReasons);

  const receipts = bundle.receipts;
  if (!Array.isArray(receipts) || receipts.length === 0) {
    return invalid(["bundle receipts must be a non-empty array"]);
  }
  if (receipts.length !== history.length) {
    return tampered([`receipt count ${receipts.length} does not match history count ${history.length}`]);
  }
  for (let i = 0; i < receipts.length; i++) {
    const receipt = receipts[i] as TaskReceipt;
    const entry = history[i] as TaskHistoryEntry;
    if (!isRecord(receipt)) return tampered([`receipts[${i}] is not an object`]);
    if (
      receipt.taskId !== entry.taskId ||
      receipt.fromState !== entry.fromState ||
      receipt.toState !== entry.toState ||
      receipt.actor !== entry.actor ||
      receipt.at !== entry.at ||
      receipt.reason !== entry.reason
    ) {
      return tampered([`receipt ${i + 1} does not match its history transition`]);
    }
  }
  const chain = verifyReceiptChain(receipts as TaskReceipt[]);
  if (!chain.valid) return tampered([chain.reason ?? "receipt chain is broken"]);

  if (typeof bundle.signer_public_key_pem !== "string" || bundle.signer_public_key_pem === "") {
    return invalid(["bundle signer_public_key_pem is required"]);
  }
  const signature = verifyManifestEd25519(
    bundle as Record<string, unknown>,
    bundle.signer_public_key_pem,
  );
  if (!signature.valid) {
    return tampered([`bundle signature invalid: ${signature.reason ?? "verification failed"}`]);
  }

  return { valid: true, code: null, reasons: [] };
}

/* ------------------------------ open helper ----------------------------- */

/**
 * Open the task store on the existing local session store. Same file, same
 * WAL database as the mailbox; no second database, no daemon, no port.
 */
export function openAgentTaskStore(
  options: Partial<Omit<AgentTaskStoreOptions, "db" | "mailbox">> & {
    mailbox?: Mailbox;
  } = {},
): AgentTaskStore {
  let db: Database;
  try {
    db = openDb();
  } catch (error) {
    throw new AgentTaskError(
      AGENT_TASK_UNAVAILABLE_CODE,
      error instanceof Error ? error.message : String(error),
    );
  }
  ensureAgentTaskSchema(db);
  const { mailbox: suppliedMailbox, ...storeOptions } = options;
  const mailbox = suppliedMailbox ?? new Mailbox({ db });
  return new AgentTaskStore({ db, mailbox, ...storeOptions });
}
