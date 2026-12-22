/**
 * Persisted step-up re-authentication for the local approval store (UN4).
 *
 * The local CLI has no password or keychain, so this module does not pretend to
 * be password authentication. A step-up grant records that the local operator
 * explicitly confirmed the action (a `--confirm` flag or an interactive "yes")
 * and binds that confirmation to:
 *
 *  - the local operator id (`--operator`, defaulting to the OS user),
 *  - an action scope: either one approval id + its action digest (strongest),
 *    or a short session window,
 *  - a method (`local-confirm` by default),
 *  - a TTL (300s by default, never longer than 3600s).
 *
 * Grants are appended to `step-up.jsonl` next to the approval queue and signed
 * with a per-store HMAC key (`step-up.key`, mode 0600, generated on first use).
 * The signature makes an edited grant unusable; a missing key makes any grant
 * unusable (fail closed). This is integrity binding to the local store and OS
 * operator, not proof that a different person approved: anyone who can read the
 * key file already has the same local account that can run `dirgha approvals`.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { readFile, writeFile, mkdir, appendFile } from "node:fs/promises";
import { hostname } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_STEP_UP_HIGH_RISK_KINDS,
  DEFAULT_STEP_UP_METHODS,
  canonicalJson,
  sha256Hex,
  type ApprovalKind,
  type ApprovalRecord,
  type ApprovalStepUpPolicy,
} from "./model.js";

export const STEP_UP_SCHEMA = "dirgha.approval-stepup/v1" as const;

/** Conservative default: a fresh step-up is good for five minutes. */
export const DEFAULT_STEP_UP_TTL_SECONDS = 300;
export const MAX_STEP_UP_TTL_SECONDS = 3600;

export type StepUpScope = "action" | "session";
export type StepUpConfirmationSource = "flag" | "tty";

export interface StepUpConfirmation {
  /** Always true: a grant cannot be recorded without explicit confirmation. */
  explicit: true;
  source: StepUpConfirmationSource;
  hostname: string;
}

export interface StepUpGrant {
  schema: typeof STEP_UP_SCHEMA;
  grantId: string;
  operatorId: string;
  method: string;
  scope: StepUpScope;
  /** Approval this grant is bound to; null for a session grant. */
  approvalId: string | null;
  /** Exact action digest when `scope` is `action`; null for a session grant. */
  actionDigest: string | null;
  workspaceId: string | null;
  obtainedAt: string;
  expiresAt: string;
  confirmation: StepUpConfirmation;
}

interface StepUpGrantLine {
  grant: StepUpGrant;
  /** `hmac-sha256:<hex>` over canonicalJson(grant). */
  signature: string;
}

export interface StepUpGrantStoreOptions {
  /** Directory holding `step-up.jsonl` and `step-up.key`. */
  dir: string;
  now?: () => Date;
}

export interface RecordStepUpInput {
  operatorId: string;
  method?: string;
  scope?: StepUpScope;
  /** Required when `scope` is `action`; ignored for a session grant. */
  approvalId?: string | null;
  /** Approval record when the caller already loaded it (avoids a second read). */
  approval?: ApprovalRecord | null;
  workspaceId?: string | null;
  ttlSeconds?: number;
  confirmation: { source: StepUpConfirmationSource };
  now?: Date;
}

export interface StepUpVerifyResult {
  valid: boolean;
  entries: number;
  reason?: string;
  brokenAt?: string;
}

/**
 * Canonical digest that binds a grant to one exact approval action. Includes the
 * approval id so a grant cannot be moved between records even when two actions
 * happen to carry the same tool/input digest.
 */
export function stepUpActionDigest(record: ApprovalRecord): string {
  return sha256Hex(
    canonicalJson({
      approvalId: record.id,
      workspaceId: record.workspaceId,
      tool: record.action.tool,
      action: record.action.action,
      target: record.action.target,
      s2ActionHash: record.action.s2ActionHash ?? null,
      inputDigest: record.action.inputDigest,
    }),
  );
}

function parseKindList(raw: string | undefined): ApprovalKind[] {
  const defaults = [...DEFAULT_STEP_UP_HIGH_RISK_KINDS];
  const text = raw?.trim();
  if (!text) return defaults;
  if (text.toLowerCase() === "none") return [];
  const known = new Set<string>([...DEFAULT_STEP_UP_HIGH_RISK_KINDS]);
  const extra: ApprovalKind[] = [];
  for (const token of text.split(",")) {
    const kind = token.trim().toLowerCase();
    if (!kind) continue;
    if (kind === "none") continue; // explicit "none" only works on its own
    // Unknown tokens neither disable nor silently widen the policy: the
    // conservative default set is always retained.
    if (known.has(kind)) extra.push(kind as ApprovalKind);
  }
  return [...new Set([...defaults, ...extra])];
}

function parseTtl(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === "") return DEFAULT_STEP_UP_TTL_SECONDS;
  const value = Number.parseInt(raw, 10);
  if (!Number.isInteger(value) || value < 1 || value > MAX_STEP_UP_TTL_SECONDS) {
    // Invalid configuration falls back to the conservative default rather than
    // inventing a longer window.
    return DEFAULT_STEP_UP_TTL_SECONDS;
  }
  return value;
}

/**
 * Runtime policy from the environment. `DIRGHA_APPROVAL_STEP_UP_KINDS` extends
 * the conservative default set; the literal value `none` is the only way to
 * disable kind-based enforcement, and must be the whole value.
 * `DIRGHA_APPROVAL_STEP_UP_TTL` sets the grant TTL (default 300, max 3600).
 * `DIRGHA_APPROVAL_STEP_UP_METHODS` adds methods, never removes `local-confirm`.
 */
export function stepUpPolicyFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): ApprovalStepUpPolicy & { ttlSeconds: number } {
  const methodsRaw = env.DIRGHA_APPROVAL_STEP_UP_METHODS?.trim();
  const methods = methodsRaw
    ? [
        ...new Set([
          ...DEFAULT_STEP_UP_METHODS,
          ...methodsRaw.split(",").map((m) => m.trim()).filter(Boolean),
        ]),
      ]
    : [...DEFAULT_STEP_UP_METHODS];
  return {
    highRiskKinds: parseKindList(env.DIRGHA_APPROVAL_STEP_UP_KINDS),
    methods,
    ttlSeconds: parseTtl(env.DIRGHA_APPROVAL_STEP_UP_TTL),
  };
}

export function defaultStepUpTtlSeconds(): number {
  return parseTtl(process.env.DIRGHA_APPROVAL_STEP_UP_TTL);
}

export function assertStepUpTtl(ttlSeconds: number): void {
  if (!Number.isInteger(ttlSeconds) || ttlSeconds < 1 || ttlSeconds > MAX_STEP_UP_TTL_SECONDS) {
    throw new Error(`step-up ttl must be an integer between 1 and ${MAX_STEP_UP_TTL_SECONDS} seconds`);
  }
}

function hmacKeyPath(dir: string): string {
  return join(dir, "step-up.key");
}

async function readOrCreateKey(dir: string): Promise<Buffer> {
  const path = hmacKeyPath(dir);
  try {
    const key = await readFile(path);
    if (key.length < 32) throw new Error(`step-up key at ${path} is too short`);
    return key;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const key = randomBytes(32);
    try {
      // `wx` so two concurrent first-time writers cannot silently fork the key.
      await writeFile(path, key, { mode: 0o600, flag: "wx" });
      return key;
    } catch (writeError) {
      if ((writeError as NodeJS.ErrnoException).code === "EEXIST") {
        return readOrCreateKey(dir);
      }
      throw writeError;
    }
  }
}

function signGrant(key: Buffer, grant: StepUpGrant): string {
  return `hmac-sha256:${createHmac("sha256", key).update(canonicalJson(grant)).digest("hex")}`;
}

function verifyGrantSignature(key: Buffer, grant: StepUpGrant, signature: string): boolean {
  if (typeof signature !== "string" || !signature.startsWith("hmac-sha256:")) return false;
  const expected = signGrant(key, grant);
  // Constant-time compare without pulling in another dependency.
  const a = Buffer.from(expected);
  const b = Buffer.from(signature);
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a[i]! ^ b[i]!;
  return diff === 0;
}

function isGrantShape(value: unknown): value is StepUpGrant {
  if (!value || typeof value !== "object") return false;
  const grant = value as Record<string, unknown>;
  return (
    grant.schema === STEP_UP_SCHEMA &&
    typeof grant.grantId === "string" &&
    typeof grant.operatorId === "string" &&
    typeof grant.method === "string" &&
    (grant.scope === "action" || grant.scope === "session") &&
    (grant.approvalId === null || typeof grant.approvalId === "string") &&
    (grant.actionDigest === null || typeof grant.actionDigest === "string") &&
    (grant.workspaceId === null || typeof grant.workspaceId === "string") &&
    typeof grant.obtainedAt === "string" &&
    typeof grant.expiresAt === "string" &&
    Boolean(grant.confirmation) &&
    typeof grant.confirmation === "object" &&
    (grant.confirmation as Record<string, unknown>).explicit === true
  );
}

export class StepUpGrantStore {
  readonly dir: string;
  readonly logPath: string;
  readonly keyPath: string;
  private readonly now: () => Date;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(opts: StepUpGrantStoreOptions) {
    this.dir = opts.dir;
    this.logPath = join(opts.dir, "step-up.jsonl");
    this.keyPath = hmacKeyPath(opts.dir);
    this.now = opts.now ?? (() => new Date());
  }

  private enqueue<T>(work: () => Promise<T>): Promise<T> {
    const run = this.queue.then(work, work);
    this.queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async readLines(): Promise<StepUpGrantLine[]> {
    const text = await readFile(this.logPath, "utf8").catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return "";
      throw error;
    });
    const lines: StepUpGrantLine[] = [];
    for (const raw of text.split("\n")) {
      if (!raw.trim()) continue;
      try {
        lines.push(JSON.parse(raw) as StepUpGrantLine);
      } catch {
        // A malformed line only invalidates itself; callers fail closed per grant.
        lines.push({ grant: null as unknown as StepUpGrant, signature: "" });
      }
    }
    return lines;
  }

  /**
   * Record an explicit local step-up. `scope: "action"` requires a pending
   * approval and binds to its exact action digest; `scope: "session"` (default
   * when no approval id is given) binds only to the operator for the TTL.
   */
  async record(input: RecordStepUpInput): Promise<StepUpGrant> {
    return this.enqueue(async () => {
      const now = input.now ?? this.now();
      const operatorId = input.operatorId?.trim();
      if (!operatorId) throw new Error("step-up requires an operator id");
      const scope: StepUpScope = input.scope ?? (input.approvalId ? "action" : "session");
      const method = (input.method ?? DEFAULT_STEP_UP_METHODS[0]!).trim();
      if (!method) throw new Error("step-up requires a method");
      if (!input.confirmation || input.confirmation.source === undefined) {
        throw new Error("step-up requires explicit confirmation");
      }
      const ttlSeconds = input.ttlSeconds ?? defaultStepUpTtlSeconds();
      assertStepUpTtl(ttlSeconds);

      let approval: ApprovalRecord | null = input.approval ?? null;
      if (scope === "action") {
        if (!input.approvalId) throw new Error("action-bound step-up requires an approval id");
        if (!approval) throw new Error("action-bound step-up requires the approval record");
        if (approval.status !== "pending") {
          throw new Error(`approval ${approval.id} is ${approval.status}; step-up is only useful for a pending approval`);
        }
        if (Date.parse(approval.expiresAt) <= now.getTime()) {
          throw new Error(`approval ${approval.id} has already expired`);
        }
      }

      const obtainedAt = now.toISOString();
      const grant: StepUpGrant = {
        schema: STEP_UP_SCHEMA,
        grantId: `sug_${randomUUID().replace(/-/g, "")}`,
        operatorId,
        method,
        scope,
        approvalId: scope === "action" ? (input.approvalId ?? null) : null,
        actionDigest: scope === "action" && approval ? stepUpActionDigest(approval) : null,
        workspaceId: input.workspaceId ?? approval?.workspaceId ?? null,
        obtainedAt,
        expiresAt: new Date(now.getTime() + ttlSeconds * 1000).toISOString(),
        confirmation: {
          explicit: true,
          source: input.confirmation.source,
          hostname: hostname(),
        },
      };
      const key = await readOrCreateKey(this.dir);
      const line: StepUpGrantLine = { grant, signature: signGrant(key, grant) };
      await mkdir(this.dir, { recursive: true, mode: 0o700 });
      await appendFile(this.logPath, `${JSON.stringify(line)}\n`, "utf8");
      return grant;
    });
  }

  /** Valid, unexpired grants, newest first. Invalid signatures are dropped. */
  async active(now: Date = this.now()): Promise<StepUpGrant[]> {
    const lines = await this.readLines();
    if (lines.length === 0) return [];
    let key: Buffer;
    try {
      key = await readOrCreateKey(this.dir);
    } catch {
      // Never mint a key to validate old grants: fail closed.
      return [];
    }
    const byId = new Map<string, StepUpGrant>();
    for (const line of lines) {
      if (!line || !isGrantShape(line.grant)) continue;
      if (!verifyGrantSignature(key, line.grant, line.signature)) continue;
      byId.set(line.grant.grantId, line.grant);
    }
    const nowMs = now.getTime();
    return [...byId.values()]
      .filter((grant) => {
        const expires = Date.parse(grant.expiresAt);
        const obtained = Date.parse(grant.obtainedAt);
        return Number.isFinite(expires) && Number.isFinite(obtained) && expires > nowMs && obtained <= nowMs;
      })
      .sort((a, b) => (a.obtainedAt < b.obtainedAt ? 1 : a.obtainedAt > b.obtainedAt ? -1 : 0));
  }

  /**
   * Resolve the grant authorising this approver for this approval. Action-bound
   * grants win over session grants. A grant never authorises a different
   * operator, a different approval, or a different action digest.
   */
  async findForApproval(
    record: ApprovalRecord,
    opts: { deciderId: string; now?: Date },
  ): Promise<StepUpGrant | null> {
    const grants = await this.active(opts.now ?? this.now());
    const digest = stepUpActionDigest(record);
    const workspaceOk = (grant: StepUpGrant) =>
      grant.workspaceId === null || grant.workspaceId === record.workspaceId;
    const action = grants.find(
      (grant) =>
        grant.scope === "action" &&
        grant.operatorId === opts.deciderId &&
        grant.approvalId === record.id &&
        grant.actionDigest === digest &&
        workspaceOk(grant),
    );
    if (action) return action;
    return (
      grants.find(
        (grant) =>
          grant.scope === "session" && grant.operatorId === opts.deciderId && workspaceOk(grant),
      ) ?? null
    );
  }

  /** Offline check of the grant log: every line must be well-shaped and signed. */
  async verify(): Promise<StepUpVerifyResult> {
    const lines = await this.readLines();
    if (lines.length === 0) return { valid: true, entries: 0 };
    let key: Buffer;
    try {
      key = await readOrCreateKey(this.dir);
    } catch {
      return { valid: false, entries: lines.length, reason: "key_missing" };
    }
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index]!;
      if (!line || !isGrantShape(line.grant)) {
        return { valid: false, entries: lines.length, brokenAt: `line:${index + 1}`, reason: "malformed_grant" };
      }
      if (!verifyGrantSignature(key, line.grant, line.signature)) {
        return { valid: false, entries: lines.length, brokenAt: line.grant.grantId, reason: "bad_signature" };
      }
    }
    return { valid: true, entries: lines.length };
  }
}
