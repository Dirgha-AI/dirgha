/**
 * `/computer` — REPL window onto the Savvy computer-use bridge.
 *
 * Read-only verbs run directly: `status`, `events`, `screenshot`.
 * Mutating verbs (`start`, `inject`, approving a request) go through the
 * session's approval bus (the same prompt every other tool uses). When no
 * bus is available the command refuses honestly instead of auto-approving.
 */

import type { ApprovalBus } from "../../kernel/types.js";
import {
  SavvyBridgeError,
  assertIdentifier,
  assertText,
  createApprovedSavvyClient,
  createSavvyClient,
  errorReason,
  type SavvyTaskClient,
} from "../../savvy/bridge.js";
import type { SlashHandler } from "../slash.js";
import type { SlashCommand } from "./types.js";

const HELP = [
  "Computer use (Savvy bridge):",
  "  /computer status [taskId]      Engine health/capabilities, or one task",
  "  /computer start <intent...>    Start a task (asks for approval)",
  "  /computer pause <taskId>       Pause the running task",
  "  /computer stop <taskId>        Stop the task",
  "  /computer inject <taskId> <text...>   Add guidance (asks for approval)",
  "  /computer respond <taskId> <approvalId> <approve|deny>",
  "  /computer events [taskId]      Redacted event log",
  "  /computer screenshot <taskId>  List captured screenshots",
].join("\n");

const MUTATING = new Set(["start", "inject", "respond"]);

/** Fails closed when nothing can ask the user for a decision. */
function denyingBus(): ApprovalBus {
  return {
    requiresApproval: () => true,
    canPrompt: () => false,
    async request() {
      return "deny";
    },
  };
}

export function createComputerSlashHandler(
  resolveClient: () => SavvyTaskClient = () => createSavvyClient(),
): SlashHandler {
  return async (args, ctx) => {
    const [verb, ...rest] = args;
    if (!verb || verb === "help") return HELP;

    const busFromCtx = ctx.getApprovalBus?.();
    const approvalBus = busFromCtx ?? denyingBus();
    const client = createApprovedSavvyClient(resolveClient(), { approvalBus });

    const refuseUnattended = (): string | null => {
      if (busFromCtx) return null;
      if (!MUTATING.has(verb)) return null;
      if (verb === "respond" && rest[2] === "deny") return null;
      return "approval is required, but no approval prompt is attached to this session; use `dirgha computer <verb>`";
    };

    try {
      switch (verb) {
        case "status": {
          if (rest[0]) {
            const snapshot = await client.status(assertIdentifier(rest[0], "taskId"));
            return [
              `task ${snapshot.taskId} · ${snapshot.phase}`,
              `  intent: ${snapshot.intent || "(none)"}`,
              snapshot.currentStep ? `  step: ${snapshot.currentStep}` : null,
            ]
              .filter(Boolean)
              .join("\n");
          }
          const health = await client.health();
          if (!health.available) {
            return `Savvy engine unavailable: ${health.reason ?? "unknown reason"}`;
          }
          const capabilities = await client.capabilities();
          return [
            "Savvy engine available",
            `  task control: ${capabilities.taskControl ? "yes" : "no"}`,
            `  screenshots: ${capabilities.screenshots ? "yes" : "no"}`,
            `  surfaces: ${capabilities.surfaces.join(", ") || "(none)"}`,
          ].join("\n");
        }
        case "start": {
          const refuse = refuseUnattended();
          if (refuse) return refuse;
          const intent = assertText(rest.join(" "), "intent");
          const snapshot = await client.startTask({ intent });
          return `started task ${snapshot.taskId} (${snapshot.phase})`;
        }
        case "pause": {
          const snapshot = await client.pause(assertIdentifier(rest[0] ?? "", "taskId"));
          return `paused task ${snapshot.taskId}`;
        }
        case "stop": {
          const snapshot = await client.stop(assertIdentifier(rest[0] ?? "", "taskId"));
          return `stopped task ${snapshot.taskId}`;
        }
        case "inject": {
          const refuse = refuseUnattended();
          if (refuse) return refuse;
          const taskId = assertIdentifier(rest[0] ?? "", "taskId");
          const snapshot = await client.inject({
            taskId,
            text: assertText(rest.slice(1).join(" "), "text"),
          });
          return `injected guidance into ${snapshot.taskId}`;
        }
        case "respond": {
          const [taskId, approvalId, decisionRaw] = rest;
          if (decisionRaw !== "approve" && decisionRaw !== "deny") {
            return "usage: /computer respond <taskId> <approvalId> <approve|deny>";
          }
          const refuse = refuseUnattended();
          if (refuse) return refuse;
          const snapshot = await client.respond({
            taskId: assertIdentifier(taskId ?? "", "taskId"),
            approvalId: assertIdentifier(approvalId ?? "", "approvalId"),
            decision: decisionRaw,
          });
          return `task ${snapshot.taskId} is ${snapshot.phase}`;
        }
        case "events": {
          const taskId = assertIdentifier(rest[0] ?? "", "taskId");
          const events = await client.events(taskId);
          if (events.length === 0) return "(no events)";
          return events
            .map((event) => `#${event.seq} ${event.level} ${event.kind}: ${event.message}`)
            .join("\n");
        }
        case "screenshot": {
          const taskId = assertIdentifier(rest[0] ?? "", "taskId");
          const shots = await client.screenshots(taskId);
          if (shots.length === 0) return "(no screenshots)";
          return shots
            .map(
              (shot) =>
                `${shot.id} ${shot.width}×${shot.height} ${shot.data.byteLength} B`,
            )
            .join("\n");
        }
        default:
          return `Unknown /computer verb: ${verb}\n${HELP}`;
      }
    } catch (error) {
      const reason = errorReason(error);
      if (error instanceof SavvyBridgeError && error.code === "approval_denied") {
        return "denied: the action was not approved";
      }
      return `[computer] ${reason}`;
    }
  };
}

export const computerSlashHandler: SlashHandler = createComputerSlashHandler();

export const computerSlashCommand: SlashCommand = {
  name: "computer",
  description: "Drive Savvy computer-use tasks: /computer status | start | pause | stop | inject | respond | events | screenshot",
  execute: computerSlashHandler,
};
