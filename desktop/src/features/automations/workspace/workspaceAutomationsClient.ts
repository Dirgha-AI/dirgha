/**
 * The transport seam for the workspace automations view.
 *
 * `WorkspaceAutomationsClient` is the whole surface the panel needs; the
 * panel never imports an HTTP client, so tests inject a stateful fake and the
 * shipped app injects the adapter below.
 *
 * Contract: mirrors `packages/control-plane/src/automations/routes.ts`.
 *
 *   list    GET    /api/v1/workspaces/:wid/automations
 *   create  POST   /api/v1/workspaces/:wid/automations
 *   update  PATCH  /api/v1/workspaces/:wid/automations/:aid
 *   remove  DELETE /api/v1/workspaces/:wid/automations/:aid
 *   runNow  POST   /api/v1/workspaces/:wid/automations/:aid/run
 *
 * Fail-closed rules, all enforced below or in `ControlPlaneClient`:
 *  - a response without the promised shape raises `ControlPlaneError`
 *    (`invalid_response`) instead of returning a half-known row;
 *  - a failed request rejects, and the panel keeps the last good list and
 *    states the server's message;
 *  - no call is made without a configured workspace and connection, and the
 *    renderer never executes an automation — `runNow` only queues a run.
 */

import type { ControlPlaneClient } from "../../controlplane/controlPlaneClient";
import type {
  AutomationDto,
  AutomationRunDto,
  CreateAutomationRequest,
  UpdateAutomationRequest,
} from "../../controlplane/controlPlaneContract";

export interface WorkspaceAutomationsClient {
  list(workspaceId: string): Promise<AutomationDto[]>;
  create(workspaceId: string, body: CreateAutomationRequest): Promise<AutomationDto>;
  update(
    workspaceId: string,
    automationId: string,
    patch: UpdateAutomationRequest,
  ): Promise<AutomationDto>;
  remove(workspaceId: string, automationId: string): Promise<void>;
  runNow(workspaceId: string, automationId: string): Promise<AutomationRunDto>;
}

/** Adapt the shared control-plane HTTP client to the panel's seam. */
export function controlPlaneAutomationsClient(
  client: Pick<
    ControlPlaneClient,
    | "listAutomations"
    | "createAutomation"
    | "updateAutomation"
    | "deleteAutomation"
    | "runAutomation"
  >,
): WorkspaceAutomationsClient {
  return {
    async list(workspaceId) {
      const result = await client.listAutomations(workspaceId);
      return result.automations;
    },
    async create(workspaceId, body) {
      const result = await client.createAutomation(workspaceId, body);
      return result.automation;
    },
    async update(workspaceId, automationId, patch) {
      return client.updateAutomation(workspaceId, automationId, patch);
    },
    async remove(workspaceId, automationId) {
      await client.deleteAutomation(workspaceId, automationId);
    },
    async runNow(workspaceId, automationId) {
      return client.runAutomation(workspaceId, automationId);
    },
  };
}
