/**
 * Anchored progress ledger (MO2).
 *
 * A small, schema-validated JSON document persisted as `progress.json`
 * alongside session state. It carries the structured task anchor that
 * context compaction must preserve: goal, constraints, decisions,
 * artifacts, next step, and open questions.
 *
 * Updates are deterministic: the same messages / tool results always
 * produce the same ledger entries (no model call, no prose-only summary).
 * The file is written atomically and survives restarts.
 */

import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { Message } from "../kernel/types.js";
import { normaliseContent } from "../kernel/message.js";

export const PROGRESS_LEDGER_VERSION = 1 as const;

export type ProgressArtifactAction = "created" | "modified" | "deleted" | "read";

export interface ProgressDecision {
  turn: number;
  summary: string;
}

export interface ProgressArtifact {
  path: string;
  action: ProgressArtifactAction;
  turn: number;
}

export interface ProgressLedger {
  version: typeof PROGRESS_LEDGER_VERSION;
  sessionId: string;
  goal: string;
  constraints: string[];
  decisions: ProgressDecision[];
  artifacts: ProgressArtifact[];
  nextStep: string;
  openQuestions: string[];
  revision: number;
  updatedAt: string;
}

export interface ProgressLedgerSeed {
  goal?: string;
  constraints?: string[];
  decisions?: ProgressDecision[];
  artifacts?: ProgressArtifact[];
  nextStep?: string;
  openQuestions?: string[];
}

export class ProgressLedgerValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProgressLedgerValidationError";
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function assertStringArray(value: unknown, field: string): string[] {
  if (!Array.isArray(value) || value.some((v) => typeof v !== "string")) {
    throw new ProgressLedgerValidationError(
      `progress ledger field "${field}" must be an array of strings`,
    );
  }
  return [...value];
}

function assertNonNegativeInt(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw new ProgressLedgerValidationError(
      `progress ledger field "${field}" must be a non-negative integer`,
    );
  }
  return value;
}

const ARTIFACT_ACTIONS: readonly ProgressArtifactAction[] = [
  "created",
  "modified",
  "deleted",
  "read",
];

/**
 * Validate an unknown value as a progress ledger. Rejects malformed
 * documents and any version other than the current schema version.
 */
export function validateProgressLedger(value: unknown): ProgressLedger {
  if (!isRecord(value)) {
    throw new ProgressLedgerValidationError("progress ledger must be a JSON object");
  }
  if (typeof value.version !== "number") {
    throw new ProgressLedgerValidationError(
      'progress ledger field "version" must be a number',
    );
  }
  if (value.version !== PROGRESS_LEDGER_VERSION) {
    throw new ProgressLedgerValidationError(
      `unsupported progress ledger version: ${String(value.version)}`,
    );
  }
  if (typeof value.sessionId !== "string" || value.sessionId.trim() === "") {
    throw new ProgressLedgerValidationError(
      'progress ledger field "sessionId" must be a non-empty string',
    );
  }
  if (typeof value.goal !== "string") {
    throw new ProgressLedgerValidationError(
      'progress ledger field "goal" must be a string',
    );
  }
  const constraints = assertStringArray(value.constraints, "constraints");
  if (!Array.isArray(value.decisions)) {
    throw new ProgressLedgerValidationError(
      'progress ledger field "decisions" must be an array',
    );
  }
  const decisions: ProgressDecision[] = value.decisions.map((entry, i) => {
    if (!isRecord(entry)) {
      throw new ProgressLedgerValidationError(
        `progress ledger decisions[${i}] must be an object`,
      );
    }
    if (typeof entry.summary !== "string" || entry.summary.trim() === "") {
      throw new ProgressLedgerValidationError(
        `progress ledger decisions[${i}].summary must be a non-empty string`,
      );
    }
    return {
      turn: assertNonNegativeInt(entry.turn, `decisions[${i}].turn`),
      summary: entry.summary,
    };
  });
  if (!Array.isArray(value.artifacts)) {
    throw new ProgressLedgerValidationError(
      'progress ledger field "artifacts" must be an array',
    );
  }
  const artifacts: ProgressArtifact[] = value.artifacts.map((entry, i) => {
    if (!isRecord(entry)) {
      throw new ProgressLedgerValidationError(
        `progress ledger artifacts[${i}] must be an object`,
      );
    }
    if (typeof entry.path !== "string" || entry.path.trim() === "") {
      throw new ProgressLedgerValidationError(
        `progress ledger artifacts[${i}].path must be a non-empty string`,
      );
    }
    if (
      typeof entry.action !== "string" ||
      !ARTIFACT_ACTIONS.includes(entry.action as ProgressArtifactAction)
    ) {
      throw new ProgressLedgerValidationError(
        `progress ledger artifacts[${i}].action is invalid`,
      );
    }
    return {
      path: entry.path,
      action: entry.action as ProgressArtifactAction,
      turn: assertNonNegativeInt(entry.turn, `artifacts[${i}].turn`),
    };
  });
  if (typeof value.nextStep !== "string") {
    throw new ProgressLedgerValidationError(
      'progress ledger field "nextStep" must be a string',
    );
  }
  const openQuestions = assertStringArray(value.openQuestions, "openQuestions");
  const revision = assertNonNegativeInt(value.revision, "revision");
  if (typeof value.updatedAt !== "string" || value.updatedAt.trim() === "") {
    throw new ProgressLedgerValidationError(
      'progress ledger field "updatedAt" must be a non-empty ISO timestamp',
    );
  }
  if (Number.isNaN(Date.parse(value.updatedAt))) {
    throw new ProgressLedgerValidationError(
      'progress ledger field "updatedAt" must be a valid timestamp',
    );
  }
  return {
    version: PROGRESS_LEDGER_VERSION,
    sessionId: value.sessionId,
    goal: value.goal,
    constraints,
    decisions,
    artifacts,
    nextStep: value.nextStep,
    openQuestions,
    revision,
    updatedAt: value.updatedAt,
  };
}

export function createProgressLedger(
  sessionId: string,
  seed: ProgressLedgerSeed = {},
  nowIso: string = new Date().toISOString(),
): ProgressLedger {
  return validateProgressLedger({
    version: PROGRESS_LEDGER_VERSION,
    sessionId,
    goal: seed.goal ?? "",
    constraints: seed.constraints ?? [],
    decisions: seed.decisions ?? [],
    artifacts: seed.artifacts ?? [],
    nextStep: seed.nextStep ?? "",
    openQuestions: seed.openQuestions ?? [],
    revision: 0,
    updatedAt: nowIso,
  });
}

/** Default on-disk location: `~/.dirgha/progress/<sessionId>/progress.json`. */
export function progressLedgerPath(
  sessionId: string,
  baseDir: string = join(homedir(), ".dirgha", "progress"),
): string {
  return join(baseDir, sessionId, "progress.json");
}

export async function loadProgressLedger(
  path: string,
): Promise<ProgressLedger | null> {
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new ProgressLedgerValidationError(
      `malformed progress ledger JSON: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  return validateProgressLedger(parsed);
}

export async function saveProgressLedger(
  path: string,
  ledger: ProgressLedger,
): Promise<void> {
  const validated = validateProgressLedger(ledger);
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.tmp`;
  await writeFile(tmp, `${JSON.stringify(validated, null, 2)}\n`, "utf8");
  await rename(tmp, path);
}

export function renderProgressLedger(ledger: ProgressLedger): string {
  const constraints = ledger.constraints.length
    ? ledger.constraints.map((c) => `- ${c}`).join("\n")
    : "- (none)";
  const decisions = ledger.decisions.length
    ? ledger.decisions
        .map((d) => `- [turn ${d.turn}] ${d.summary}`)
        .join("\n")
    : "- (none)";
  const artifacts = ledger.artifacts.length
    ? ledger.artifacts
        .map((a) => `- ${a.action} ${a.path} (turn ${a.turn})`)
        .join("\n")
    : "- (none)";
  const questions = ledger.openQuestions.length
    ? ledger.openQuestions.map((q) => `- ${q}`).join("\n")
    : "- (none)";
  return [
    `<progress_ledger version="${ledger.version}" revision="${ledger.revision}">`,
    `goal: ${ledger.goal || "(unset)"}`,
    "constraints:",
    constraints,
    "decisions:",
    decisions,
    "artifacts:",
    artifacts,
    `next_step: ${ledger.nextStep || "(unset)"}`,
    "open_questions:",
    questions,
    "</progress_ledger>",
  ].join("\n");
}

// ── Deterministic extraction ────────────────────────────────────────────────

export interface ObservedToolCall {
  name: string;
  input: unknown;
  isError?: boolean;
  content?: string;
}

export interface TurnObservation {
  turn: number;
  userText?: string;
  assistantText?: string;
  toolCalls?: ObservedToolCall[];
}

const CONSTRAINT_RE =
  /^(?:[-*•]\s*|\d+[.)]\s*)?(?:constraint|must|never|do not|don't|only|without)\b[:\s-]*(.*)$/i;
const DECISION_RE =
  /^(?:[-*•]\s*|\d+[.)]\s*)?(?:decision|decided)\s*[:\-]\s*(.+)$/i;
const NEXT_STEP_RE =
  /^(?:[-*•]\s*|\d+[.)]\s*)?next(?:\s+step)?\s*[:\-]\s*(.+)$/i;
const OPEN_QUESTION_RE =
  /^(?:[-*•]\s*|\d+[.)]\s*)?(?:open\s+question|question|tbd)\s*[:\-]\s*(.+)$/i;
const GOAL_RE = /^(?:goal|objective)\s*[:\-]\s*(.+)$/i;

function lines(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
}

function cap(text: string, max = 400): string {
  const clean = text.replace(/\s+/g, " ").trim();
  return clean.length <= max ? clean : `${clean.slice(0, max - 1)}…`;
}

function pushUnique(list: string[], value: string, max = 50): void {
  const clean = cap(value, 300);
  if (!clean || list.includes(clean)) return;
  if (list.length >= max) return;
  list.push(clean);
}

function artifactAction(
  tool: ObservedToolCall,
): { path: string; action: ProgressArtifactAction } | undefined {
  if (tool.isError) return undefined;
  const input = isRecord(tool.input) ? tool.input : {};
  const path =
    typeof input.path === "string"
      ? input.path
      : typeof input.filePath === "string"
        ? input.filePath
        : typeof input.absPath === "string"
          ? input.absPath
          : undefined;
  if (!path) return undefined;
  if (tool.name === "fs_write" || tool.name === "transactional_write") {
    const action: ProgressArtifactAction =
      typeof tool.content === "string" && /^Created\b/i.test(tool.content)
        ? "created"
        : "modified";
    return { path: cap(path, 300), action };
  }
  if (tool.name === "fs_edit") {
    return { path: cap(path, 300), action: "modified" };
  }
  if (tool.name === "fs_delete" || tool.name === "delete_file") {
    return { path: cap(path, 300), action: "deleted" };
  }
  return undefined;
}

/**
 * Apply one deterministic observation to a ledger, returning a new ledger
 * (input is not mutated). Only changes `revision` / `updatedAt` when the
 * content actually changed.
 */
export function applyTurnObservation(
  ledger: ProgressLedger,
  obs: TurnObservation,
  nowIso: string = new Date().toISOString(),
): ProgressLedger {
  const next: ProgressLedger = {
    ...ledger,
    constraints: [...ledger.constraints],
    decisions: ledger.decisions.map((d) => ({ ...d })),
    artifacts: ledger.artifacts.map((a) => ({ ...a })),
    openQuestions: [...ledger.openQuestions],
  };
  const before = JSON.stringify({
    goal: ledger.goal,
    constraints: ledger.constraints,
    decisions: ledger.decisions,
    artifacts: ledger.artifacts,
    nextStep: ledger.nextStep,
    openQuestions: ledger.openQuestions,
  });

  if (obs.userText) {
    const userLines = lines(obs.userText);
    if (!next.goal) {
      const explicitGoal = userLines
        .map((l) => GOAL_RE.exec(l)?.[1]?.trim())
        .find((v) => v && v.length > 0);
      const first = explicitGoal ?? userLines[0];
      if (first) next.goal = cap(first, 400);
    }
    for (const line of userLines) {
      if (CONSTRAINT_RE.test(line)) pushUnique(next.constraints, line);
    }
  }

  if (obs.assistantText) {
    for (const line of lines(obs.assistantText)) {
      const decision = DECISION_RE.exec(line)?.[1];
      if (decision) {
        const summary = cap(decision, 300);
        if (!next.decisions.some((d) => d.summary === summary)) {
          if (next.decisions.length < 50) {
            next.decisions.push({ turn: obs.turn, summary });
          }
        }
      }
      const nextStep = NEXT_STEP_RE.exec(line)?.[1];
      if (nextStep) next.nextStep = cap(nextStep, 300);
      const question = OPEN_QUESTION_RE.exec(line)?.[1];
      if (question) pushUnique(next.openQuestions, question);
    }
  }

  const toolCalls = obs.toolCalls ?? [];
  for (const tool of toolCalls) {
    const found = artifactAction(tool);
    if (!found) continue;
    const existing = next.artifacts.find((a) => a.path === found.path);
    if (existing) {
      existing.action = found.action;
      existing.turn = obs.turn;
    } else if (next.artifacts.length < 100) {
      next.artifacts.push({
        path: found.path,
        action: found.action,
        turn: obs.turn,
      });
    }
  }
  if (toolCalls.length > 0 && !obs.assistantText) {
    // Tool-only assistant turns carry no text; keep a deterministic hint
    // only when the ledger has no explicit next step yet.
    if (!next.nextStep) {
      const names = [...new Set(toolCalls.map((t) => t.name))].join(", ");
      next.nextStep = cap(`Continue from tool results: ${names}`, 200);
    }
  }

  const after = JSON.stringify({
    goal: next.goal,
    constraints: next.constraints,
    decisions: next.decisions,
    artifacts: next.artifacts,
    nextStep: next.nextStep,
    openQuestions: next.openQuestions,
  });
  if (after === before) return next;
  next.revision = ledger.revision + 1;
  next.updatedAt = nowIso;
  return next;
}

/** Extract plain text from a kernel Message (used for deterministic observation). */
export function messageText(message: Message): string {
  if (typeof message.content === "string") return message.content;
  return normaliseContent(message)
    .filter((p) => p.type === "text")
    .map((p) => (p.type === "text" ? p.text : ""))
    .join("\n");
}

export interface ProgressLedgerTrackerOptions {
  sessionId: string;
  /** Explicit progress.json path. Defaults to `~/.dirgha/progress/<id>/progress.json`. */
  path?: string;
  seed?: ProgressLedgerSeed;
  /** Set false to keep the ledger in memory only. Default true. */
  persist?: boolean;
}

/**
 * Mutable ledger handle used by the agent loop. `open()` reloads an
 * existing progress.json (survives restart) or creates a fresh one.
 */
export class ProgressLedgerTracker {
  private constructor(
    private ledger: ProgressLedger,
    private readonly filePath: string | undefined,
  ) {}

  static async open(
    opts: ProgressLedgerTrackerOptions,
  ): Promise<ProgressLedgerTracker> {
    const persist = opts.persist !== false;
    const filePath = persist
      ? (opts.path ?? progressLedgerPath(opts.sessionId))
      : undefined;
    if (filePath) {
      const existing = await loadProgressLedger(filePath);
      if (existing) {
        if (existing.sessionId !== opts.sessionId) {
          throw new ProgressLedgerValidationError(
            `progress ledger sessionId mismatch: expected ${opts.sessionId}, got ${existing.sessionId}`,
          );
        }
        return new ProgressLedgerTracker(existing, filePath);
      }
    }
    const ledger = createProgressLedger(opts.sessionId, opts.seed);
    const tracker = new ProgressLedgerTracker(ledger, filePath);
    if (filePath) await saveProgressLedger(filePath, ledger);
    return tracker;
  }

  snapshot(): ProgressLedger {
    return JSON.parse(JSON.stringify(this.ledger)) as ProgressLedger;
  }

  get path(): string | undefined {
    return this.filePath;
  }

  async observeTurn(
    obs: TurnObservation,
    nowIso: string = new Date().toISOString(),
  ): Promise<ProgressLedger> {
    const next = applyTurnObservation(this.ledger, obs, nowIso);
    const changed = next.revision !== this.ledger.revision;
    this.ledger = next;
    if (changed && this.filePath) await saveProgressLedger(this.filePath, next);
    return this.snapshot();
  }

  async save(): Promise<void> {
    if (this.filePath) await saveProgressLedger(this.filePath, this.ledger);
  }
}
