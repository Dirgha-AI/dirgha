/**
 * In-memory Savvy client for tests and offline surface demos.
 *
 * It implements the same contract as the process and HTTP adapters, keeps a
 * deterministic event log, and can be switched to an unavailable engine so
 * surfaces can be tested in their honest offline state. No engine runs and
 * no process or socket is touched.
 */

import {
  SavvyBridgeError,
  assertIdentifier,
  assertText,
  type InjectInput,
  type RespondInput,
  type SavvyCapabilities,
  type SavvyHealth,
  type SavvyTarget,
  type SavvyTaskClient,
  type StartTaskInput,
  type TaskApprovalRequest,
  type TaskEvent,
  type TaskEventKind,
  type TaskEventLevel,
  type TaskPhase,
  type TaskScreenshot,
  type TaskSnapshot,
} from "./contract.js";
import { redactTaskEvents } from "./redact.js";

export interface FakeSavvyOptions {
  health?: Partial<SavvyHealth>;
  capabilities?: Partial<SavvyCapabilities>;
}

const DEFAULT_CAPABILITIES: SavvyCapabilities = {
  engine: "savvy",
  version: "fake",
  dryRunDefault: true,
  taskControl: true,
  approvals: true,
  screenshots: true,
  surfaces: ["desktop", "browser", "terminal", "phone"],
};

export class FakeSavvyTaskClient implements SavvyTaskClient {
  readonly calls: string[] = [];
  private readonly tasks = new Map<string, TaskSnapshot>();
  private readonly logs = new Map<string, TaskEvent[]>();
  private readonly shots = new Map<string, TaskScreenshot[]>();
  private readonly healthState: SavvyHealth;
  private readonly capabilityState: SavvyCapabilities;
  private sequence = 0;
  private eventSeq = 0;

  constructor(options: FakeSavvyOptions = {}) {
    this.healthState = {
      available: true,
      reason: null,
      engine: "savvy",
      version: "fake",
      ...options.health,
    };
    this.capabilityState = { ...DEFAULT_CAPABILITIES, ...options.capabilities };
  }

  setHealth(next: Partial<SavvyHealth>): void {
    Object.assign(this.healthState, next);
  }

  private requireAvailable(): void {
    if (!this.healthState.available) {
      throw new SavvyBridgeError(
        "engine_unavailable",
        this.healthState.reason ?? "Savvy engine is unavailable",
      );
    }
  }

  private task(taskId: string): TaskSnapshot {
    const snapshot = this.tasks.get(taskId);
    if (!snapshot) {
      throw new SavvyBridgeError("not_found", `unknown task: ${taskId}`);
    }
    return snapshot;
  }

  private appendEvent(
    taskId: string,
    kind: TaskEventKind,
    message: string,
    extras: {
      level?: TaskEventLevel;
      approval?: TaskApprovalRequest | null;
    } = {},
  ): TaskEvent {
    this.eventSeq += 1;
    const event: TaskEvent = {
      seq: this.eventSeq,
      taskId,
      kind,
      level: extras.level ?? "info",
      message,
      at: null,
      approval: extras.approval ?? null,
    };
    const existing = this.logs.get(taskId) ?? [];
    existing.push(event);
    this.logs.set(taskId, existing);
    return event;
  }

  emitEvent(
    taskId: string,
    kind: TaskEventKind,
    message: string,
    level: TaskEventLevel = "info",
  ): TaskEvent {
    return this.appendEvent(taskId, kind, message, { level });
  }

  emitApprovalRequest(
    taskId: string,
    approval: TaskApprovalRequest,
  ): TaskEvent {
    const snapshot = this.task(taskId);
    this.tasks.set(taskId, { ...snapshot, phase: "waiting_approval" });
    return this.appendEvent(taskId, "approval_request", approval.summary, {
      level: "warn",
      approval,
    });
  }

  setPhase(taskId: string, phase: TaskPhase): void {
    const snapshot = this.task(taskId);
    this.tasks.set(taskId, { ...snapshot, phase });
  }

  addScreenshot(taskId: string, shot: Omit<TaskScreenshot, "taskId">): void {
    const existing = this.shots.get(taskId) ?? [];
    existing.push({ ...shot, taskId });
    this.shots.set(taskId, existing);
  }

  async health(): Promise<SavvyHealth> {
    this.calls.push("health");
    return { ...this.healthState };
  }

  async capabilities(): Promise<SavvyCapabilities> {
    this.calls.push("capabilities");
    if (!this.healthState.available) {
      throw new SavvyBridgeError(
        "engine_unavailable",
        this.healthState.reason ?? "Savvy engine is unavailable",
      );
    }
    return { ...this.capabilityState, surfaces: [...this.capabilityState.surfaces] };
  }

  async startTask(input: StartTaskInput): Promise<TaskSnapshot> {
    this.calls.push("startTask");
    this.requireAvailable();
    const intent = assertText(input.intent, "intent");
    this.sequence += 1;
    const taskId = input.taskId ?? `fake-task-${this.sequence}`;
    assertIdentifier(taskId, "taskId");
    const target: SavvyTarget | null = input.target ?? "desktop";
    const snapshot: TaskSnapshot = {
      taskId,
      phase: "running",
      intent,
      target,
      currentStep: null,
      detail: null,
      updatedAt: null,
    };
    this.tasks.set(taskId, snapshot);
    this.logs.set(taskId, []);
    this.shots.set(taskId, []);
    this.appendEvent(taskId, "status", `started ${target} task`);
    return { ...snapshot };
  }

  async pause(taskId: string): Promise<TaskSnapshot> {
    this.calls.push("pause");
    this.requireAvailable();
    const snapshot = this.task(assertIdentifier(taskId, "taskId"));
    const next: TaskSnapshot = { ...snapshot, phase: "paused" };
    this.tasks.set(taskId, next);
    this.appendEvent(taskId, "status", "paused");
    return { ...next };
  }

  async stop(taskId: string): Promise<TaskSnapshot> {
    this.calls.push("stop");
    this.requireAvailable();
    const snapshot = this.task(assertIdentifier(taskId, "taskId"));
    const next: TaskSnapshot = { ...snapshot, phase: "stopped" };
    this.tasks.set(taskId, next);
    this.appendEvent(taskId, "status", "stopped");
    return { ...next };
  }

  async inject(input: InjectInput): Promise<TaskSnapshot> {
    this.calls.push("inject");
    this.requireAvailable();
    const snapshot = this.task(assertIdentifier(input.taskId, "taskId"));
    const text = assertText(input.text, "text");
    this.appendEvent(input.taskId, "action", `injected: ${text}`);
    return { ...snapshot };
  }

  async respond(input: RespondInput): Promise<TaskSnapshot> {
    this.calls.push("respond");
    this.requireAvailable();
    const snapshot = this.task(assertIdentifier(input.taskId, "taskId"));
    const approvalId = assertIdentifier(input.approvalId, "approvalId");
    const event = (this.logs.get(input.taskId) ?? []).find(
      (item) => item.approval?.id === approvalId,
    );
    if (!event) {
      throw new SavvyBridgeError("not_found", `unknown approval request: ${approvalId}`);
    }
    const next: TaskSnapshot = {
      ...snapshot,
      phase: input.decision === "approve" ? "running" : "paused",
    };
    this.tasks.set(input.taskId, next);
    this.appendEvent(
      input.taskId,
      "status",
      input.decision === "approve" ? `approved ${approvalId}` : `denied ${approvalId}`,
    );
    return { ...next };
  }

  async status(taskId: string): Promise<TaskSnapshot> {
    this.calls.push("status");
    this.requireAvailable();
    return { ...this.task(assertIdentifier(taskId, "taskId")) };
  }

  async events(taskId: string, options: { after?: number; limit?: number } = {}): Promise<TaskEvent[]> {
    this.calls.push("events");
    this.requireAvailable();
    const id = assertIdentifier(taskId, "taskId");
    this.task(id);
    const after = options.after ?? -Infinity;
    let list = (this.logs.get(id) ?? []).filter((event) => event.seq > after);
    if (
      typeof options.limit === "number" &&
      Number.isFinite(options.limit) &&
      options.limit >= 0
    ) {
      list = list.slice(0, Math.trunc(options.limit));
    }
    return redactTaskEvents(list.map((event) => ({ ...event })));
  }

  async screenshots(taskId: string): Promise<TaskScreenshot[]> {
    this.calls.push("screenshots");
    this.requireAvailable();
    const id = assertIdentifier(taskId, "taskId");
    this.task(id);
    return (this.shots.get(id) ?? []).map((shot) => ({
      ...shot,
      data: new Uint8Array(shot.data),
    }));
  }
}

export function createFakeSavvyClient(options: FakeSavvyOptions = {}): FakeSavvyTaskClient {
  return new FakeSavvyTaskClient(options);
}
