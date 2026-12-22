/**
 * Pilot OS HTTP surface.
 *
 * Two public endpoints and the operator ones. The public pair is unauthenticated
 * by design — the intake form has to work before an account exists, and the
 * status page is keyed by an opaque id the requester was handed — so both are
 * rate-limited per client address and the status response is shaped by
 * `publicPilotView`, which carries no operator data.
 *
 * Reads (queue, one record, audit export, retention preview) require a workspace
 * member with at least `viewer`, so a read-only seat can see the pipeline.
 * Every write — a gate decision, a stage move, a proposal, onboarding, a
 * retention purge — requires `admin` (or `owner`), except the gate decision,
 * which is the approver's single power. Nothing trusts a client-supplied role.
 *
 * Everything sits behind the existing identity guards and is bound to the one
 * workspace named by `DIRGHA_PILOT_WORKSPACE_ID`. With that unset the pilot
 * routes fail closed (503) rather than defaulting to "some workspace".
 *
 * Nothing in this file sends mail, charges a card, or calls an e-sign provider.
 * `status: "sent"` and `status: "signed"` record that a human said so.
 */

import type { AppContext, RequestContext } from "../http/context.ts";
import { isRecord, optionalString, requireString } from "../http/context.ts";
import type { Router } from "../http/router.ts";
import { ApiError, badRequest, notFound, tooManyRequests } from "../http/errors.ts";
import { limiterFor } from "../http/rate-limit.ts";
import { requireCsrf, requireIdentity, requireWorkspaceRole } from "../http/guards.ts";
import { newId, randomBase62, sha256Hex } from "../lib/crypto.ts";
import type { Identity, Role } from "../types.ts";
import {
  SIGNER_ROLES,
  gateForStage,
  isPilotGate,
  isPilotStage,
  onboardingComplete,
  stageIndex,
  type BudgetBand,
  type PilotRequestRow,
  type PilotStage,
  type Signer,
  type SignerRole,
} from "./contract.ts";
import {
  DELIVERY_EVIDENCE_KINDS,
  DELIVERY_OPEN_STAGES,
  DELIVERY_OUTCOMES,
  decideDeliveryTransition,
  isDeliveryEvidenceKind,
  isDeliveryOutcome,
  isDeliveryResumeState,
  isDeliveryState,
  type DeliveryOutcome,
  type DeliveryState,
} from "./delivery.ts";
import { parsePilotIntake } from "./intake.ts";
import { decideTransition } from "./lifecycle.ts";
import { qualify, readQualification } from "./qualify.ts";
import { createPilotEventWriter } from "./events.ts";
import { buildPilotMetrics, newPilotLiveCounters } from "./metrics.ts";
import { DAY_MS, parseIsoInstant, RETENTION_BATCH_LIMIT, retentionCutoff } from "./retention.ts";
import {
  appendEvent,
  approvalForGate,
  collectPilotMetricGroups,
  countRetentionCandidates,
  createProposal,
  currentProposal,
  deliveryRunById,
  insertApproval,
  insertDeliveryEvidence,
  insertDeliveryRun,
  latestDeliveryRun,
  listApprovals,
  listDeliveryEvidence,
  listDeliveryRuns,
  listEvents,
  listRequests,
  listStageAudit,
  moveDeliveryState,
  moveStage,
  onboardingFor,
  proposalById,
  proposalDocument,
  purgeRetention,
  recordDeliveryApproval,
  recordIntake,
  requestById,
  requestByIdempotencyKey,
  requestByPublicId,
  updateProposalStatus,
  upsertOnboarding,
  type RequestCursor,
} from "./store.ts";
import { renderSow, renderSowHtml } from "./sow.ts";
import {
  adminDeliveryView,
  adminPilotListItem,
  adminPilotView,
  onboardingView,
  publicPilotView,
  signatureHandoff,
} from "./views.ts";

/** base62(24) is ~142 bits: unguessable, URL-safe and still eye-checkable. */
const PUBLIC_ID_LENGTH = 24;
const PUBLIC_ID_PATTERN = /^[0-9A-Za-z]{24}$/;
const QUERY_BANDS = ["accept", "review", "decline"] as const;
const PROPOSAL_TARGET_STATUSES = ["sent", "signed", "declined"] as const;
const IDEMPOTENCY_MIN_LENGTH = 8;
const IDEMPOTENCY_MAX_LENGTH = 200;
/** Visible ASCII without spaces: a key must not be a header-injection vehicle. */
const IDEMPOTENCY_PATTERN = /^[\x21-\x7e]+$/;
const CURSOR_PATTERN = /^[A-Za-z0-9_-]{1,512}$/;
/** A range wider than this is a mistake, not an export. */
const AUDIT_MAX_DAYS = 366;
/** Bounded so one call cannot ask for an unbounded scan or body. */
const AUDIT_MAX_LINES = 50_000;

function clientIp(request: RequestContext): string {
  return request.req.socket.remoteAddress ?? "unknown";
}

function conflictWith(code: string, message: string): ApiError {
  return new ApiError(409, code, message);
}

function intakeBody(row: PilotRequestRow): Record<string, unknown> {
  return {
    request: {
      publicId: row.publicId,
      stage: row.stage,
      createdAt: row.createdAt,
      statusPath: `/api/v1/pilot/status/${row.publicId}`,
    },
  };
}

/** A bounded code for the event line; the operator's note never leaves the row. */
function deliveryReasonCode(state: DeliveryState): string {
  switch (state) {
    case "queued":
      return "delivery.queued";
    case "running":
      return "delivery.started";
    case "review":
      return "delivery.reviewed";
    case "closed":
      return "delivery.closed";
    case "blocked":
      return "delivery.blocked";
  }
}

/**
 * Read and validate `Idempotency-Key`. The raw key never leaves this function:
 * the caller stores only its SHA-256, scoped to the pilot workspace.
 */
function idempotencyKeyHash(request: RequestContext, workspaceId: string): string | null {
  const raw = request.req.headers["idempotency-key"];
  if (raw === undefined) return null;
  if (typeof raw !== "string") {
    throw badRequest('Header "Idempotency-Key" must be sent once');
  }
  const value = raw.trim();
  if (value.length < IDEMPOTENCY_MIN_LENGTH || value.length > IDEMPOTENCY_MAX_LENGTH) {
    throw badRequest(
      `Header "Idempotency-Key" must be ${IDEMPOTENCY_MIN_LENGTH}-${IDEMPOTENCY_MAX_LENGTH} visible characters`,
    );
  }
  if (!IDEMPOTENCY_PATTERN.test(value)) {
    throw badRequest('Header "Idempotency-Key" must be visible ASCII without spaces');
  }
  return sha256Hex(`${workspaceId}\n${value}`);
}

function encodeCursor(cursor: RequestCursor): string {
  return Buffer.from(JSON.stringify([cursor.createdAt, cursor.rowid]), "utf8").toString("base64url");
}

function decodeCursor(raw: string): RequestCursor {
  if (!CURSOR_PATTERN.test(raw)) throw badRequest('Query parameter "cursor" is invalid');
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
  } catch {
    throw badRequest('Query parameter "cursor" is invalid');
  }
  if (!Array.isArray(parsed) || parsed.length !== 2) {
    throw badRequest('Query parameter "cursor" is invalid');
  }
  const [createdAt, rowid] = parsed as [unknown, unknown];
  if (
    typeof createdAt !== "string" ||
    createdAt.length === 0 ||
    typeof rowid !== "number" ||
    !Number.isInteger(rowid) ||
    rowid < 0
  ) {
    throw badRequest('Query parameter "cursor" is invalid');
  }
  return { createdAt, rowid };
}

/** The one workspace this deployment's pilot pipeline lives in, or a 503. */
function pilotWorkspace(request: RequestContext): string {
  const workspaceId = request.config.pilot.workspaceId;
  if (!workspaceId) {
    throw new ApiError(503, "pilot_not_configured", "Pilot OS is not configured for this deployment");
  }
  return workspaceId;
}

function guard(
  request: RequestContext,
  role: Role,
): { identity: Identity; workspaceId: string; role: Role } {
  const identity = requireIdentity(request);
  const workspaceId = pilotWorkspace(request);
  const granted = requireWorkspaceRole(request, identity, workspaceId, role);
  return { identity, workspaceId, role: granted };
}

function guardMutation(
  request: RequestContext,
  role: Role,
): { identity: Identity; workspaceId: string; role: Role } {
  const identity = requireIdentity(request);
  requireCsrf(request, identity);
  const workspaceId = pilotWorkspace(request);
  const granted = requireWorkspaceRole(request, identity, workspaceId, role);
  return { identity, workspaceId, role: granted };
}

/** A row in another workspace is answered as "not found", never "forbidden". */
function loadRequest(request: RequestContext, workspaceId: string): PilotRequestRow {
  const row = requestById(request.repo.db, String(request.params.id ?? ""));
  if (!row || row.workspaceId !== workspaceId) throw notFound("Pilot request not found");
  return row;
}

function loadDeliveryRun(request: RequestContext, requestId: string) {
  const run = deliveryRunById(request.repo.db, requestId, String(request.params.runId ?? ""));
  if (!run) throw notFound("Delivery run not found");
  return run;
}

/**
 * An evidence path is an opaque reference the operator records; this process
 * never opens it. Refuse control characters (an audit line must stay one line)
 * and `..` segments (a stored reference should not look traversable), then
 * store the string exactly as given otherwise - object keys and URLs are valid.
 */
function evidencePath(body: Record<string, unknown>): string {
  const path = requireString(body, "path", { maxLength: 500 });
  if (/[\u0000-\u001f\u007f]/.test(path)) {
    throw badRequest('Field "path" must be a single line without control characters');
  }
  if (path.split(/[\\/]/).includes("..")) {
    throw badRequest('Field "path" must not contain a ".." segment');
  }
  return path;
}

function bodyRecord(request: RequestContext): Record<string, unknown> {
  if (!isRecord(request.body)) throw badRequest("Request body must be a JSON object");
  return request.body;
}

function optionalBoolean(record: Record<string, unknown>, field: string): boolean | undefined {
  const value = record[field];
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") throw badRequest(`Field "${field}" must be a boolean`);
  return value;
}

function stringArray(
  record: Record<string, unknown>,
  field: string,
  opts: { min: number; max: number; maxLength: number },
): string[] {
  const value = record[field];
  if (!Array.isArray(value)) throw badRequest(`Field "${field}" must be an array of strings`);
  if (value.length < opts.min || value.length > opts.max) {
    throw badRequest(`Field "${field}" must hold ${opts.min}-${opts.max} items`);
  }
  const items = value.map((item) => {
    if (typeof item !== "string" || item.trim().length === 0) {
      throw badRequest(`Field "${field}" must hold non-empty strings`);
    }
    const trimmed = item.trim();
    if (trimmed.length > opts.maxLength) {
      throw badRequest(`Field "${field}" items must be at most ${opts.maxLength} characters`);
    }
    return trimmed;
  });
  return items;
}

/**
 * Read a field without throwing. The document renderer is the one authority on
 * which fields are required, so it can report *every* missing field in a single
 * refusal instead of stopping at the first one.
 */
function lenientString(record: Record<string, unknown>, field: string): string {
  const value = record[field];
  return typeof value === "string" ? value.trim() : "";
}

function lenientStringArray(record: Record<string, unknown>, field: string): string[] {
  const value = record[field];
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string").map((item) => item.trim());
}

function jsonStringArray(raw: string): string[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [];
  } catch {
    return [];
  }
}

function parseSigners(record: Record<string, unknown>): Signer[] {
  const value = record.signers;
  if (!Array.isArray(value) || value.length === 0 || value.length > 5) {
    throw badRequest('Field "signers" must list 1-5 signers');
  }
  return value.map((item, index) => {
    if (!isRecord(item)) throw badRequest(`signers[${index}] must be an object`);
    const name = requireString(item, "name", { maxLength: 120 });
    const email = requireString(item, "email", { maxLength: 254 });
    if (!/^[^\s@]+@[^\s@.]+(\.[^\s@.]+)+$/.test(email.toLowerCase())) {
      throw badRequest(`signers[${index}].email is not a valid address`);
    }
    const roleRaw = requireString(item, "role", { maxLength: 20 });
    if (!(SIGNER_ROLES as readonly string[]).includes(roleRaw)) {
      throw badRequest(`signers[${index}].role must be one of ${SIGNER_ROLES.join(", ")}`);
    }
    return { name, email: email.toLowerCase(), role: roleRaw as SignerRole };
  });
}

function intQuery(value: string | undefined, fallback: number, min: number, max: number, label: string): number {
  if (value === undefined || value.trim() === "") return fallback;
  if (!/^\d+$/.test(value.trim())) throw badRequest(`Query parameter "${label}" must be an integer`);
  const parsed = Number(value.trim());
  if (parsed < min || parsed > max) throw badRequest(`Query parameter "${label}" must be ${min}-${max}`);
  return parsed;
}

/**
 * Read one end of an audit range. A bare date means the whole UTC day, so a
 * `to=2026-12-05` includes every transition that happened on the 5th; a full
 * timestamp is used as given. Both are read as UTC, never host-local.
 */
function rangeInstant(raw: string | undefined, label: "from" | "to"): number {
  if (raw === undefined || raw.trim() === "") {
    throw badRequest(`Query parameter "${label}" is required as an ISO-8601 date`);
  }
  const value = raw.trim();
  const ms = parseIsoInstant(value);
  if (ms === null) throw badRequest(`Query parameter "${label}" must be an ISO-8601 date`);
  return value.length === 10 && label === "to" ? ms + DAY_MS - 1 : ms;
}

export function registerPilotRoutes(router: Router, ctx: AppContext): void {
  // Intake is limited per client address and per contact email; status reads are
  // limited per client address. All three counters are per-process.
  const intakeIpLimiter = limiterFor(ctx, "pilot.intake.ip", ctx.config.pilot.intakeLimitPerWindow, 10 * 60_000);
  const intakeEmailLimiter = limiterFor(ctx, "pilot.intake.email", ctx.config.pilot.intakeEmailLimitPerWindow, 10 * 60_000);
  const statusLimiter = limiterFor(ctx, "pilot.status", 30, 60_000);
  // Per-process counters: rate-limit hits and successful audit exports have no
  // row to aggregate. Everything else on the metrics endpoint is read from SQLite.
  const liveCounters = newPilotLiveCounters();
  const pilotEvents = createPilotEventWriter(ctx.config.pilot.eventSink);

  /**
   * Read-only pilot counters for an operator. Admin-only because the numbers
   * describe the whole pipeline (including refused gates); a viewer keeps the
   * queue. The response is a stable shape with zero-filled lifecycle keys and
   * carries no record, contact field or id by construction.
   */
  router.get("/api/v1/pilot/metrics", async (request) => {
    const { workspaceId } = guard(request, "admin");
    return {
      body: buildPilotMetrics(
        collectPilotMetricGroups(request.repo.db, workspaceId),
        liveCounters,
        request.now(),
      ),
    };
  });

  /**
   * Structured intake. The honeypot row is stored with a `tripped` verdict and
   * answered exactly like a real one: a bot that gets a different answer learns
   * which field it should not have filled.
   */
  router.post("/api/v1/pilot/intake", async (request) => {
    const workspaceId = pilotWorkspace(request);
    // Validate before spending either budget: a typo is answered honestly and
    // does not count against the caller.
    const parsed = parsePilotIntake(request.body);
    const keyHash = idempotencyKeyHash(request, workspaceId);

    // A replay is a read, not a new submission: it answers the original request
    // and is not rate-limited again.
    if (keyHash) {
      const original = requestByIdempotencyKey(request.repo.db, workspaceId, keyHash);
      if (original) {
        return {
          status: 200,
          headers: { "idempotent-replay": "true" },
          body: intakeBody(original),
        };
      }
    }

    // The limits are keyed by hashes, so the limiter never holds an address or
    // an email in plaintext. Both keys get the same generic 429, which tells a
    // caller nothing about which budget it exhausted.
    const nowMs = request.now().getTime();
    if (!intakeEmailLimiter.take(sha256Hex(parsed.intake.contactEmail), nowMs)) {
      liveCounters.intakeRateLimitHits += 1;
      throw tooManyRequests("Too many pilot requests; try again in a few minutes");
    }
    if (!intakeIpLimiter.take(sha256Hex(clientIp(request)), nowMs)) {
      liveCounters.intakeRateLimitHits += 1;
      throw tooManyRequests("Too many pilot requests; try again in a few minutes");
    }

    const qualification = qualify({
      targetKind: parsed.intake.targetKind,
      scope: parsed.intake.scope,
      dataSensitivity: parsed.intake.dataSensitivity,
      timeline: parsed.intake.timeline,
      budgetBand: parsed.intake.budgetBand,
      honeypot: parsed.honeypot,
    });
    const at = new Date(nowMs).toISOString();
    const id = newId("plr");
    const publicId = randomBase62(PUBLIC_ID_LENGTH);

    const { request: stored, created } = recordIntake(request.repo.db, {
      id,
      publicId,
      workspaceId,
      ...parsed.intake,
      consent: 1,
      honeypot: parsed.honeypot,
      qualificationJson: JSON.stringify(qualification),
      createdAt: at,
      idempotencyKeyHash: keyHash,
      eventActor: "public",
      eventDetail: {
        honeypot: parsed.honeypot,
        band: qualification.band,
        score: qualification.score,
        qualification: qualification.version,
      },
    });

    // A concurrent caller won the same key between the lookup and the insert:
    // answer its row rather than creating a second one.
    if (!created) {
      return {
        status: 200,
        headers: { "idempotent-replay": "true" },
        body: intakeBody(stored),
      };
    }

    pilotEvents.emit({
      at,
      workspaceId,
      requestPublicId: stored.publicId,
      stage: "intake",
      role: "public",
      reasonCode: "intake.received",
    });

    return { status: 201, body: intakeBody(stored) };
  });

  /**
   * Self-serve status by opaque id. No cookie is consulted, no workspace is
   * named, and the view is the requester's own data plus the stage.
   */
  router.get("/api/v1/pilot/status/:publicId", async (request) => {
    const ip = clientIp(request);
    if (!statusLimiter.take(ip, request.now().getTime())) {
      throw tooManyRequests("Too many status reads; try again in a minute");
    }
    const publicId = String(request.params.publicId ?? "");
    if (!PUBLIC_ID_PATTERN.test(publicId)) throw notFound("No pilot request with that id");

    const row = requestByPublicId(request.repo.db, publicId);
    if (!row) throw notFound("No pilot request with that id");
    const proposal = currentProposal(request.repo.db, row.id) ?? null;
    const document = proposal ? (proposalDocument(request.repo.db, proposal.id) ?? null) : null;
    const delivery = latestDeliveryRun(request.repo.db, row.id) ?? null;
    const deliveryEvidence = delivery ? listDeliveryEvidence(request.repo.db, delivery.id) : [];

    return {
      headers: { "x-robots-tag": "noindex, nofollow" },
      body: { request: publicPilotView(row, proposal, document, delivery, deliveryEvidence) },
    };
  });

  /** Admin queue: filter by stage or by the stored qualification band. A read. */
  router.get("/api/v1/pilot/requests", async (request) => {
    const { workspaceId } = guard(request, "viewer");

    let stage: PilotStage | undefined;
    const stageParam = request.query.stage?.trim();
    if (stageParam) {
      if (!isPilotStage(stageParam)) throw badRequest('Query parameter "stage" is not a pilot stage');
      stage = stageParam;
    }
    let band: string | undefined;
    const bandParam = request.query.band?.trim();
    if (bandParam) {
      if (!(QUERY_BANDS as readonly string[]).includes(bandParam)) {
        throw badRequest(`Query parameter "band" must be one of ${QUERY_BANDS.join(", ")}`);
      }
      band = bandParam;
    }
    const limit = intQuery(request.query.limit, 50, 1, 200, "limit");
    if (request.query.offset !== undefined && request.query.offset.trim() !== "") {
      throw badRequest('Query parameter "offset" is not supported; use "cursor"');
    }
    const cursorParam = request.query.cursor?.trim();
    const cursor = cursorParam ? decodeCursor(cursorParam) : undefined;

    const page = listRequests(request.repo.db, {
      workspaceId,
      stage,
      band,
      limit,
      cursor,
    });

    return {
      body: {
        requests: page.requests.map(adminPilotListItem),
        limit,
        nextCursor: page.next ? encodeCursor(page.next) : null,
      },
    };
  });

  /** Full record: stored qualification reasons, gates, proposal, checklist, audit. A read. */
  router.get("/api/v1/pilot/requests/:id", async (request) => {
    const { workspaceId } = guard(request, "viewer");
    const row = loadRequest(request, workspaceId);
    const proposal = currentProposal(request.repo.db, row.id) ?? null;
    return {
      body: adminPilotView({
        request: row,
        proposal,
        document: proposal ? (proposalDocument(request.repo.db, proposal.id) ?? null) : null,
        approvals: listApprovals(request.repo.db, row.id),
        onboarding: onboardingFor(request.repo.db, row.id) ?? null,
        events: listEvents(request.repo.db, row.id),
      }),
    };
  });

  /**
   * Record one human gate decision. The approver role is enough; moving the
   * request afterwards is a separate, admin-only act. A refusal is final and a
   * second decision for the same gate is refused, so the record cannot be
   * rewritten after the fact.
   */
  router.post("/api/v1/pilot/requests/:id/approvals", async (request) => {
    const { identity, workspaceId, role } = guardMutation(request, "approver");
    const row = loadRequest(request, workspaceId);
    const body = bodyRecord(request);

    const gate = requireString(body, "gate", { maxLength: 20 });
    if (!isPilotGate(gate)) throw badRequest(`Field "gate" must be one of qualified, signed, running`);
    const decision = requireString(body, "decision", { maxLength: 20 });
    if (decision !== "approved" && decision !== "refused") {
      throw badRequest('Field "decision" must be "approved" or "refused"');
    }
    const note = optionalString(body, "note");
    if (note && note.length > 1000) throw badRequest('Field "note" exceeds 1000 characters');
    if (decision === "refused" && !note) throw badRequest('Field "note" is required to refuse a gate');

    if (stageIndex(gate) <= stageIndex(row.stage)) {
      throw conflictWith("gate_not_applicable", `Gate ${gate} is already behind stage ${row.stage}`);
    }
    if (approvalForGate(request.repo.db, row.id, gate)) {
      throw conflictWith("gate_already_decided", `Gate ${gate} already has a recorded decision`);
    }

    const at = request.now().toISOString();
    const approval = insertApproval(request.repo.db, {
      requestId: row.id,
      gate,
      decision,
      approverUserId: identity.userId,
      approverEmail: identity.email,
      note: note ?? null,
      decidedAt: at,
    });
    if (!approval) {
      throw conflictWith("gate_already_decided", `Gate ${gate} already has a recorded decision`);
    }
    appendEvent(request.repo.db, {
      requestId: row.id,
      type: "gate.decided",
      detail: { gate, decision, note: note ?? null },
      actor: identity.userId,
      createdAt: at,
    });

    pilotEvents.emit({
      at,
      workspaceId,
      requestPublicId: row.publicId,
      stage: row.stage,
      role,
      reasonCode: decision === "approved" ? "gate.approved" : "gate.refused",
      gate,
    });

    return {
      status: 201,
      body: {
        approval: {
          gate: approval.gate,
          decision: approval.decision,
          approverEmail: approval.approverEmail,
          note: approval.note,
          decidedAt: approval.decidedAt,
        },
      },
    };
  });

  /** Move one stage. The lifecycle gate is the only authority on whether it may. */
  router.post("/api/v1/pilot/requests/:id/transition", async (request) => {
    const { identity, workspaceId, role } = guardMutation(request, "admin");
    const row = loadRequest(request, workspaceId);
    const body = bodyRecord(request);

    const target = requireString(body, "stage", { maxLength: 20 });
    if (!isPilotStage(target)) throw badRequest("Field \"stage\" is not a pilot stage");
    const note = optionalString(body, "note") ?? null;
    if (note && note.length > 1000) throw badRequest('Field "note" exceeds 1000 characters');

    const qualification = readQualification(row.qualificationJson);
    const proposal = currentProposal(request.repo.db, row.id) ?? null;
    const onboarding = onboardingFor(request.repo.db, row.id) ?? null;
    const gate = gateForStage(target);
    const approval = gate ? approvalForGate(request.repo.db, row.id, gate) : undefined;

    const decision = decideTransition(
      {
        stage: row.stage,
        band: qualification?.band ?? "decline",
        honeypot: row.honeypot,
        gateDecision: approval ? approval.decision : null,
        proposalStatus: proposal ? proposal.status : null,
        onboardingComplete: onboardingComplete(onboarding),
        note,
      },
      target,
    );
    if (!decision.ok) throw conflictWith(decision.code ?? "illegal_transition", decision.message ?? "Transition refused");

    const at = request.now().toISOString();
    const moved = moveStage(request.repo.db, {
      id: row.id,
      from: row.stage,
      to: target,
      at,
      actor: identity.userId,
      note,
      detail: {
        band: qualification?.band ?? null,
        gate: gate ?? null,
        proposalStatus: proposal?.status ?? null,
        // The actor's granted role at decision time. The metrics endpoint reads
        // this first and only falls back to the current seat for older rows.
        role,
      },
    });
    if (!moved) {
      throw conflictWith("stage_changed", "The request moved while this decision was being made; reload it");
    }

    pilotEvents.emit({
      at,
      workspaceId,
      requestPublicId: row.publicId,
      stage: target,
      from: row.stage,
      role,
      reasonCode: target === "closed" ? "stage.closed" : "stage.advanced",
    });

    return {
      body: {
        request: { id: moved.id, publicId: moved.publicId, stage: moved.stage, updatedAt: moved.updatedAt },
      },
    };
  });

  /**
   * Record a proposal/SOW and render its one versioned document.
   *
   * A first proposal is created at `qualified`; a revision is a new version at
   * `proposed` once the previous version was sent or declined. Nothing here
   * edits an existing row. Sending and signing remain external acts: this only
   * stores the reference, the terms and the document bytes.
   */
  router.post("/api/v1/pilot/requests/:id/proposals", async (request) => {
    const { identity, workspaceId } = guardMutation(request, "admin");
    const row = loadRequest(request, workspaceId);
    const body = bodyRecord(request);

    const existing = currentProposal(request.repo.db, row.id) ?? null;
    if (row.stage === "proposed" && existing?.status === "signed") {
      throw conflictWith("proposal_signed", "A signed proposal is final; a new engagement is a new request");
    }
    const reissuing =
      row.stage === "proposed" && (existing?.status === "declined" || existing?.status === "sent");
    if (row.stage !== "qualified" && !reissuing) {
      throw conflictWith(
        "proposal_not_open",
        "A proposal may only be created at stage qualified or revised while proposed",
      );
    }

    // The renderer is the one authority on required document fields, so a
    // caller missing several of them is told every field at once.
    const scopeSummary = lenientString(body, "scopeSummary");
    const priceBand = lenientString(body, "priceBand");
    const startDate = lenientString(body, "startDate");
    const endDate = lenientString(body, "endDate");
    const acceptanceCriteria = lenientStringArray(body, "acceptanceCriteria");
    const deliverables = stringArray(body, "deliverables", { min: 1, max: 20, maxLength: 300 });
    const exclusions = stringArray(body, "exclusions", { min: 0, max: 20, maxLength: 300 });
    const documentRef = requireString(body, "documentRef", { maxLength: 200 });
    if (/[\r\n]/.test(documentRef)) throw badRequest('Field "documentRef" must be a single line');
    const signers = parseSigners(body);

    const at = request.now().toISOString();
    const renderDocument = (version: number) => {
      const rendered = renderSow({
        version,
        org: row.org,
        contactName: row.contactName,
        target: row.target,
        targetKind: row.targetKind,
        scopeSummary,
        priceBand,
        deliverables,
        exclusions,
        acceptanceCriteria,
        startDate,
        endDate,
        signers,
        preparedAt: at,
      });
      if (!rendered.ok) {
        // `details.fields` is the contract: the client can fix exactly these.
        throw new ApiError(400, "proposal_incomplete", rendered.message, { fields: rendered.fields });
      }
      return {
        templateId: rendered.document.templateId,
        markdown: rendered.document.markdown,
        sha256: rendered.document.sha256,
        renderedAt: at,
      };
    };

    // Pre-flight against the next version so a refusal happens before any row
    // exists. `createProposal` renders again inside its transaction with the
    // version it actually assigned, which keeps the document and row in step.
    renderDocument((existing?.version ?? 0) + 1);

    const proposal = createProposal(request.repo.db, {
      requestId: row.id,
      scopeSummary,
      priceBand: priceBand as BudgetBand,
      deliverables,
      exclusions,
      documentRef,
      signers,
      startDate,
      endDate,
      acceptanceCriteria,
      createdBy: identity.userId,
      createdAt: at,
      renderDocument,
    });
    const document = proposalDocument(request.repo.db, proposal.id) ?? null;
    appendEvent(request.repo.db, {
      requestId: row.id,
      type: "proposal.created",
      detail: {
        proposalId: proposal.id,
        version: proposal.version,
        priceBand,
        documentRef,
        documentSha256: document?.sha256 ?? null,
        templateId: document?.templateId ?? null,
      },
      actor: identity.userId,
      createdAt: at,
    });

    return {
      status: 201,
      body: {
        proposal: {
          id: proposal.id,
          version: proposal.version,
          status: proposal.status,
          priceBand: proposal.priceBand,
          documentRef: proposal.documentRef,
          startDate: document?.startDate ?? startDate,
          endDate: document?.endDate ?? endDate,
          acceptanceCriteria,
          templateId: document?.templateId ?? null,
          documentSha256: document?.sha256 ?? null,
          signers,
        },
      },
    };
  });

  /**
   * Record a proposal status change. `sent` and `signed` are statements of fact
   * an operator enters after the external act; this process performs neither.
   */
  router.patch("/api/v1/pilot/requests/:id/proposals/:proposalId", async (request) => {
    const { identity, workspaceId } = guardMutation(request, "admin");
    const row = loadRequest(request, workspaceId);
    const proposal = proposalById(request.repo.db, row.id, String(request.params.proposalId ?? ""));
    if (!proposal) throw notFound("Proposal not found");
    const body = bodyRecord(request);

    const statusRaw = requireString(body, "status", { maxLength: 20 });
    if (!(PROPOSAL_TARGET_STATUSES as readonly string[]).includes(statusRaw)) {
      throw badRequest(`Field "status" must be one of ${PROPOSAL_TARGET_STATUSES.join(", ")}`);
    }
    const status = statusRaw as (typeof PROPOSAL_TARGET_STATUSES)[number];
    const note = optionalString(body, "note");
    if (note && note.length > 2000) throw badRequest('Field "note" exceeds 2000 characters');

    const next: Record<string, readonly string[]> = {
      draft: ["sent", "declined"],
      sent: ["signed", "declined"],
      signed: [],
      declined: [],
    };
    if (!(next[proposal.status] ?? []).includes(status)) {
      throw conflictWith("illegal_proposal_status", `A proposal cannot move from ${proposal.status} to ${status}`);
    }
    if (status === "declined" && !note) throw badRequest('Field "note" is required to decline a proposal');

    const at = request.now().toISOString();
    const updated = updateProposalStatus(request.repo.db, {
      id: proposal.id,
      requestId: row.id,
      expected: proposal.status,
      status,
      note: note ?? null,
      at,
    });
    if (!updated) throw conflictWith("proposal_status_changed", "The proposal changed while this update was being made");

    appendEvent(request.repo.db, {
      requestId: row.id,
      type: "proposal.status",
      detail: { proposalId: proposal.id, from: proposal.status, to: status, note: note ?? null },
      actor: identity.userId,
      createdAt: at,
    });

    return {
      body: {
        proposal: {
          id: updated.id,
          version: updated.version,
          status: updated.status,
          documentRef: updated.documentRef,
          sentAt: updated.sentAt,
          decidedAt: updated.decidedAt,
          statusNote: updated.statusNote,
        },
        signature: signatureHandoff(updated),
      },
    };
  });

  /**
   * The rendered SOW for one proposal version.
   *
   * Markdown is the stored snapshot; HTML is derived from those exact bytes with
   * the pinned renderer. `sha256` always names the canonical Markdown bytes, so
   * an auditor can verify the version even when only the HTML copy was printed.
   * A legacy proposal has no snapshot and is refused rather than guessed at.
   */
  router.get("/api/v1/pilot/requests/:id/proposals/:proposalId/document", async (request) => {
    const { workspaceId } = guard(request, "viewer");
    const row = loadRequest(request, workspaceId);
    const proposal = proposalById(request.repo.db, row.id, String(request.params.proposalId ?? ""));
    if (!proposal) throw notFound("Proposal not found");
    const document = proposalDocument(request.repo.db, proposal.id);
    if (!document) {
      throw conflictWith(
        "document_not_rendered",
        "This proposal has no rendered document; create a new version to render one",
      );
    }

    const format = (request.query.format ?? "both").trim() || "both";
    if (format !== "markdown" && format !== "html" && format !== "both") {
      throw badRequest('Query parameter "format" must be one of markdown, html, both');
    }

    const html = renderSowHtml(document.markdown);
    return {
      body: {
        document: {
          proposalId: proposal.id,
          version: proposal.version,
          status: proposal.status,
          templateId: document.templateId,
          startDate: document.startDate,
          endDate: document.endDate,
          acceptanceCriteria: jsonStringArray(document.acceptanceCriteriaJson),
          renderedAt: document.renderedAt,
          // The stored hash always covers the canonical Markdown snapshot.
          sha256: document.sha256,
          ...(format === "html" ? {} : { markdown: document.markdown }),
          ...(format === "markdown" ? {} : { html, htmlSha256: sha256Hex(html) }),
        },
      },
    };
  });

  /** Onboarding checklist. `running` is impossible until this row is complete. */
  router.put("/api/v1/pilot/requests/:id/onboarding", async (request) => {
    const { identity, workspaceId } = guardMutation(request, "admin");
    const row = loadRequest(request, workspaceId);
    if (row.stage !== "signed" && row.stage !== "onboarding") {
      throw conflictWith("onboarding_not_open", "Onboarding opens only after the pilot is signed");
    }
    const body = bodyRecord(request);

    const patch = {
      kickoffDone: optionalBoolean(body, "kickoffDone"),
      accessDone: optionalBoolean(body, "accessDone"),
      dataHandlingDone: optionalBoolean(body, "dataHandlingDone"),
      ...(body.successCriteria === undefined
        ? {}
        : { successCriteria: requireString(body, "successCriteria", { maxLength: 2000 }) }),
      ...(body.owner === undefined ? {} : { owner: requireString(body, "owner", { maxLength: 120 }) }),
    };
    if (Object.values(patch).every((value) => value === undefined)) {
      throw badRequest("Send at least one checklist field");
    }
    if (patch.successCriteria !== undefined && /[\r\n]/.test(patch.successCriteria)) {
      throw badRequest('Field "successCriteria" must be a single line');
    }
    if (patch.owner !== undefined && /[\r\n]/.test(patch.owner)) {
      throw badRequest('Field "owner" must be a single line');
    }

    const at = request.now().toISOString();
    const updated = upsertOnboarding(request.repo.db, row.id, patch, identity.userId, at);
    appendEvent(request.repo.db, {
      requestId: row.id,
      type: "onboarding.updated",
      detail: {
        kickoffDone: updated.kickoffDone === 1,
        accessDone: updated.accessDone === 1,
        dataHandlingDone: updated.dataHandlingDone === 1,
        complete: onboardingComplete(updated),
      },
      actor: identity.userId,
      createdAt: at,
    });

    return { body: { onboarding: onboardingView(updated) } };
  });

  /* ---------------------------------------------------------------------- */
  /* Delivery runs                                                          */
  /* ---------------------------------------------------------------------- */

  /**
   * Open a delivery run for a request that is at least qualified. A second run
   * while one is live is refused by the partial unique index, not by a read:
   * two concurrent creates cannot both win. The run starts `queued`; nothing
   * here starts work or touches the pilot stage.
   */
  router.post("/api/v1/pilot/requests/:id/delivery", async (request) => {
    const { identity, workspaceId, role } = guardMutation(request, "admin");
    const row = loadRequest(request, workspaceId);
    if (!(DELIVERY_OPEN_STAGES as readonly string[]).includes(row.stage)) {
      throw conflictWith(
        "delivery_not_open",
        "A delivery run opens only after the request is qualified and before it is closed",
      );
    }
    const body = bodyRecord(request);
    const owner = requireString(body, "owner", { maxLength: 120 });
    if (/[\r\n]/.test(owner)) throw badRequest('Field "owner" must be a single line');

    const at = request.now().toISOString();
    const run = insertDeliveryRun(request.repo.db, {
      id: newId("pdr"),
      requestId: row.id,
      owner,
      createdAt: at,
    });
    if (!run) throw conflictWith("live_run_exists", "This request already has a live delivery run");

    appendEvent(request.repo.db, {
      requestId: row.id,
      type: "delivery.created",
      detail: { runId: run.id, owner },
      actor: identity.userId,
      createdAt: at,
    });

    pilotEvents.emit({
      at,
      workspaceId,
      requestPublicId: row.publicId,
      stage: row.stage,
      role,
      reasonCode: "delivery.created",
      deliveryState: run.state,
    });

    return { status: 201, body: { run: adminDeliveryView(run, []) } };
  });

  /** Every run for one request, newest first, with its evidence and approval. */
  router.get("/api/v1/pilot/requests/:id/delivery", async (request) => {
    const { workspaceId } = guard(request, "viewer");
    const row = loadRequest(request, workspaceId);
    const runs = listDeliveryRuns(request.repo.db, row.id).map((run) =>
      adminDeliveryView(run, listDeliveryEvidence(request.repo.db, run.id)),
    );
    return { body: { runs } };
  });

  /**
   * The run's one human decision. The approver role is enough, as with a pilot
   * gate; opening the run for delivery remains an admin act. A refusal is final,
   * and the guarded UPDATE means a second decision cannot overwrite the first.
   */
  router.post("/api/v1/pilot/requests/:id/delivery/:runId/approval", async (request) => {
    const { identity, workspaceId, role } = guardMutation(request, "approver");
    const row = loadRequest(request, workspaceId);
    const run = loadDeliveryRun(request, row.id);
    const body = bodyRecord(request);

    if (run.state !== "queued" && run.state !== "blocked") {
      throw conflictWith("delivery_not_startable", `A ${run.state} delivery run cannot be approved`);
    }
    if (run.approvalDecision) {
      throw conflictWith("approval_already_decided", "This delivery run already has a recorded decision");
    }
    const decision = requireString(body, "decision", { maxLength: 20 });
    if (decision !== "approved" && decision !== "refused") {
      throw badRequest('Field "decision" must be "approved" or "refused"');
    }
    const reason = requireString(body, "reason", { maxLength: 1000 });

    const at = request.now().toISOString();
    const approved = recordDeliveryApproval(request.repo.db, {
      id: run.id,
      requestId: row.id,
      decision,
      actor: identity.userId,
      reason,
      at,
    });
    if (!approved) {
      throw conflictWith("approval_already_decided", "This delivery run already has a recorded decision");
    }
    appendEvent(request.repo.db, {
      requestId: row.id,
      type: "delivery.approved",
      detail: { runId: run.id, decision, reason },
      actor: identity.userId,
      createdAt: at,
    });

    pilotEvents.emit({
      at,
      workspaceId,
      requestPublicId: row.publicId,
      stage: row.stage,
      role,
      reasonCode: decision === "approved" ? "delivery.approved" : "delivery.refused",
      deliveryState: run.state,
    });

    return {
      status: 201,
      body: { run: adminDeliveryView(approved, listDeliveryEvidence(request.repo.db, run.id)) },
    };
  });

  /**
   * Append one evidence reference to a live run. The path is recorded, never
   * read: no filesystem call, no object-store request. A closed run accepts no
   * more evidence, by route check and by SQLite trigger.
   */
  router.post("/api/v1/pilot/requests/:id/delivery/:runId/evidence", async (request) => {
    const { identity, workspaceId } = guardMutation(request, "admin");
    const row = loadRequest(request, workspaceId);
    const run = loadDeliveryRun(request, row.id);
    if (run.state === "closed") throw conflictWith("delivery_closed", "A closed delivery run accepts no evidence");

    const body = bodyRecord(request);
    const path = evidencePath(body);
    const kind = requireString(body, "kind", { maxLength: 20 });
    if (!isDeliveryEvidenceKind(kind)) {
      throw badRequest(`Field "kind" must be one of ${DELIVERY_EVIDENCE_KINDS.join(", ")}`);
    }

    const at = request.now().toISOString();
    const evidence = insertDeliveryEvidence(request.repo.db, {
      id: newId("pde"),
      runId: run.id,
      path,
      kind,
      recordedBy: identity.userId,
      recordedAt: at,
    });
    if (!evidence) {
      throw conflictWith(
        "evidence_exists",
        "That evidence path is already recorded for this run, or the run closed while it was being added",
      );
    }

    const count = listDeliveryEvidence(request.repo.db, run.id).length;
    appendEvent(request.repo.db, {
      requestId: row.id,
      type: "delivery.evidence",
      detail: { runId: run.id, kind, count },
      actor: identity.userId,
      createdAt: at,
    });

    return {
      status: 201,
      body: {
        evidence: {
          id: evidence.id,
          path: evidence.path,
          kind: evidence.kind,
          recordedBy: evidence.recordedBy,
          recordedAt: evidence.recordedAt,
        },
        evidenceCount: count,
      },
    };
  });

  /**
   * Move one run. The gate in `delivery.ts` is the only authority.
   *
   *   blocked   needs `reason`
   *   running   needs a signed proposal and this run's approval
   *   closed    needs `outcome`, `reviewNote`, `evidenceBundlePath` and evidence
   *
   * A run that is already closed cannot move (SQLite would refuse the update
   * too); a correction is a new run, which keeps the audit honest.
   */
  router.post("/api/v1/pilot/requests/:id/delivery/:runId/transition", async (request) => {
    const { identity, workspaceId, role } = guardMutation(request, "admin");
    const row = loadRequest(request, workspaceId);
    const run = loadDeliveryRun(request, row.id);
    const body = bodyRecord(request);

    const targetRaw = requireString(body, "state", { maxLength: 20 });
    if (!isDeliveryState(targetRaw)) {
      throw badRequest(`Field "state" must be one of ${["queued", "running", "review", "closed", "blocked"].join(", ")}`);
    }
    const target: DeliveryState = targetRaw;

    const reason = optionalString(body, "reason") ?? optionalString(body, "note") ?? null;
    if (reason && reason.length > 1000) throw badRequest('Field "reason" exceeds 1000 characters');
    const reviewNote = optionalString(body, "reviewNote") ?? null;
    if (reviewNote && reviewNote.length > 4000) throw badRequest('Field "reviewNote" exceeds 4000 characters');
    const evidenceBundlePath = optionalString(body, "evidenceBundlePath") ?? null;
    if (evidenceBundlePath) {
      if (evidenceBundlePath.length > 500) throw badRequest('Field "evidenceBundlePath" exceeds 500 characters');
      if (/[\u0000-\u001f\u007f]/.test(evidenceBundlePath)) {
        throw badRequest('Field "evidenceBundlePath" must be a single line without control characters');
      }
    }
    const outcomeRaw = optionalString(body, "outcome");
    if (outcomeRaw !== undefined && !isDeliveryOutcome(outcomeRaw)) {
      throw badRequest(`Field "outcome" must be one of ${DELIVERY_OUTCOMES.join(", ")}`);
    }

    const evidence = listDeliveryEvidence(request.repo.db, run.id);
    const proposal = currentProposal(request.repo.db, row.id) ?? null;
    const decision = decideDeliveryTransition(
      {
        state: run.state,
        resumeState: run.resumeState,
        proposalStatus: proposal ? proposal.status : null,
        approvalDecision: run.approvalDecision,
        evidenceCount: evidence.length,
        evidenceBundlePath: evidenceBundlePath ?? run.evidenceBundlePath,
        reviewNote: reviewNote ?? run.reviewNote,
        blockedReason: target === "blocked" ? reason : run.blockedReason,
        outcome: (outcomeRaw as DeliveryOutcome | undefined) ?? run.outcome,
      },
      target,
    );
    if (!decision.ok) {
      throw conflictWith(decision.code ?? "illegal_transition", decision.message ?? "Delivery transition refused");
    }

    const at = request.now().toISOString();
    const resumeState = target === "blocked" ? run.state : null;
    const moved = moveDeliveryState(request.repo.db, {
      id: run.id,
      requestId: row.id,
      from: run.state,
      to: target,
      at,
      startedAt: target === "running" ? (run.startedAt ?? at) : run.startedAt,
      endedAt: target === "closed" ? at : run.endedAt,
      resumeState: isDeliveryResumeState(resumeState) ? resumeState : null,
      blockedReason: target === "blocked" ? reason : null,
      outcome: target === "closed" ? (outcomeRaw as DeliveryOutcome) : run.outcome,
      reviewNote: target === "closed" ? reviewNote : run.reviewNote,
      evidenceBundlePath: target === "closed" ? evidenceBundlePath : run.evidenceBundlePath,
    });
    if (!moved) {
      throw conflictWith("state_changed", "The delivery run moved while this decision was being made; reload it");
    }

    appendEvent(request.repo.db, {
      requestId: row.id,
      type: "delivery.state",
      detail: {
        runId: run.id,
        from: run.state,
        to: target,
        reason,
        outcome: moved.outcome,
        evidenceCount: evidence.length,
      },
      actor: identity.userId,
      createdAt: at,
    });

    pilotEvents.emit({
      at,
      workspaceId,
      requestPublicId: row.publicId,
      stage: row.stage,
      role,
      reasonCode: deliveryReasonCode(target),
      deliveryState: target,
    });

    return { body: { run: adminDeliveryView(moved, evidence) } };
  });

  /**
   * Admin-only JSONL export of the stage audit. One line per `stage.changed`
   * event: who moved which request from where to where, when, and the recorded
   * reason. A bare `from`/`to` date covers that whole UTC day. The range is
   * capped so one call can never scan or return an unbounded slice; a wider
   * range is refused rather than silently truncated.
   */
  router.get("/api/v1/pilot/audit/export", async (request) => {
    const { workspaceId } = guard(request, "admin");

    const from = rangeInstant(request.query.from, "from");
    const to = rangeInstant(request.query.to, "to");
    if (from > to) throw badRequest('Query parameter "from" must not be after "to"');
    if (to - from > AUDIT_MAX_DAYS * DAY_MS) {
      throw badRequest(`The export range must be at most ${AUDIT_MAX_DAYS} days`);
    }

    const entries = listStageAudit(request.repo.db, {
      workspaceId,
      from: new Date(from).toISOString(),
      to: new Date(to).toISOString(),
      limit: AUDIT_MAX_LINES + 1,
    });
    if (entries.length > AUDIT_MAX_LINES) {
      throw badRequest(`The range holds more than ${AUDIT_MAX_LINES} transitions; narrow it`);
    }

    // NDJSON, not one JSON array: the caller can read line by line. Nothing
    // here reads the request row beyond its opaque public id, so a contact
    // name, an address or a token cannot appear in the export.
    const body = entries.map((entry) => `${JSON.stringify(entry)}\n`).join("");
    liveCounters.auditExportRuns += 1;
    return new Response(body, {
      status: 200,
      headers: { "content-type": "application/x-ndjson; charset=utf-8" },
    });
  });

  /**
   * The dry run. Names the configured window, the exact cutoff it implies and
   * how many closed requests fall at or before it. It is a read: nothing is
   * deleted and nothing is scheduled.
   */
  router.get("/api/v1/pilot/retention/preview", async (request) => {
    const { workspaceId } = guard(request, "admin");
    const days = request.config.pilot.retentionDays;
    const cutoff = retentionCutoff(request.now(), days);
    return {
      body: {
        dryRun: true,
        days,
        cutoff,
        stage: "closed",
        eligible: countRetentionCandidates(request.repo.db, workspaceId, cutoff),
        includesAudit: true,
      },
    };
  });

  /**
   * Delete one bounded batch under an explicit cutoff. `confirm` is required
   * because the request's proposals, approvals, checklist and audit trail go
   * with it, and the cutoff may not be newer than the configured window — the
   * operator previews first instead of inventing a date. Each non-empty run is
   * recorded in `pilot_retention_runs`, so the deletion leaves a trace after
   * the requests are gone.
   */
  router.post("/api/v1/pilot/retention/purge", async (request) => {
    const { identity, workspaceId } = guardMutation(request, "admin");
    const body = bodyRecord(request);

    if (body.confirm !== true) {
      throw badRequest('Field "confirm" must be true: a purge deletes the request and its audit trail');
    }
    const cutoffRaw = requireString(body, "cutoff", { maxLength: 40 });
    const cutoffMs = parseIsoInstant(cutoffRaw);
    if (cutoffMs === null) throw badRequest('Field "cutoff" must be an ISO-8601 instant');

    const days = request.config.pilot.retentionDays;
    const allowed = Date.parse(retentionCutoff(request.now(), days));
    if (cutoffMs > allowed) {
      throw badRequest(`Field "cutoff" is newer than the ${days}-day retention window; preview it first`);
    }

    const cutoff = new Date(cutoffMs).toISOString();
    const purged = purgeRetention(request.repo.db, {
      workspaceId,
      cutoff,
      actor: identity.userId,
      at: request.now().toISOString(),
      limit: RETENTION_BATCH_LIMIT,
    });

    return {
      body: {
        cutoff,
        deleted: purged.deleted,
        runId: purged.runId,
        remaining: countRetentionCandidates(request.repo.db, workspaceId, cutoff),
      },
    };
  });
}
