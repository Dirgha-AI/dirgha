/**
 * Console settings over real HTTP.
 *
 * GET merges defaults underneath user preferences underneath the active
 * workspace; PATCH writes to either scope. Both were previously unexercised,
 * and the credential refusal the module documents is asserted here too.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { api, startTestServer, type ApiCallResult, type TestServer } from "./support.ts";
import { addMemberOrFail, createWorkspace, registerUser, type AuthSession } from "./auth-helpers.ts";

interface SettingsView {
  general: { workspaceName: string; defaultBranch: string; autoSave: boolean };
  appearance: { theme: string; fontSize: number; compactMode: boolean; showLineNumbers: boolean };
  policy: { approvalTimeoutSec: number; failClosed: boolean };
  settings: SettingsView;
  updatedAt: string;
}

interface Fixture {
  server: TestServer;
  owner: AuthSession;
  workspaceId: string;
}

async function fixture(): Promise<Fixture> {
  const server = await startTestServer();
  const owner = await registerUser(server, "owner@example.com");
  const workspace = await createWorkspace(server, owner, "Settings");
  return { server, owner, workspaceId: workspace.id };
}

function getSettings(fx: Fixture, session: AuthSession = fx.owner, query = ""): Promise<ApiCallResult<SettingsView>> {
  return api<SettingsView>(fx.server.baseUrl, "GET", `/api/v1/settings${query}`, { cookie: session.cookie });
}

function patchSettings(
  fx: Fixture,
  session: AuthSession,
  body: Record<string, unknown>,
): Promise<ApiCallResult<SettingsView>> {
  return api<SettingsView>(fx.server.baseUrl, "PATCH", "/api/v1/settings", {
    body,
    cookie: session.cookie,
    csrf: session.csrfToken,
  });
}

describe("settings: read", () => {
  it("returns the defaults under the settings alias", async () => {
    const fx = await fixture();
    const result = await getSettings(fx);

    assert.equal(result.status, 200, `GET settings returned ${result.status}: ${JSON.stringify(result.body)}`);
    assert.equal(result.body.appearance.theme, "parchment");
    assert.equal(result.body.appearance.fontSize, 13);
    assert.equal(result.body.general.defaultBranch, "main");
    assert.equal(result.body.policy.approvalTimeoutSec, 45);
    const topLevel = { ...(result.body as unknown as Record<string, unknown>) };
    delete topLevel.settings;
    delete topLevel.updatedAt;
    assert.deepEqual(result.body.settings, topLevel, "the settings alias mirrors every top-level section");
    assert.ok(Date.parse(result.body.updatedAt) > 0, "updatedAt is a real timestamp");

    await fx.server.close();
  });

  it("requires a session", async () => {
    const fx = await fixture();
    const anonymous = await api(fx.server.baseUrl, "GET", "/api/v1/settings");
    assert.equal(anonymous.status, 401);

    await fx.server.close();
  });

  it("refuses a workspace the caller is not in", async () => {
    const fx = await fixture();
    const outsider = await registerUser(fx.server, "outsider@example.com");
    const refused = await getSettings(fx, outsider, `?workspaceId=${fx.workspaceId}`);
    assert.equal(refused.status, 403);

    await fx.server.close();
  });
});

describe("settings: write", () => {
  it("persists a user preference and returns the merged view", async () => {
    const fx = await fixture();
    const patched = await patchSettings(fx, fx.owner, { appearance: { theme: "slate", fontSize: 16 } });
    assert.equal(patched.status, 200, `PATCH returned ${patched.status}: ${JSON.stringify(patched.body)}`);
    assert.equal(patched.body.appearance.theme, "slate");
    assert.equal(patched.body.appearance.fontSize, 16);
    assert.equal(patched.body.appearance.compactMode, false, "untouched fields keep their default");

    const reread = await getSettings(fx);
    assert.equal(reread.body.appearance.theme, "slate");
    assert.equal(reread.body.appearance.fontSize, 16);

    await fx.server.close();
  });

  it("layers a workspace override above the user preference", async () => {
    const fx = await fixture();
    await patchSettings(fx, fx.owner, { general: { workspaceName: "User-picked" } });

    const workspacePatch = await patchSettings(fx, fx.owner, {
      scope: "workspace",
      workspaceId: fx.workspaceId,
      general: { workspaceName: "Team-picked" },
    });
    assert.equal(workspacePatch.status, 200);
    assert.equal(workspacePatch.body.general.workspaceName, "Team-picked");

    const withWorkspace = await getSettings(fx, fx.owner, `?workspaceId=${fx.workspaceId}`);
    assert.equal(withWorkspace.body.general.workspaceName, "Team-picked", "the workspace value wins");

    const withoutWorkspace = await getSettings(fx, fx.owner);
    assert.equal(withoutWorkspace.body.general.workspaceName, "User-picked", "the user value still stands");

    await fx.server.close();
  });

  it("needs admin for a workspace write and CSRF for any write", async () => {
    const fx = await fixture();
    const viewer = await registerUser(fx.server, "viewer@example.com");
    await addMemberOrFail(fx.server, fx.owner, fx.workspaceId, "viewer@example.com", "viewer");

    const asViewer = await patchSettings(fx, viewer, {
      scope: "workspace",
      workspaceId: fx.workspaceId,
      general: { defaultBranch: "develop" },
    });
    assert.equal(asViewer.status, 403);

    const noCsrf = await api(fx.server.baseUrl, "PATCH", "/api/v1/settings", {
      body: { general: { defaultBranch: "develop" } },
      cookie: fx.owner.cookie,
    });
    assert.equal(noCsrf.status, 403);

    await fx.server.close();
  });

  it("rejects unknown sections, bad types and missing workspaceId", async () => {
    const fx = await fixture();

    const unknownSection = await patchSettings(fx, fx.owner, { telemetry: { on: true } });
    assert.equal(unknownSection.status, 400);

    const unknownField = await patchSettings(fx, fx.owner, { general: { nope: 1 } });
    assert.equal(unknownField.status, 400);

    const badType = await patchSettings(fx, fx.owner, { general: { autoSave: "yes" } });
    assert.equal(badType.status, 400);

    const badEnum = await patchSettings(fx, fx.owner, { appearance: { theme: "neon" } });
    assert.equal(badEnum.status, 400);

    const badRange = await patchSettings(fx, fx.owner, { policy: { approvalTimeoutSec: 0 } });
    assert.equal(badRange.status, 400);

    const badUrl = await patchSettings(fx, fx.owner, { models: { ollamaUrl: "file:///etc/passwd" } });
    assert.equal(badUrl.status, 400);

    const noWorkspace = await patchSettings(fx, fx.owner, { scope: "workspace", general: { defaultBranch: "dev" } });
    assert.equal(noWorkspace.status, 400);

    const badScope = await patchSettings(fx, fx.owner, { scope: "global", general: { defaultBranch: "dev" } });
    assert.equal(badScope.status, 400);

    await fx.server.close();
  });

  it("refuses to persist anything credential-shaped", async () => {
    const fx = await fixture();

    const asField = await patchSettings(fx, fx.owner, { models: { apiKey: "sk-live-123" } });
    assert.equal(asField.status, 400, "an apiKey field is not in the schema");

    const asValue = await patchSettings(fx, fx.owner, { general: { workspaceName: "sk-ant-api03-abcdef" } });
    assert.equal(asValue.status, 400, "a provider-key-shaped value is refused even in a text field");

    const reread = await getSettings(fx);
    assert.equal(reread.body.general.workspaceName, "", "nothing was stored");

    await fx.server.close();
  });
});
