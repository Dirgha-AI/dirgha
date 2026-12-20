/**
 * Desktop mirror of the core Savvy bridge contract (`src/savvy/contract.ts`).
 *
 * The desktop bundle compiles from `desktop/src` with its own tsconfig root,
 * so it cannot import the CLI source tree. This file keeps the same shape
 * as the core contract; the fake client in tests and the eventual app-server
 * RPC client both satisfy it.
 */

export type SavvyTarget = "desktop" | "browser" | "terminal" | "phone";

export type TaskPhase =
  | "running"
  | "paused"
  | "waiting_approval"
  | "stopped"
  | "completed"
  | "failed";

export interface TaskSnapshot {
  taskId: string;
  phase: TaskPhase;
  intent: string;
  target: SavvyTarget | null;
  currentStep: string | null;
  detail: string | null;
  updatedAt: string | null;
}

export type TaskEventKind =
  | "status"
  | "action"
  | "observation"
  | "approval_request"
  | "error"
  | "log";

export type TaskEventLevel = "debug" | "info" | "warn" | "error";

export interface TaskApprovalRequest {
  id: string;
  action: string;
  risk: string;
  summary: string;
}

export interface TaskEvent {
  seq: number;
  taskId: string;
  kind: TaskEventKind;
  level: TaskEventLevel;
  message: string;
  at: string | null;
  approval: TaskApprovalRequest | null;
}

export interface TaskScreenshot {
  id: string;
  taskId: string;
  mediaType: "image/png" | "image/jpeg";
  data: Uint8Array;
  width: number;
  height: number;
  capturedAt: string | null;
}

export interface SavvyCapabilities {
  engine: string;
  version: string | null;
  dryRunDefault: boolean;
  taskControl: boolean;
  approvals: boolean;
  screenshots: boolean;
  surfaces: readonly SavvyTarget[];
}

export interface SavvyHealth {
  available: boolean;
  reason: string | null;
  engine: string | null;
  version: string | null;
}

export interface SavvyTaskClient {
  health(): Promise<SavvyHealth>;
  capabilities(): Promise<SavvyCapabilities>;
  startTask(input: {
    intent: string;
    target?: SavvyTarget;
    taskId?: string;
  }): Promise<TaskSnapshot>;
  pause(taskId: string): Promise<TaskSnapshot>;
  stop(taskId: string): Promise<TaskSnapshot>;
  inject(input: { taskId: string; text: string }): Promise<TaskSnapshot>;
  respond(input: {
    taskId: string;
    approvalId: string;
    decision: "approve" | "deny";
  }): Promise<TaskSnapshot>;
  status(taskId: string): Promise<TaskSnapshot>;
  events(taskId: string, options?: { after?: number }): Promise<TaskEvent[]>;
  screenshots(taskId: string): Promise<TaskScreenshot[]>;
}

export function messageOf(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}
