/**
 * Desktop Savvy task client over the app-server `savvy/task` RPC.
 *
 * The app-server drives the installed Savvy CLI (`savvy run` or the
 * `savvy task` verbs) and returns camelCase results shaped like the
 * `SavvyTaskClient` contract. Results cross the RPC as `SavvyTaskResult`
 * (`[k: string]: unknown`), so every field is validated here before it reaches
 * the panel; a malformed reply throws instead of rendering partial task state.
 */

import type { SavvyTaskParams } from "../../generated/app-server";
import type { ClientRuntime } from "../../rpc/contracts";
import type {
  SavvyCapabilities,
  SavvyHealth,
  SavvyTarget,
  SavvyTaskClient,
  TaskApprovalRequest,
  TaskEvent,
  TaskEventKind,
  TaskEventLevel,
  TaskPhase,
  TaskScreenshot,
  TaskSnapshot,
} from "./savvyClient";

const TARGETS: readonly SavvyTarget[] = ["desktop", "browser", "terminal", "phone"];
const PHASES: readonly TaskPhase[] = [
  "running",
  "paused",
  "waiting_approval",
  "stopped",
  "completed",
  "failed",
];
const EVENT_KINDS: readonly TaskEventKind[] = [
  "status",
  "action",
  "observation",
  "approval_request",
  "error",
  "log",
];
const EVENT_LEVELS: readonly TaskEventLevel[] = ["debug", "info", "warn", "error"];
const MEDIA_TYPES = ["image/png", "image/jpeg"] as const;

function record(value: unknown, what: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`savvy/task: ${what} was not a JSON object`);
  }
  return value as Record<string, unknown>;
}

function text(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function oneOf<T extends string>(
  value: unknown,
  allowed: readonly T[],
  what: string,
): T {
  if (typeof value === "string" && (allowed as readonly string[]).includes(value)) {
    return value as T;
  }
  throw new Error(`savvy/task: unexpected ${what} ${JSON.stringify(value)}`);
}

function snapshotOf(value: unknown): TaskSnapshot {
  const raw = record(value, "task snapshot");
  const taskId = text(raw.taskId);
  if (!taskId) throw new Error("savvy/task: task snapshot is missing taskId");
  return {
    taskId,
    phase: oneOf(raw.phase, PHASES, "phase"),
    intent: text(raw.intent) ?? "",
    target:
      raw.target === null || raw.target === undefined
        ? null
        : oneOf(raw.target, TARGETS, "target"),
    currentStep: text(raw.currentStep),
    detail: text(raw.detail),
    updatedAt: text(raw.updatedAt),
  };
}

function approvalOf(value: unknown): TaskApprovalRequest | null {
  if (value === null || value === undefined) return null;
  const raw = record(value, "approval");
  return {
    id: text(raw.id) ?? "",
    action: text(raw.action) ?? "",
    risk: text(raw.risk) ?? "unknown",
    summary: text(raw.summary) ?? "",
  };
}

function eventOf(value: unknown): TaskEvent {
  const raw = record(value, "task event");
  if (typeof raw.seq !== "number" || !Number.isFinite(raw.seq)) {
    throw new Error("savvy/task: task event is missing numeric seq");
  }
  return {
    seq: raw.seq,
    taskId: text(raw.taskId) ?? "",
    kind: oneOf(raw.kind, EVENT_KINDS, "event kind"),
    level: oneOf(raw.level, EVENT_LEVELS, "event level"),
    message: text(raw.message) ?? "",
    at: text(raw.at),
    approval: approvalOf(raw.approval),
  };
}

function screenshotOf(value: unknown): TaskScreenshot {
  const raw = record(value, "screenshot");
  const id = text(raw.id);
  if (!id) throw new Error("savvy/task: screenshot is missing id");
  return {
    id,
    taskId: text(raw.taskId) ?? "",
    mediaType: oneOf(raw.mediaType, MEDIA_TYPES, "screenshot mediaType"),
    // The RPC carries artifact metadata only: the capture bytes stay in the
    // Savvy artifact store, so the panel renders the metadata until a byte
    // fetch exists.
    data: new Uint8Array(0),
    width: 0,
    height: 0,
    capturedAt: text(raw.capturedAt),
  };
}

export function createRuntimeSavvyTaskClient(
  runtime: Pick<ClientRuntime, "request">,
): SavvyTaskClient {
  const call = (params: SavvyTaskParams) => runtime.request("savvy/task", params);
  return {
    async health(): Promise<SavvyHealth> {
      const raw = record(await call({ op: "health" }), "health");
      if (typeof raw.available !== "boolean") {
        throw new Error("savvy/task: health reply has no boolean available");
      }
      return {
        available: raw.available,
        reason: text(raw.reason),
        engine: text(raw.engine),
        version: text(raw.version),
      };
    },
    async capabilities(): Promise<SavvyCapabilities> {
      const raw = record(await call({ op: "capabilities" }), "capabilities");
      const surfaces = Array.isArray(raw.surfaces)
        ? raw.surfaces.filter((surface): surface is SavvyTarget =>
            typeof surface === "string" && (TARGETS as readonly string[]).includes(surface),
          )
        : [];
      return {
        engine: text(raw.engine) ?? "savvy",
        version: text(raw.version),
        dryRunDefault: raw.dryRunDefault === true,
        taskControl: raw.taskControl === true,
        approvals: raw.approvals === true,
        screenshots: raw.screenshots === true,
        surfaces,
      };
    },
    async startTask(input): Promise<TaskSnapshot> {
      const params: SavvyTaskParams = { op: "start", intent: input.intent };
      if (input.target) params.target = input.target;
      if (input.taskId) params.taskId = input.taskId;
      return snapshotOf(await call(params));
    },
    async pause(taskId: string): Promise<TaskSnapshot> {
      return snapshotOf(await call({ op: "pause", taskId }));
    },
    async stop(taskId: string): Promise<TaskSnapshot> {
      return snapshotOf(await call({ op: "stop", taskId }));
    },
    async inject(input): Promise<TaskSnapshot> {
      return snapshotOf(await call({ op: "inject", taskId: input.taskId, text: input.text }));
    },
    async respond(input): Promise<TaskSnapshot> {
      return snapshotOf(
        await call({
          op: "respond",
          taskId: input.taskId,
          approvalId: input.approvalId,
          decision: input.decision,
        }),
      );
    },
    async status(taskId: string): Promise<TaskSnapshot> {
      return snapshotOf(await call({ op: "status", taskId }));
    },
    async events(taskId: string, options): Promise<TaskEvent[]> {
      const params: SavvyTaskParams = { op: "events", taskId };
      if (options?.after !== undefined) params.after = options.after;
      const raw = record(await call(params), "events");
      if (!Array.isArray(raw.events)) {
        throw new Error("savvy/task: events reply has no events array");
      }
      return raw.events.map(eventOf);
    },
    async screenshots(taskId: string): Promise<TaskScreenshot[]> {
      const raw = record(await call({ op: "screenshots", taskId }), "screenshots");
      if (!Array.isArray(raw.screenshots)) {
        throw new Error("savvy/task: screenshots reply has no screenshots array");
      }
      return raw.screenshots.map(screenshotOf);
    },
  };
}
