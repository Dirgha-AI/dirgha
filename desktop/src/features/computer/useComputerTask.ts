import { useCallback, useEffect, useRef, useState } from "react";

import { bytesToBase64 } from "../browser/browserBridge";
import type {
  SavvyCapabilities,
  SavvyHealth,
  SavvyTarget,
  SavvyTaskClient,
  TaskApprovalRequest,
  TaskEvent,
  TaskPhase,
  TaskSnapshot,
} from "./savvyClient";
import { messageOf } from "./savvyClient";
import { redactSensitiveText } from "./redact";

export const COMPUTER_EVENT_LIMIT = 200;

export interface ComputerArtifact {
  id: string;
  mediaType: "image/png" | "image/jpeg";
  base64: string;
  width: number;
  height: number;
  bytes: number;
  capturedAt: string | null;
}

export interface PendingApproval extends TaskApprovalRequest {
  seq: number;
}

export interface ComputerTaskController {
  health: SavvyHealth | null;
  capabilities: SavvyCapabilities | null;
  unavailableReason: string | null;
  task: TaskSnapshot | null;
  phase: TaskPhase | "idle";
  intent: string;
  target: SavvyTarget;
  events: TaskEvent[];
  pendingApprovals: PendingApproval[];
  artifacts: ComputerArtifact[];
  error: string | null;
  busy: boolean;
  setIntent(value: string): void;
  setTarget(value: SavvyTarget): void;
  refresh(): Promise<void>;
  start(): Promise<void>;
  stop(): Promise<void>;
  takeOver(): Promise<void>;
  respond(approvalId: string, decision: "approve" | "deny"): Promise<void>;
  capture(): Promise<void>;
}

/**
 * Drives one desktop computer-use task over a Savvy client.
 *
 * `client` is null when the desktop has no Savvy bridge attached: the hook
 * then reports an honest unavailable state and every action is disabled.
 * Event and screenshot sync is explicit (after each action or Refresh), so
 * tests never depend on timers and the panel never polls in the background.
 */
export function useComputerTask(client: SavvyTaskClient | null): ComputerTaskController {
  const [health, setHealth] = useState<SavvyHealth | null>(null);
  const [capabilities, setCapabilities] = useState<SavvyCapabilities | null>(null);
  const [task, setTask] = useState<TaskSnapshot | null>(null);
  const [intent, setIntent] = useState("");
  const [target, setTarget] = useState<SavvyTarget>("desktop");
  const [events, setEvents] = useState<TaskEvent[]>([]);
  const [artifacts, setArtifacts] = useState<ComputerArtifact[]>([]);
  const [resolved, setResolved] = useState<ReadonlySet<string>>(new Set());
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const taskRef = useRef<TaskSnapshot | null>(null);

  const setTaskBoth = useCallback((next: TaskSnapshot | null) => {
    taskRef.current = next;
    setTask(next);
  }, []);

  const refresh = useCallback(async () => {
    if (!client) return;
    try {
      const nextHealth = await client.health();
      setHealth(nextHealth);
      if (!nextHealth.available) {
        setCapabilities(null);
        return;
      }
      setCapabilities(await client.capabilities());
      const current = taskRef.current;
      if (!current) return;
      const snapshot = await client.status(current.taskId);
      setTaskBoth(snapshot);
      const rawEvents = await client.events(snapshot.taskId);
      setEvents(
        rawEvents.slice(-COMPUTER_EVENT_LIMIT).map((event) => ({
          ...event,
          message: redactSensitiveText(event.message),
          approval: event.approval
            ? {
                ...event.approval,
                action: redactSensitiveText(event.approval.action),
                summary: redactSensitiveText(event.approval.summary),
              }
            : null,
        })),
      );
      const shots = await client.screenshots(snapshot.taskId);
      setArtifacts(
        shots.map((shot) => ({
          id: shot.id,
          mediaType: shot.mediaType,
          base64: bytesToBase64(shot.data),
          width: shot.width,
          height: shot.height,
          bytes: shot.data.byteLength,
          capturedAt: shot.capturedAt,
        })),
      );
    } catch (cause) {
      setError(messageOf(cause));
    }
  }, [client, setTaskBoth]);

  useEffect(() => {
    if (!client) {
      setHealth({
        available: false,
        reason: "No Dirgha Computer Use bridge is attached to the desktop",
        engine: null,
        version: null,
      });
      return;
    }
    void refresh();
  }, [client, refresh]);

  const guard = useCallback(async (action: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await action();
    } catch (cause) {
      setError(messageOf(cause));
    } finally {
      setBusy(false);
    }
  }, []);

  const start = useCallback(async () => {
    if (!client) return;
    await guard(async () => {
      const trimmed = intent.trim();
      if (!trimmed) {
        setError("Enter a task intent first.");
        return;
      }
      const snapshot = await client.startTask({ intent: trimmed, target });
      setTaskBoth(snapshot);
      setEvents([]);
      setArtifacts([]);
      setResolved(new Set());
      await refresh();
    });
  }, [client, guard, intent, refresh, setTaskBoth, target]);

  const stop = useCallback(async () => {
    if (!client || !taskRef.current) return;
    await guard(async () => {
      const snapshot = await client.stop(taskRef.current!.taskId);
      setTaskBoth(snapshot);
      await refresh();
    });
  }, [client, guard, refresh, setTaskBoth]);

  const takeOver = useCallback(async () => {
    if (!client || !taskRef.current) return;
    await guard(async () => {
      const snapshot = await client.pause(taskRef.current!.taskId);
      setTaskBoth(snapshot);
      await refresh();
    });
  }, [client, guard, refresh, setTaskBoth]);

  const respond = useCallback(
    async (approvalId: string, decision: "approve" | "deny") => {
      if (!client || !taskRef.current) return;
      await guard(async () => {
        const snapshot = await client.respond({
          taskId: taskRef.current!.taskId,
          approvalId,
          decision,
        });
        setTaskBoth(snapshot);
        setResolved((previous) => new Set(previous).add(approvalId));
        await refresh();
      });
    },
    [client, guard, refresh, setTaskBoth],
  );

  const capture = useCallback(async () => {
    if (!client) return;
    await guard(async () => {
      await refresh();
    });
  }, [client, guard, refresh]);

  const pendingApprovals: PendingApproval[] = events
    .filter(
      (event) =>
        event.kind === "approval_request" &&
        event.approval !== null &&
        !resolved.has(event.approval.id),
    )
    .map((event) => ({ ...event.approval!, seq: event.seq }));

  const unavailableReason = !client
    ? "No Dirgha Computer Use bridge is attached to the desktop"
    : health && !health.available
      ? health.reason ?? "Dirgha Computer Use engine is unavailable"
      : null;

  return {
    health,
    capabilities,
    unavailableReason,
    task,
    phase: task?.phase ?? "idle",
    intent,
    target,
    events,
    pendingApprovals,
    artifacts,
    error,
    busy,
    setIntent,
    setTarget,
    refresh,
    start,
    stop,
    takeOver,
    respond,
    capture,
  };
}
