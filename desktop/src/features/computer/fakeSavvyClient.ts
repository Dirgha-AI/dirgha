/**
 * In-memory Savvy client for desktop tests and offline panel demos.
 * Mirrors the core fake adapter (`src/savvy/fakeAdapter.ts`) without
 * touching a process, socket, or the real engine.
 */

import type {
  SavvyCapabilities,
  SavvyHealth,
  SavvyTarget,
  SavvyTaskClient,
  TaskApprovalRequest,
  TaskEvent,
  TaskEventKind,
  TaskPhase,
  TaskScreenshot,
  TaskSnapshot,
} from "./savvyClient";

const DEFAULT_CAPABILITIES: SavvyCapabilities = {
  engine: "savvy",
  version: "fake",
  dryRunDefault: true,
  taskControl: true,
  approvals: true,
  screenshots: true,
  surfaces: ["desktop", "browser", "terminal", "phone"],
};

export class FakeDesktopSavvyClient implements SavvyTaskClient {
  readonly calls: string[] = [];
  private readonly tasks = new Map<string, TaskSnapshot>();
  private readonly logs = new Map<string, TaskEvent[]>();
  private readonly shots = new Map<string, TaskScreenshot[]>();
  private healthState: SavvyHealth;
  private capabilitiesState: SavvyCapabilities;
  private sequence = 0;
  private eventSeq = 0;

  constructor(
    options: {
      health?: Partial<SavvyHealth>;
      capabilities?: Partial<SavvyCapabilities>;
    } = {},
  ) {
    this.healthState = {
      available: true,
      reason: null,
      engine: "savvy",
      version: "fake",
      ...options.health,
    };
    this.capabilitiesState = { ...DEFAULT_CAPABILITIES, ...options.capabilities };
  }

  setHealth(next: Partial<SavvyHealth>): void {
    this.healthState = { ...this.healthState, ...next };
  }

  private task(taskId: string): TaskSnapshot {
    const snapshot = this.tasks.get(taskId);
    if (!snapshot) throw new Error(`unknown task: ${taskId}`);
    return snapshot;
  }

  private appendEvent(
    taskId: string,
    kind: TaskEventKind,
    message: string,
    extras: { approval?: TaskApprovalRequest | null; level?: TaskEvent["level"] } = {},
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
    const list = this.logs.get(taskId) ?? [];
    list.push(event);
    this.logs.set(taskId, list);
    return event;
  }

  emitEvent(
    taskId: string,
    kind: TaskEventKind,
    message: string,
    level: TaskEvent["level"] = "info",
  ): TaskEvent {
    return this.appendEvent(taskId, kind, message, { level });
  }

  emitApprovalRequest(taskId: string, approval: TaskApprovalRequest): TaskEvent {
    const snapshot = this.task(taskId);
    this.tasks.set(taskId, { ...snapshot, phase: "waiting_approval" });
    return this.appendEvent(taskId, "approval_request", approval.summary, {
      approval,
      level: "warn",
    });
  }

  setPhase(taskId: string, phase: TaskPhase): void {
    this.tasks.set(taskId, { ...this.task(taskId), phase });
  }

  addScreenshot(taskId: string, shot: Omit<TaskScreenshot, "taskId">): void {
    const list = this.shots.get(taskId) ?? [];
    list.push({ ...shot, taskId });
    this.shots.set(taskId, list);
  }

  async health(): Promise<SavvyHealth> {
    this.calls.push("health");
    return { ...this.healthState };
  }

  async capabilities(): Promise<SavvyCapabilities> {
    this.calls.push("capabilities");
    if (!this.healthState.available) {
      throw new Error(this.healthState.reason ?? "Savvy engine is unavailable");
    }
    return { ...this.capabilitiesState };
  }

  async startTask(input: {
    intent: string;
    target?: SavvyTarget;
    taskId?: string;
  }): Promise<TaskSnapshot> {
    this.calls.push("startTask");
    if (!this.healthState.available) {
      throw new Error(this.healthState.reason ?? "Savvy engine is unavailable");
    }
    this.sequence += 1;
    const taskId = input.taskId ?? `desktop-task-${this.sequence}`;
    const snapshot: TaskSnapshot = {
      taskId,
      phase: "running",
      intent: input.intent,
      target: input.target ?? "desktop",
      currentStep: null,
      detail: null,
      updatedAt: null,
    };
    this.tasks.set(taskId, snapshot);
    this.logs.set(taskId, []);
    this.shots.set(taskId, []);
    this.appendEvent(taskId, "status", `started ${snapshot.target} task`);
    return { ...snapshot };
  }

  async pause(taskId: string): Promise<TaskSnapshot> {
    this.calls.push("pause");
    const next = { ...this.task(taskId), phase: "paused" as const };
    this.tasks.set(taskId, next);
    this.appendEvent(taskId, "status", "paused");
    return { ...next };
  }

  async stop(taskId: string): Promise<TaskSnapshot> {
    this.calls.push("stop");
    const next = { ...this.task(taskId), phase: "stopped" as const };
    this.tasks.set(taskId, next);
    this.appendEvent(taskId, "status", "stopped");
    return { ...next };
  }

  async inject(input: { taskId: string; text: string }): Promise<TaskSnapshot> {
    this.calls.push("inject");
    const snapshot = this.task(input.taskId);
    this.appendEvent(input.taskId, "action", `injected: ${input.text}`);
    return { ...snapshot };
  }

  async respond(input: {
    taskId: string;
    approvalId: string;
    decision: "approve" | "deny";
  }): Promise<TaskSnapshot> {
    this.calls.push("respond");
    const snapshot = this.task(input.taskId);
    const next: TaskSnapshot = {
      ...snapshot,
      phase: input.decision === "approve" ? "running" : "paused",
    };
    this.tasks.set(input.taskId, next);
    this.appendEvent(
      input.taskId,
      "status",
      `${input.decision === "approve" ? "approved" : "denied"} ${input.approvalId}`,
    );
    return { ...next };
  }

  async status(taskId: string): Promise<TaskSnapshot> {
    this.calls.push("status");
    return { ...this.task(taskId) };
  }

  async events(taskId: string, options: { after?: number } = {}): Promise<TaskEvent[]> {
    this.calls.push("events");
    this.task(taskId);
    const after = options.after ?? -Infinity;
    return (this.logs.get(taskId) ?? [])
      .filter((event) => event.seq > after)
      .map((event) => ({ ...event }));
  }

  async screenshots(taskId: string): Promise<TaskScreenshot[]> {
    this.calls.push("screenshots");
    this.task(taskId);
    return (this.shots.get(taskId) ?? []).map((shot) => ({
      ...shot,
      data: new Uint8Array(shot.data),
    }));
  }
}
