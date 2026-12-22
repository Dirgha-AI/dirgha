/**
 * Approval gate over a Savvy task client.
 *
 * Mutating operations (starting a task, injecting guidance, approving an
 * engine action) go through the existing approval bus before dispatch.
 * Safety operations — pause, stop, and denying an engine request — never
 * prompt, because blocking an emergency stop on a prompt would be worse
 * than the action it prevents. When the bus denies, times out, or has no
 * subscriber, the operation fails closed with `approval_denied`.
 */

import type { ApprovalBus } from "../kernel/types.js";
import {
  SavvyBridgeError,
  type InjectInput,
  type RespondInput,
  type SavvyOperation,
  type SavvyTaskClient,
  type StartTaskInput,
} from "./contract.js";
import { redactText } from "./redact.js";

export interface ApprovedSavvyOptions {
  approvalBus: ApprovalBus;
  /** Injectable id prefix so tests stay deterministic. */
  idPrefix?: string;
}

interface ApprovalPlan {
  needsApproval: boolean;
  tool: string;
  summary: string;
}

function planFor(op: SavvyOperation, args: unknown[]): ApprovalPlan {
  switch (op) {
    case "startTask": {
      const input = args[0] as StartTaskInput;
      return {
        needsApproval: true,
        tool: "savvy_start_task",
        summary: `Start computer-use task (${input.target ?? "desktop"}): ${redactText(input.intent)}`,
      };
    }
    case "inject": {
      const input = args[0] as InjectInput;
      return {
        needsApproval: true,
        tool: "savvy_inject",
        summary: `Inject guidance into task ${input.taskId}: ${redactText(input.text)}`,
      };
    }
    case "respond": {
      const input = args[0] as RespondInput;
      return {
        needsApproval: input.decision === "approve",
        tool: "savvy_approve_action",
        summary: `Approve engine action ${input.approvalId} on task ${input.taskId}`,
      };
    }
    default:
      return { needsApproval: false, tool: `savvy_${op}`, summary: "" };
  }
}

function isApproved(response: string): boolean {
  return response === "approve" || response === "approve_once";
}

/**
 * Wrap a client so mutating operations require an affirmative approval
 * decision. Read-only and safety operations pass straight through.
 */
export function createApprovedSavvyClient(
  client: SavvyTaskClient,
  options: ApprovedSavvyOptions,
): SavvyTaskClient {
  const prefix = options.idPrefix ?? "savvy";
  let counter = 0;

  async function gate(op: SavvyOperation, args: unknown[]): Promise<void> {
    const plan = planFor(op, args);
    if (!plan.needsApproval) return;
    counter += 1;
    const response = await options.approvalBus.request({
      id: `${prefix}-${counter}`,
      tool: plan.tool,
      summary: plan.summary,
      // Bind the exact operation arguments: a quorum-backed prompt digests them.
      input: { args },
    });
    if (!isApproved(response)) {
      throw new SavvyBridgeError(
        "approval_denied",
        `approval denied for ${op} (${response})`,
      );
    }
  }

  return {
    health: () => client.health(),
    capabilities: () => client.capabilities(),
    async startTask(input) {
      await gate("startTask", [input]);
      return client.startTask(input);
    },
    async pause(taskId) {
      await gate("pause", [taskId]);
      return client.pause(taskId);
    },
    async stop(taskId) {
      await gate("stop", [taskId]);
      return client.stop(taskId);
    },
    async inject(input) {
      await gate("inject", [input]);
      return client.inject(input);
    },
    async respond(input) {
      await gate("respond", [input]);
      return client.respond(input);
    },
    async status(taskId) {
      await gate("status", [taskId]);
      return client.status(taskId);
    },
    async events(taskId, eventOptions) {
      await gate("events", [taskId, eventOptions]);
      return client.events(taskId, eventOptions);
    },
    async screenshots(taskId) {
      await gate("screenshots", [taskId]);
      return client.screenshots(taskId);
    },
  };
}
