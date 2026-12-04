/**
 * fleet/host-session.ts — the orchestrator's half of an authenticated host session.
 *
 * The cryptographic half of the transport lives in Rust: `dirgha-channel` runs Noise `XX` and hands
 * back a duplex that is already encrypted and already authenticated, together with the static key
 * fingerprint it proved. This module is the policy that sits on that duplex, and it is deliberately
 * the same policy the Rust host applies, in the other direction:
 *
 *  1. **Host-key pinning.** A remote host is only reachable if its channel fingerprint is pinned.
 *     The handshake authenticating *some* key is not the question; the pin answers whether it is
 *     the key a human compared. A mismatch and a revoked pin are terminal — they are never retried.
 *  2. **Replay refusal.** A session id is single-use per peer, and an action id is single-use
 *     within a session. A retry loop that re-submits the same signed envelope is refused locally,
 *     before it reaches a host that would refuse it anyway.
 *  3. **Bounded reconnect with a queue.** A dropped channel is retried a fixed number of times with
 *     capped exponential backoff. Actions submitted while the channel is down wait in a bounded
 *     queue; the queue refuses rather than silently evicting.
 *  4. **Cancellation on disconnect.** The action in flight when a channel dies is rejected with
 *     `HOST-ACTION-CANCELLED` and is *never* re-sent into the next session: host execution is
 *     at-most-once, and a silent re-send is how a command runs twice.
 *  5. **Rotation and revocation hooks.** `rotate` moves a pin and withdraws the old fingerprint;
 *     `revoke` withdraws a pin outright. Both take effect on the next handshake, because the pin is
 *     re-checked on every connection and not cached with the socket.
 *
 * Loopback stays the default transport. `HostClient` only reaches a non-loopback host when remote is
 * enabled explicitly and the fingerprint is pinned; nothing here turns it on by itself.
 */

import { randomBytes } from "node:crypto";

/** Schema tag carried in a session frame. Must match `dirgha_channel::SESSION_SCHEMA`. */
export const SESSION_SCHEMA = "dirgha.channel.session/v1";
/** A session id is 16 bytes, hex-encoded. */
export const SESSION_ID_HEX = 32;
/** How many peer session ids one guard remembers. */
export const MAX_TRACKED_SESSIONS = 64;
/** How many action ids one session remembers. */
export const MAX_TRACKED_ACTIONS = 1024;

export const PIN_REQUIRED_CODE = "HOST-KEY-UNPINNED";
export const PIN_MISMATCH_CODE = "HOST-KEY-MISMATCH";
export const PIN_REVOKED_CODE = "HOST-KEY-REVOKED";
export const REMOTE_NOT_ENABLED_CODE = "HOST-REMOTE-NOT-ENABLED";
export const REPLAY_CODE = "SESSION-REPLAY";
export const QUEUE_FULL_CODE = "QUEUE-FULL";
export const CANCELLED_CODE = "HOST-ACTION-CANCELLED";
export const UNREACHABLE_CODE = "HOST-UNREACHABLE";
export const SESSION_INVALID_CODE = "SESSION-INVALID";

export type HostFrameKind = "session" | "hello" | "action" | "observation" | "error";

/** One frame as it crosses the authenticated duplex. The body is the JSON the Rust side sends. */
export interface HostFrame {
  kind: HostFrameKind;
  body: string;
}

/**
 * What the Rust channel hands back once `Noise XX` has completed: an encrypted, authenticated byte
 * pipe plus the fingerprint of the static key the peer proved it holds. The transport is not
 * re-implemented here — only trusted, after its fingerprint has been checked.
 */
export interface HostDuplex {
  readonly peerFingerprint: string;
  send(frame: HostFrame): Promise<void>;
  recv(): Promise<HostFrame>;
  close(): Promise<void>;
}

export interface HostPin {
  fingerprint: string;
  label: string;
  pinnedAtUnix: number;
  revokedAtUnix?: number;
  reason?: string;
}

export type PinCheck = "pinned" | "revoked" | "unknown";

export class HostPinError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "HostPinError";
  }
}

export class SessionProtocolError extends Error {
  readonly code = SESSION_INVALID_CODE;
  constructor(message: string) {
    super(`${SESSION_INVALID_CODE}: ${message}`);
    this.name = "SessionProtocolError";
  }
}

export class ReplayRefusedError extends Error {
  readonly code = REPLAY_CODE;
  constructor(message: string) {
    super(`${REPLAY_CODE}: ${message}`);
    this.name = "ReplayRefusedError";
  }
}

export class QueueFullError extends Error {
  readonly code = QUEUE_FULL_CODE;
  constructor(readonly capacity: number) {
    super(`${QUEUE_FULL_CODE}: the ${capacity}-entry action queue is full; refusing rather than evicting queued work`);
    this.name = "QueueFullError";
  }
}

export class CancelledError extends Error {
  readonly code = CANCELLED_CODE;
  constructor(
    readonly actionId: string,
    detail: string,
  ) {
    super(`${CANCELLED_CODE}: action '${actionId}' was cancelled because ${detail}; it is not re-sent`);
    this.name = "CancelledError";
  }
}

export class UnreachableError extends Error {
  readonly code = UNREACHABLE_CODE;
  constructor(readonly attempts: number, detail: string) {
    super(`${UNREACHABLE_CODE}: gave up after ${attempts} attempt(s): ${detail}`);
    this.name = "UnreachableError";
  }
}

/** Accept a fingerprint with or without the display dashes, lowercased. */
export function normalizeFingerprint(fingerprint: string): string {
  return fingerprint.replace(/-/g, "").toLowerCase();
}

/** Render a stored fingerprint the way a human reads it: four groups of eight. */
export function displayFingerprint(fingerprint: string): string {
  const normalized = normalizeFingerprint(fingerprint);
  if (normalized.length !== 32) return fingerprint;
  return `${normalized.slice(0, 8)}-${normalized.slice(8, 16)}-${normalized.slice(16, 24)}-${normalized.slice(24, 32)}`;
}

/**
 * The orchestrator's pin file. `HostPins` in `dirgha-channel` is the Rust twin of this type, so the
 * same JSON can be read by either side.
 */
export class HostPinStore {
  private readonly pins = new Map<string, HostPin>();

  constructor(records: HostPin[] = []) {
    for (const record of records) this.put({ ...record, fingerprint: normalizeFingerprint(record.fingerprint) });
  }

  private put(pin: HostPin): void {
    this.pins.set(pin.fingerprint, pin);
  }

  /** Pin a host. Pinning clears an earlier withdrawal: the operator compared the value again. */
  pin(fingerprint: string, label: string, nowUnix: number): HostPin {
    const key = normalizeFingerprint(fingerprint);
    const existing = this.pins.get(key);
    const pin: HostPin = {
      fingerprint: key,
      label,
      pinnedAtUnix: existing?.pinnedAtUnix ?? nowUnix,
    };
    this.put(pin);
    return pin;
  }

  /** Withdraw a pin. Returns false when nothing was pinned under that fingerprint. */
  revoke(fingerprint: string, reason: string, nowUnix: number): boolean {
    const key = normalizeFingerprint(fingerprint);
    const existing = this.pins.get(key);
    if (!existing) return false;
    this.put({ ...existing, revokedAtUnix: nowUnix, reason });
    return true;
  }

  /** Point a pin at a new fingerprint and withdraw the old one. A rotation leaves no second key. */
  rotate(from: string, to: string, label: string, nowUnix: number): boolean {
    if (!this.pins.has(normalizeFingerprint(from))) return false;
    this.revoke(from, "rotated", nowUnix);
    this.pin(to, label, nowUnix);
    return true;
  }

  check(fingerprint: string): PinCheck {
    const pin = this.pins.get(normalizeFingerprint(fingerprint));
    if (!pin) return "unknown";
    return pin.revokedAtUnix === undefined ? "pinned" : "revoked";
  }

  record(fingerprint: string): HostPin | undefined {
    return this.pins.get(normalizeFingerprint(fingerprint));
  }

  /**
   * Fail closed. A revoked pin is refused even when first contact would otherwise be allowed: a
   * withdrawal is the stronger statement and must not be re-established by connecting.
   */
  verify(fingerprint: string, allowFirstContact: boolean, nowUnix: number): HostPin {
    const key = normalizeFingerprint(fingerprint);
    const pin = this.pins.get(key);
    if (pin?.revokedAtUnix !== undefined) {
      throw new HostPinError(
        PIN_REVOKED_CODE,
        `${PIN_REVOKED_CODE}: host ${displayFingerprint(key)} was revoked at ${pin.revokedAtUnix}` +
          `${pin.reason ? ` (${pin.reason})` : ""}; the connection is refused, never re-pinned`,
      );
    }
    if (pin) return pin;
    if (!allowFirstContact) {
      throw new HostPinError(
        PIN_REQUIRED_CODE,
        `${PIN_REQUIRED_CODE}: no pin names host ${displayFingerprint(key)}; a remote host must be pinned before it is trusted`,
      );
    }
    return this.pin(key, "first contact", nowUnix);
  }

  toJSON(): HostPin[] {
    return [...this.pins.values()];
  }
}

/** The per-peer memory that makes a session id and an action id single-use. */
export class ReplayGuard {
  private readonly sessions: string[] = [];
  private readonly actions: string[] = [];
  private current: string | undefined;

  constructor(
    readonly peer: string,
    private readonly limits: { sessions?: number; actions?: number } = {},
  ) {}

  get sessionId(): string | undefined {
    return this.current;
  }

  admitSession(sessionId: string): void {
    const id = this.normalizeSession(sessionId);
    if (this.sessions.includes(id)) {
      throw new ReplayRefusedError(`host ${this.peer} replayed session id ${id}; a session id is single-use`);
    }
    this.sessions.push(id);
    while (this.sessions.length > (this.limits.sessions ?? MAX_TRACKED_SESSIONS)) this.sessions.shift();
    this.current = id;
  }

  admitAction(actionId: string): void {
    if (this.current === undefined) {
      throw new SessionProtocolError("an action was submitted before a session was established");
    }
    const id = actionId.trim();
    if (!id) throw new SessionProtocolError("an action id is required");
    if (this.actions.includes(id)) {
      throw new ReplayRefusedError(`action ${id} was already submitted in this session`);
    }
    this.actions.push(id);
    while (this.actions.length > (this.limits.actions ?? MAX_TRACKED_ACTIONS)) this.actions.shift();
  }

  endSession(): void {
    this.current = undefined;
    this.actions.length = 0;
  }

  private normalizeSession(sessionId: string): string {
    const id = sessionId.trim().toLowerCase();
    if (id.length !== SESSION_ID_HEX || !/^[0-9a-f]+$/.test(id)) {
      throw new SessionProtocolError(`a session id is ${SESSION_ID_HEX} hex characters, got ${id.length}`);
    }
    return id;
  }
}

/** A refusal-only FIFO: a full queue refuses the new item and counts it, and never drops queued work. */
export class BoundedQueue<T> {
  private readonly items: T[] = [];
  private refusals = 0;

  constructor(readonly capacity: number) {
    if (!Number.isInteger(capacity) || capacity < 1) {
      throw new Error("a queue capacity is a positive integer; a queue that holds nothing is a deadlock");
    }
  }

  get size(): number {
    return this.items.length;
  }

  get refused(): number {
    return this.refusals;
  }

  push(item: T): boolean {
    if (this.items.length >= this.capacity) {
      this.refusals += 1;
      return false;
    }
    this.items.push(item);
    return true;
  }

  shift(): T | undefined {
    return this.items.shift();
  }

  drain(): T[] {
    return this.items.splice(0, this.items.length);
  }
}

export interface ReconnectPolicy {
  /** Attempts after the first. Zero means one connection and then a named failure. */
  maxAttempts: number;
  initialBackoffMs: number;
  maxBackoffMs: number;
  queueCapacity: number;
}

export const DEFAULT_RECONNECT: ReconnectPolicy = {
  maxAttempts: 4,
  initialBackoffMs: 200,
  maxBackoffMs: 2_000,
  queueCapacity: 32,
};

/** Exponential backoff, capped. `attempt` is 1 for the first retry. */
export function backoffFor(policy: ReconnectPolicy, attempt: number): number {
  const shift = Math.max(0, Math.min(16, attempt - 1));
  return Math.min(policy.initialBackoffMs * 2 ** shift, policy.maxBackoffMs);
}

/** The action envelope this layer forwards unchanged; only `action_id` is read here. */
export interface HostActionEnvelope {
  action_id: string;
  [field: string]: unknown;
}

export interface HostSessionOptions {
  /** Establish a fresh authenticated duplex. The Rust channel does the handshake and the pin is checked here. */
  connect: () => Promise<HostDuplex>;
  /** The orchestrator's pin store. Shared across sessions so a rotation is visible to the next one. */
  pins: HostPinStore;
  /** The host this session is for, as a channel fingerprint. */
  hostFingerprint: string;
  /** Accept an unknown host and pin it on first contact. Off by default. */
  allowFirstContact?: boolean;
  reconnect?: Partial<ReconnectPolicy>;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** This side's channel fingerprint, carried in the session frame. */
  ownFingerprint?: string;
}

interface QueuedAction {
  envelope: HostActionEnvelope;
  resolve: (frame: HostFrame) => void;
  reject: (error: Error) => void;
}

/**
 * One host, one logical session at a time. The object survives a dropped connection so queued work
 * and the pin store outlive it; the duplex does not.
 */
export class HostSession {
  private readonly policy: ReconnectPolicy;
  private readonly queue: BoundedQueue<QueuedAction>;
  private readonly pins: HostPinStore;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly actionIds = new Set<string>();
  private guard: ReplayGuard | undefined;
  private duplex: HostDuplex | null = null;
  private pumping = false;
  private connections = 0;

  constructor(private readonly options: HostSessionOptions) {
    this.policy = { ...DEFAULT_RECONNECT, ...(options.reconnect ?? {}) };
    this.queue = new BoundedQueue<QueuedAction>(this.policy.queueCapacity);
    this.pins = options.pins;
    this.now = options.now ?? (() => Math.floor(Date.now() / 1000));
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  /** How many authenticated duplexes this session opened. A rotation test reads this. */
  get sessionCount(): number {
    return this.connections;
  }

  get queued(): number {
    return this.queue.size;
  }

  get refused(): number {
    return this.queue.refused;
  }

  get pin(): HostPin | undefined {
    return this.pins.record(this.options.hostFingerprint);
  }

  /** Connect and authenticate one session, retrying within the bound. */
  async open(): Promise<void> {
    if (this.duplex) return;
    let lastError = "no attempt was made";
    for (let attempt = 0; attempt <= this.policy.maxAttempts; attempt += 1) {
      if (attempt > 0) await this.sleep(backoffFor(this.policy, attempt));
      try {
        await this.handshake();
        return;
      } catch (error) {
        // A pin refusal is an answer, not a fault: retrying cannot change a fingerprint or undo a
        // revocation, and retrying a revoked host is exactly what revocation exists to stop. A
        // replayed session id and a malformed session frame are terminal for the same reason.
        if (
          error instanceof HostPinError ||
          error instanceof ReplayRefusedError ||
          error instanceof SessionProtocolError
        ) {
          throw error;
        }
        lastError = (error as Error).message;
        await this.abandon();
      }
    }
    throw new UnreachableError(this.policy.maxAttempts + 1, lastError);
  }

  /** Submit one signed envelope. Queues while the channel is down; refuses on replay or overflow. */
  async dispatch(envelope: HostActionEnvelope): Promise<HostFrame> {
    this.assertSingleUse(envelope.action_id);
    return new Promise<HostFrame>((resolve, reject) => {
      if (!this.queue.push({ envelope, resolve, reject })) {
        reject(new QueueFullError(this.queue.capacity));
        return;
      }
      void this.pump();
    });
  }

  /** Drop the connection and reject whatever is in flight. Called on shutdown, and on a dead socket. */
  async close(): Promise<void> {
    await this.abandon();
    for (const job of this.queue.drain()) job.reject(new CancelledError(job.envelope.action_id, "the session closed"));
  }

  private assertSingleUse(actionId: string): void {
    if (!actionId || !actionId.trim()) throw new SessionProtocolError("an action id is required");
    if (this.actionIds.has(actionId)) {
      throw new ReplayRefusedError(`action ${actionId} was already submitted through this session object`);
    }
    this.actionIds.add(actionId);
  }

  /**
   * One action at a time, in submission order — the host executes one at a time too, so pipelining
   * would only move the queue from here to there without adding throughput.
   */
  private async pump(): Promise<void> {
    if (this.pumping) return;
    this.pumping = true;
    try {
      while (this.queue.size > 0) {
        const job = this.queue.shift();
        if (!job) return;
        try {
          await this.open();
        } catch (error) {
          const failure = error instanceof Error ? error : new Error(String(error));
          job.reject(failure);
          for (const pending of this.queue.drain()) pending.reject(failure);
          return;
        }
        try {
          job.resolve(await this.exchange(job.envelope));
        } catch (error) {
          if (error instanceof HostPinError || error instanceof SessionProtocolError || error instanceof ReplayRefusedError) {
            job.reject(error);
            continue;
          }
          // The channel died (or the peer closed it) while this action was in flight. The action is
          // cancelled, not retried: a re-send is how a command runs twice. Whatever is still queued
          // was never sent, so the loop reconnects for it.
          await this.abandon();
          job.reject(new CancelledError(job.envelope.action_id, "the channel closed while it was executing"));
          continue;
        }
      }
    } finally {
      this.pumping = false;
    }
  }

  private async exchange(envelope: HostActionEnvelope): Promise<HostFrame> {
    const duplex = this.duplex;
    if (!duplex) throw new SessionProtocolError("there is no live session to send on");
    await duplex.send({ kind: "action", body: JSON.stringify(envelope) });
    for (;;) {
      const frame = await duplex.recv();
      if (frame.kind === "observation" || frame.kind === "error") return frame;
      // A hello or a stray session frame is not an answer to this action.
      if (frame.kind === "session") throw new SessionProtocolError("the host opened a second session inside one connection");
    }
  }

  /**
   * One authenticated connection: check the pin, then exchange session frames in both directions.
   * The pin is checked on every connection on purpose, so a rotation or a revocation takes effect
   * at the next handshake instead of surviving in a cached socket.
   */
  private async handshake(): Promise<void> {
    const duplex = await this.options.connect();
    try {
      this.pins.verify(duplex.peerFingerprint, this.options.allowFirstContact === true, this.now());

      const opening = await duplex.recv();
      if (opening.kind !== "session") {
        throw new SessionProtocolError(`the host must open with a session frame, not '${opening.kind}'`);
      }
      const hostSession = parseSessionFrame(opening);
      if (hostSession.role !== "host") {
        throw new SessionProtocolError(`the opening session names role '${hostSession.role}', not 'host'`);
      }
      if (normalizeFingerprint(hostSession.channelFingerprint) !== normalizeFingerprint(duplex.peerFingerprint)) {
        throw new SessionProtocolError("the session frame names a different key from the one the handshake proved");
      }

      // The guard belongs to the peer, not to the socket: it must outlive a reconnect or a replayed
      // session id would look brand new every time the channel comes back.
      const peer = normalizeFingerprint(duplex.peerFingerprint);
      if (!this.guard || this.guard.peer !== peer) this.guard = new ReplayGuard(peer);
      this.guard.admitSession(hostSession.sessionId);

      const ours = randomBytes(16).toString("hex");
      await duplex.send({
        kind: "session",
        body: JSON.stringify({
          schema: SESSION_SCHEMA,
          session_id: ours,
          role: "orchestrator",
          channel_fingerprint: normalizeFingerprint(this.options.ownFingerprint ?? ""),
        }),
      });

      this.duplex = duplex;
      this.connections += 1;
    } catch (error) {
      await duplex.close().catch(() => undefined);
      throw error;
    }
  }

  private async abandon(): Promise<void> {
    const duplex = this.duplex;
    this.duplex = null;
    this.guard?.endSession();
    if (duplex) await duplex.close().catch(() => undefined);
  }
}

export interface ParsedSessionFrame {
  sessionId: string;
  role: string;
  channelFingerprint: string;
}

/** Read the JSON a `session` frame carries, refusing anything that is not the expected schema. */
export function parseSessionFrame(frame: HostFrame): ParsedSessionFrame {
  if (frame.kind !== "session") throw new SessionProtocolError(`expected a session frame, got '${frame.kind}'`);
  let value: Record<string, unknown>;
  try {
    value = JSON.parse(frame.body) as Record<string, unknown>;
  } catch (error) {
    throw new SessionProtocolError(`session frame is not json: ${(error as Error).message}`);
  }
  if (value.schema !== SESSION_SCHEMA) throw new SessionProtocolError("session frame carries an unknown schema");
  const sessionId = typeof value.session_id === "string" ? value.session_id : "";
  const role = typeof value.role === "string" ? value.role : "";
  const channelFingerprint = typeof value.channel_fingerprint === "string" ? value.channel_fingerprint : "";
  if (!isValidSessionId(sessionId)) {
    throw new SessionProtocolError(`a session id is ${SESSION_ID_HEX} hex characters, got ${sessionId.length}`);
  }
  if (!role) throw new SessionProtocolError("session frame carries no role");
  return { sessionId, role, channelFingerprint };
}

/** Validate a session id without opening a guard. */
export function isValidSessionId(sessionId: string): boolean {
  return sessionId.length === SESSION_ID_HEX && /^[0-9a-f]+$/.test(sessionId.toLowerCase());
}
