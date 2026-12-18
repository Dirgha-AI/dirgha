/**
 * Avatars Wave 2: bind automations (routines) to an Avatar.
 *
 * Covers the `avatarId` field on the automation DTO end to end over real HTTP:
 * create with and without a binding, read back on detail and list, PATCH
 * rebind and clear, workspace-scoped validation, and RBAC/CSRF enforcement.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { api, startTestServer, type TestServer } from "./support.ts";
import { addMemberOrFail, createWorkspace, registerUser, type AuthSession } from "./auth-helpers.ts";

interface AvatarDto {
  id: string;
  workspaceId: string;
  name: string;
  role: string;
  model: string;
}

interface AutomationDto {
  id: string;
  workspaceId: string;
  name: string;
  prompt: string;
  triggerType: string;
  schedule: string | null;
  timezone: string | null;
  enabled: boolean;
  avatarId: string | null;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  lastRunAt: string | null;
  nextRunAt: string | null;
}

interface Fixture {
  server: TestServer;
  owner: AuthSession;
  workspaceId: string;
}

async function fixture(): Promise<Fixture> {
  const server = await startTestServer();
  const owner = await registerUser(server, "owner@example.com");
  const workspace = await createWorkspace(server, owner, "Avatar Automations");
  return { server, owner, workspaceId: workspace.id };
}

async function createAvatar(
  server: TestServer,
  workspaceId: string,
  session: AuthSession,
  overrides: Record<string, unknown> = {},
): Promise<AvatarDto> {
  const created = await api<{ avatar: AvatarDto }>(
    server.baseUrl,
    "POST",
    `/api/v1/workspaces/${workspaceId}/avatars`,
    {
      body: {
        name: "Routine Reviewer",
        role: "reviewer",
        instructions: "Review queued work every morning.",
        model: "stub-model",
        ...overrides,
      },
      cookie: session.cookie,
      csrf: session.csrfToken,
    },
  );
  assert.equal(created.status, 201, `create avatar returned ${created.status}: ${JSON.stringify(created.body)}`);
  return created.body.avatar;
}

async function createAutomation(
  server: TestServer,
  workspaceId: string,
  session: AuthSession,
  body: Record<string, unknown> = {},
): Promise<AutomationDto> {
  const created = await api<{ automation: AutomationDto }>(
    server.baseUrl,
    "POST",
    `/api/v1/workspaces/${workspaceId}/automations`,
    {
      body: {
        name: "Morning routine",
        prompt: "Summarise open work",
        triggerType: "interval",
        schedule: "60",
        ...body,
      },
      cookie: session.cookie,
      csrf: session.csrfToken,
    },
  );
  assert.equal(
    created.status,
    201,
    `create automation returned ${created.status}: ${JSON.stringify(created.body)}`,
  );
  return created.body.automation;
}

function avatarIdColumn(server: TestServer, automationId: string): string | null | undefined {
  const row = server.repo.db
    .prepare("SELECT avatar_id FROM automations WHERE id = ?")
    .get(automationId) as { avatar_id?: string | null } | undefined;
  return row?.avatar_id;
}

describe("avatar automation binding", () => {
  it("creates an automation bound to an Avatar and keeps avatarId on detail and list", async () => {
    const fx = await fixture();
    try {
      const agent = await createAvatar(fx.server, fx.workspaceId, fx.owner, { name: "Morning Agent" });
      const bound = await createAutomation(fx.server, fx.workspaceId, fx.owner, { avatarId: agent.id });
      assert.equal(bound.avatarId, agent.id);
      assert.ok("avatarId" in bound, "DTO always carries avatarId");
      assert.equal(avatarIdColumn(fx.server, bound.id), agent.id, "avatar_id is persisted in storage");

      const unbound = await createAutomation(fx.server, fx.workspaceId, fx.owner, { name: "Unbound routine" });
      assert.equal(unbound.avatarId, null, "omitting avatarId leaves the routine unbound");
      assert.ok("avatarId" in unbound, "DTO carries avatarId: null when unbound");
      assert.equal(avatarIdColumn(fx.server, unbound.id), null);

      const detail = await api<{ automation: AutomationDto }>(
        fx.server.baseUrl,
        "GET",
        `/api/v1/workspaces/${fx.workspaceId}/automations/${bound.id}`,
        { cookie: fx.owner.cookie },
      );
      assert.equal(detail.status, 200);
      assert.equal(detail.body.automation.avatarId, agent.id);

      const unboundDetail = await api<{ automation: AutomationDto }>(
        fx.server.baseUrl,
        "GET",
        `/api/v1/workspaces/${fx.workspaceId}/automations/${unbound.id}`,
        { cookie: fx.owner.cookie },
      );
      assert.equal(unboundDetail.status, 200);
      assert.equal(unboundDetail.body.automation.avatarId, null);

      const listed = await api<{ automations: AutomationDto[] }>(
        fx.server.baseUrl,
        "GET",
        `/api/v1/workspaces/${fx.workspaceId}/automations`,
        { cookie: fx.owner.cookie },
      );
      assert.equal(listed.status, 200);
      const listedBound = listed.body.automations.find((item) => item.id === bound.id);
      const listedUnbound = listed.body.automations.find((item) => item.id === unbound.id);
      assert.equal(listedBound?.avatarId, agent.id);
      assert.equal(listedUnbound?.avatarId, null);
      assert.ok(listed.body.automations.every((item) => "avatarId" in item));
    } finally {
      await fx.server.close();
    }
  });

  it("rebinds with PATCH, keeps the binding when omitted, and clears it with null", async () => {
    const fx = await fixture();
    try {
      const alpha = await createAvatar(fx.server, fx.workspaceId, fx.owner, { name: "Alpha" });
      const beta = await createAvatar(fx.server, fx.workspaceId, fx.owner, { name: "Beta" });
      const automation = await createAutomation(fx.server, fx.workspaceId, fx.owner, { avatarId: alpha.id });

      // A padded id is trimmed before it is validated and stored.
      const rebound = await api<{ automation: AutomationDto }>(
        fx.server.baseUrl,
        "PATCH",
        `/api/v1/workspaces/${fx.workspaceId}/automations/${automation.id}`,
        { body: { avatarId: `  ${beta.id}  ` }, cookie: fx.owner.cookie, csrf: fx.owner.csrfToken },
      );
      assert.equal(rebound.status, 200, JSON.stringify(rebound.body));
      assert.equal(rebound.body.automation.avatarId, beta.id);
      assert.equal(avatarIdColumn(fx.server, automation.id), beta.id);

      const renamed = await api<{ automation: AutomationDto }>(
        fx.server.baseUrl,
        "PATCH",
        `/api/v1/workspaces/${fx.workspaceId}/automations/${automation.id}`,
        { body: { name: "Renamed routine" }, cookie: fx.owner.cookie, csrf: fx.owner.csrfToken },
      );
      assert.equal(renamed.status, 200);
      assert.equal(renamed.body.automation.name, "Renamed routine");
      assert.equal(renamed.body.automation.avatarId, beta.id, "omitted avatarId keeps the current binding");

      const cleared = await api<{ automation: AutomationDto }>(
        fx.server.baseUrl,
        "PATCH",
        `/api/v1/workspaces/${fx.workspaceId}/automations/${automation.id}`,
        { body: { avatarId: null }, cookie: fx.owner.cookie, csrf: fx.owner.csrfToken },
      );
      assert.equal(cleared.status, 200);
      assert.equal(cleared.body.automation.avatarId, null);
      assert.equal(avatarIdColumn(fx.server, automation.id), null);

      const detail = await api<{ automation: AutomationDto }>(
        fx.server.baseUrl,
        "GET",
        `/api/v1/workspaces/${fx.workspaceId}/automations/${automation.id}`,
        { cookie: fx.owner.cookie },
      );
      assert.equal(detail.status, 200);
      assert.equal(detail.body.automation.avatarId, null);

      // An unbound routine can be bound later from null.
      const unbound = await createAutomation(fx.server, fx.workspaceId, fx.owner, { name: "Later bound" });
      assert.equal(unbound.avatarId, null);
      const boundLater = await api<{ automation: AutomationDto }>(
        fx.server.baseUrl,
        "PATCH",
        `/api/v1/workspaces/${fx.workspaceId}/automations/${unbound.id}`,
        { body: { avatarId: alpha.id }, cookie: fx.owner.cookie, csrf: fx.owner.csrfToken },
      );
      assert.equal(boundLater.status, 200);
      assert.equal(boundLater.body.automation.avatarId, alpha.id);
    } finally {
      await fx.server.close();
    }
  });

  it("rejects unknown, malformed and other-workspace avatarId with 400 on create and patch", async () => {
    const fx = await fixture();
    try {
      const otherWorkspace = await createWorkspace(fx.server, fx.owner, "Other Workspace");
      const foreign = await createAvatar(fx.server, otherWorkspace.id, fx.owner, { name: "Foreign Agent" });
      const unknownId = "avt_does_not_exist";

      for (const [label, avatarId] of [
        ["unknown", unknownId],
        ["other-workspace", foreign.id],
        ["blank", "   "],
        ["non-string", 42],
      ] as const) {
        const rejectedCreate = await api<{ error: { message: string } }>(
          fx.server.baseUrl,
          "POST",
          `/api/v1/workspaces/${fx.workspaceId}/automations`,
          {
            body: { name: `Bad ${label}`, prompt: "x", triggerType: "webhook", avatarId },
            cookie: fx.owner.cookie,
            csrf: fx.owner.csrfToken,
          },
        );
        assert.equal(
          rejectedCreate.status,
          400,
          `${label} avatarId on POST returned ${rejectedCreate.status}: ${JSON.stringify(rejectedCreate.body)}`,
        );
        assert.match(rejectedCreate.body.error.message, /avatarId/i);
        assert.match(rejectedCreate.body.error.message, /Avatar in this workspace/i);
      }

      const countRow = fx.server.repo.db
        .prepare("SELECT COUNT(*) AS total FROM automations WHERE workspace_id = ?")
        .get(fx.workspaceId) as { total?: number } | undefined;
      assert.equal(Number(countRow?.total ?? -1), 0, "rejected creates insert nothing");

      const automation = await createAutomation(fx.server, fx.workspaceId, fx.owner, { name: "Stays unbound" });
      for (const [label, avatarId] of [
        ["unknown", unknownId],
        ["other-workspace", foreign.id],
        ["blank", ""],
        ["non-string", { id: unknownId }],
      ] as const) {
        const rejectedPatch = await api<{ error: { message: string } }>(
          fx.server.baseUrl,
          "PATCH",
          `/api/v1/workspaces/${fx.workspaceId}/automations/${automation.id}`,
          { body: { avatarId }, cookie: fx.owner.cookie, csrf: fx.owner.csrfToken },
        );
        assert.equal(
          rejectedPatch.status,
          400,
          `${label} avatarId on PATCH returned ${rejectedPatch.status}: ${JSON.stringify(rejectedPatch.body)}`,
        );
        assert.match(rejectedPatch.body.error.message, /avatarId/i);
        assert.match(rejectedPatch.body.error.message, /Avatar in this workspace/i);
      }

      const detail = await api<{ automation: AutomationDto }>(
        fx.server.baseUrl,
        "GET",
        `/api/v1/workspaces/${fx.workspaceId}/automations/${automation.id}`,
        { cookie: fx.owner.cookie },
      );
      assert.equal(detail.status, 200);
      assert.equal(detail.body.automation.avatarId, null, "failed patches leave the binding unchanged");
    } finally {
      await fx.server.close();
    }
  });

  it("lets approvers bind routines, refuses viewers, and requires CSRF", async () => {
    const fx = await fixture();
    try {
      const viewer = await registerUser(fx.server, "viewer@example.com");
      await addMemberOrFail(fx.server, fx.owner, fx.workspaceId, viewer.user.email, "viewer");
      const approver = await registerUser(fx.server, "approver@example.com");
      await addMemberOrFail(fx.server, fx.owner, fx.workspaceId, approver.user.email, "approver");

      const alpha = await createAvatar(fx.server, fx.workspaceId, fx.owner, { name: "Alpha" });
      const beta = await createAvatar(fx.server, fx.workspaceId, fx.owner, { name: "Beta" });
      const existing = await createAutomation(fx.server, fx.workspaceId, fx.owner, { avatarId: alpha.id });

      const viewerCreate = await api(
        fx.server.baseUrl,
        "POST",
        `/api/v1/workspaces/${fx.workspaceId}/automations`,
        {
          body: { name: "Viewer routine", prompt: "x", triggerType: "webhook", avatarId: alpha.id },
          cookie: viewer.cookie,
          csrf: viewer.csrfToken,
        },
      );
      assert.equal(viewerCreate.status, 403);

      const viewerPatch = await api(
        fx.server.baseUrl,
        "PATCH",
        `/api/v1/workspaces/${fx.workspaceId}/automations/${existing.id}`,
        { body: { avatarId: beta.id }, cookie: viewer.cookie, csrf: viewer.csrfToken },
      );
      assert.equal(viewerPatch.status, 403);

      const stillAlpha = await api<{ automation: AutomationDto }>(
        fx.server.baseUrl,
        "GET",
        `/api/v1/workspaces/${fx.workspaceId}/automations/${existing.id}`,
        { cookie: fx.owner.cookie },
      );
      assert.equal(stillAlpha.status, 200);
      assert.equal(stillAlpha.body.automation.avatarId, alpha.id, "refused viewer patch changes nothing");

      const approverCreate = await createAutomation(fx.server, fx.workspaceId, approver, {
        name: "Approver routine",
        avatarId: alpha.id,
      });
      assert.equal(approverCreate.avatarId, alpha.id);
      assert.equal(approverCreate.createdBy, approver.user.id);

      const approverPatch = await api<{ automation: AutomationDto }>(
        fx.server.baseUrl,
        "PATCH",
        `/api/v1/workspaces/${fx.workspaceId}/automations/${approverCreate.id}`,
        { body: { avatarId: beta.id }, cookie: approver.cookie, csrf: approver.csrfToken },
      );
      assert.equal(approverPatch.status, 200, JSON.stringify(approverPatch.body));
      assert.equal(approverPatch.body.automation.avatarId, beta.id);

      const noCsrfCreate = await api(
        fx.server.baseUrl,
        "POST",
        `/api/v1/workspaces/${fx.workspaceId}/automations`,
        {
          body: { name: "No CSRF", prompt: "x", triggerType: "webhook", avatarId: alpha.id },
          cookie: fx.owner.cookie,
        },
      );
      assert.equal(noCsrfCreate.status, 403);

      const noCsrfPatch = await api(
        fx.server.baseUrl,
        "PATCH",
        `/api/v1/workspaces/${fx.workspaceId}/automations/${existing.id}`,
        { body: { avatarId: beta.id }, cookie: fx.owner.cookie },
      );
      assert.equal(noCsrfPatch.status, 403);

      const wrongCsrfPatch = await api(
        fx.server.baseUrl,
        "PATCH",
        `/api/v1/workspaces/${fx.workspaceId}/automations/${existing.id}`,
        { body: { avatarId: null }, cookie: fx.owner.cookie, csrf: "not-the-session-csrf-token" },
      );
      assert.equal(wrongCsrfPatch.status, 403);

      const unchanged = await api<{ automation: AutomationDto }>(
        fx.server.baseUrl,
        "GET",
        `/api/v1/workspaces/${fx.workspaceId}/automations/${existing.id}`,
        { cookie: fx.owner.cookie },
      );
      assert.equal(unchanged.status, 200);
      assert.equal(unchanged.body.automation.avatarId, alpha.id, "CSRF-refused patches change nothing");
    } finally {
      await fx.server.close();
    }
  });
});
