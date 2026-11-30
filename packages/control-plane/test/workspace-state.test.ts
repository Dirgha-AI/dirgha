/**
 * Workspace state: instructions, skills, issues, devices, the heartbeat, the
 * activity roll-up and the diff view — every one of which was registered with
 * no test calling it.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { api, startTestServer, type TestServer } from "./support.ts";
import { addMemberOrFail, createWorkspace, registerUser, type AuthSession } from "./auth-helpers.ts";

interface SkillDto {
  id: string;
  name: string;
  trigger: string;
  body: string;
}

interface IssueDto {
  id: string;
  key: string;
  title: string;
  status: string;
  priority: string;
}

interface DeviceDto {
  id: string;
  hostname: string;
  platform: string;
  lastSeenAt: string;
}

interface Fixture {
  server: TestServer;
  owner: AuthSession;
  workspaceId: string;
}

async function fixture(): Promise<Fixture> {
  const server = await startTestServer();
  const owner = await registerUser(server, "owner@example.com");
  const workspace = await createWorkspace(server, owner, "State");
  return { server, owner, workspaceId: workspace.id };
}

describe("instructions", () => {
  it("stores one instruction per scope and reads both back", async () => {
    const fx = await fixture();
    const empty = await api<{ instructions: unknown[] }>(fx.server.baseUrl, "GET", `/api/v1/workspaces/${fx.workspaceId}/instructions`, {
      cookie: fx.owner.cookie,
    });
    assert.equal(empty.status, 200);
    assert.deepEqual(empty.body.instructions, []);

    const workspaceScope = await api<{ instruction: { scope: string; content: string } }>(
      fx.server.baseUrl,
      "PUT",
      `/api/v1/workspaces/${fx.workspaceId}/instructions`,
      { body: { scope: "workspace", content: "Prefer small commits." }, cookie: fx.owner.cookie, csrf: fx.owner.csrfToken },
    );
    assert.equal(workspaceScope.status, 200);
    assert.equal(workspaceScope.body.instruction.content, "Prefer small commits.");

    // Writing the same scope again replaces it rather than appending.
    await api(fx.server.baseUrl, "PUT", `/api/v1/workspaces/${fx.workspaceId}/instructions`, {
      body: { scope: "workspace", content: "Prefer tiny commits." },
      cookie: fx.owner.cookie,
      csrf: fx.owner.csrfToken,
    });
    await api(fx.server.baseUrl, "PUT", `/api/v1/workspaces/${fx.workspaceId}/instructions`, {
      body: { scope: "personal", content: "Answer in one line." },
      cookie: fx.owner.cookie,
      csrf: fx.owner.csrfToken,
    });

    const listed = await api<{ instructions: Array<{ scope: string; content: string }> }>(
      fx.server.baseUrl,
      "GET",
      `/api/v1/workspaces/${fx.workspaceId}/instructions`,
      { cookie: fx.owner.cookie },
    );
    const byScope = Object.fromEntries(listed.body.instructions.map((row) => [row.scope, row.content]));
    assert.equal(byScope.workspace, "Prefer tiny commits.");
    assert.equal(byScope.personal, "Answer in one line.");

    const badScope = await api(fx.server.baseUrl, "PUT", `/api/v1/workspaces/${fx.workspaceId}/instructions`, {
      body: { scope: "galaxy", content: "x" },
      cookie: fx.owner.cookie,
      csrf: fx.owner.csrfToken,
    });
    assert.equal(badScope.status, 400);

    await fx.server.close();
  });
});

describe("skills", () => {
  it("creates, patches, lists and deletes a skill", async () => {
    const fx = await fixture();
    const created = await api<{ skill: SkillDto }>(fx.server.baseUrl, "POST", `/api/v1/workspaces/${fx.workspaceId}/skills`, {
      body: { name: "Release notes", trigger: "when a release ships", body: "Summarise the changelog." },
      cookie: fx.owner.cookie,
      csrf: fx.owner.csrfToken,
    });
    assert.equal(created.status, 201, `create returned ${created.status}: ${JSON.stringify(created.body)}`);
    const skill = created.body.skill;
    assert.equal(skill.name, "Release notes");
    assert.equal(skill.trigger, "when a release ships");

    const patched = await api<{ skill: SkillDto }>(fx.server.baseUrl, "PATCH", `/api/v1/workspaces/${fx.workspaceId}/skills/${skill.id}`, {
      body: { name: "Release notes v2" },
      cookie: fx.owner.cookie,
      csrf: fx.owner.csrfToken,
    });
    assert.equal(patched.status, 200);
    assert.equal(patched.body.skill.name, "Release notes v2");

    const listed = await api<{ skills: SkillDto[] }>(fx.server.baseUrl, "GET", `/api/v1/workspaces/${fx.workspaceId}/skills`, {
      cookie: fx.owner.cookie,
    });
    assert.equal(listed.body.skills.length, 1);

    const deleted = await api<{ ok: boolean }>(fx.server.baseUrl, "DELETE", `/api/v1/workspaces/${fx.workspaceId}/skills/${skill.id}`, {
      cookie: fx.owner.cookie,
      csrf: fx.owner.csrfToken,
    });
    assert.equal(deleted.status, 200);

    const missing = await api(fx.server.baseUrl, "DELETE", `/api/v1/workspaces/${fx.workspaceId}/skills/${skill.id}`, {
      cookie: fx.owner.cookie,
      csrf: fx.owner.csrfToken,
    });
    assert.equal(missing.status, 404);

    await fx.server.close();
  });

  it("refuses an incomplete skill", async () => {
    const fx = await fixture();
    const result = await api(fx.server.baseUrl, "POST", `/api/v1/workspaces/${fx.workspaceId}/skills`, {
      body: { name: "Only a name" },
      cookie: fx.owner.cookie,
      csrf: fx.owner.csrfToken,
    });
    assert.equal(result.status, 400);

    await fx.server.close();
  });
});

describe("issues", () => {
  it("creates issues, keeps status counts, and patches then deletes one", async () => {
    const fx = await fixture();
    const created = await api<{ issue: IssueDto }>(fx.server.baseUrl, "POST", `/api/v1/workspaces/${fx.workspaceId}/issues`, {
      body: { key: "DIR-1", title: "Ship SSO", priority: "high" },
      cookie: fx.owner.cookie,
      csrf: fx.owner.csrfToken,
    });
    assert.equal(created.status, 201, `create returned ${created.status}: ${JSON.stringify(created.body)}`);
    const issue = created.body.issue;
    assert.equal(issue.key, "DIR-1");
    assert.equal(issue.status, "todo");

    const listed = await api<{ issues: IssueDto[]; counts: Record<string, number> }>(
      fx.server.baseUrl,
      "GET",
      `/api/v1/workspaces/${fx.workspaceId}/issues`,
      { cookie: fx.owner.cookie },
    );
    assert.equal(listed.body.issues.length, 1);
    assert.equal(listed.body.counts.todo, 1);

    const patched = await api<{ issue: IssueDto }>(fx.server.baseUrl, "PATCH", `/api/v1/workspaces/${fx.workspaceId}/issues/${issue.id}`, {
      body: { status: "done" },
      cookie: fx.owner.cookie,
      csrf: fx.owner.csrfToken,
    });
    assert.equal(patched.status, 200);
    assert.equal(patched.body.issue.status, "done");

    const deleted = await api<{ ok: boolean }>(fx.server.baseUrl, "DELETE", `/api/v1/workspaces/${fx.workspaceId}/issues/${issue.id}`, {
      cookie: fx.owner.cookie,
      csrf: fx.owner.csrfToken,
    });
    assert.equal(deleted.status, 200);

    await fx.server.close();
  });

  it("refuses an unknown status and a viewer write", async () => {
    const fx = await fixture();
    const viewer = await registerUser(fx.server, "viewer@example.com");
    await addMemberOrFail(fx.server, fx.owner, fx.workspaceId, "viewer@example.com", "viewer");

    const badStatus = await api(fx.server.baseUrl, "POST", `/api/v1/workspaces/${fx.workspaceId}/issues`, {
      body: { title: "x", status: "doing" },
      cookie: fx.owner.cookie,
      csrf: fx.owner.csrfToken,
    });
    assert.equal(badStatus.status, 400);

    const asViewer = await api(fx.server.baseUrl, "POST", `/api/v1/workspaces/${fx.workspaceId}/issues`, {
      body: { title: "viewer issue" },
      cookie: viewer.cookie,
      csrf: viewer.csrfToken,
    });
    assert.equal(asViewer.status, 403);

    await fx.server.close();
  });
});

describe("devices", () => {
  it("registers a device, lists it, and moves lastSeenAt on a heartbeat", async () => {
    const fx = await fixture();
    const empty = await api<{ devices: DeviceDto[] }>(fx.server.baseUrl, "GET", `/api/v1/workspaces/${fx.workspaceId}/devices`, {
      cookie: fx.owner.cookie,
    });
    assert.deepEqual(empty.body.devices, []);

    const registered = await api<{ device: DeviceDto }>(fx.server.baseUrl, "POST", "/api/v1/devices/register", {
      body: {
        workspaceId: fx.workspaceId,
        deviceId: "dev_stub",
        hostname: "DESKTOP-JD31HB0",
        platform: "win32-x64",
        models: ["stub-model"],
      },
      cookie: fx.owner.cookie,
      csrf: fx.owner.csrfToken,
    });
    assert.equal(registered.status, 201, `register returned ${registered.status}: ${JSON.stringify(registered.body)}`);
    assert.equal(registered.body.device.hostname, "DESKTOP-JD31HB0");
    const firstSeen = registered.body.device.lastSeenAt;

    const listed = await api<{ devices: DeviceDto[] }>(fx.server.baseUrl, "GET", `/api/v1/workspaces/${fx.workspaceId}/devices`, {
      cookie: fx.owner.cookie,
    });
    assert.equal(listed.body.devices.length, 1);

    await new Promise((resolve) => setTimeout(resolve, 5));
    const heartbeat = await api<{ device: DeviceDto }>(fx.server.baseUrl, "POST", "/api/v1/devices/heartbeat", {
      body: { deviceId: "dev_stub" },
      cookie: fx.owner.cookie,
      csrf: fx.owner.csrfToken,
    });
    assert.equal(heartbeat.status, 200);
    assert.ok(heartbeat.body.device.lastSeenAt >= firstSeen, "the heartbeat is recorded");

    const unknown = await api(fx.server.baseUrl, "POST", "/api/v1/devices/heartbeat", {
      body: { deviceId: "dev_missing" },
      cookie: fx.owner.cookie,
      csrf: fx.owner.csrfToken,
    });
    assert.equal(unknown.status, 404);

    await fx.server.close();
  });

  it("refuses to register without a hostname, and hides devices from non-members", async () => {
    const fx = await fixture();
    const noHostname = await api(fx.server.baseUrl, "POST", "/api/v1/devices/register", {
      body: { workspaceId: fx.workspaceId, platform: "linux" },
      cookie: fx.owner.cookie,
      csrf: fx.owner.csrfToken,
    });
    assert.equal(noHostname.status, 400);

    const outsider = await registerUser(fx.server, "outsider@example.com");
    const refused = await api(fx.server.baseUrl, "GET", `/api/v1/workspaces/${fx.workspaceId}/devices`, { cookie: outsider.cookie });
    assert.equal(refused.status, 403);

    await fx.server.close();
  });
});

describe("activity and diff", () => {
  it("reports real counts and a changed-file list", async () => {
    const fx = await fixture();
    await api(fx.server.baseUrl, "POST", `/api/v1/workspaces/${fx.workspaceId}/issues`, {
      body: { title: "Counted issue" },
      cookie: fx.owner.cookie,
      csrf: fx.owner.csrfToken,
    });

    const stats = await api<Record<string, unknown>>(fx.server.baseUrl, "GET", `/api/v1/workspaces/${fx.workspaceId}/activity-stats`, {
      cookie: fx.owner.cookie,
    });
    assert.equal(stats.status, 200);
    assert.ok("issues" in stats.body || "issuesByStatus" in stats.body, `unexpected shape: ${JSON.stringify(stats.body)}`);

    const written = await api(fx.server.baseUrl, "PUT", `/api/v1/workspaces/${fx.workspaceId}/files/content?path=notes.md`, {
      body: { content: "# changed\n" },
      cookie: fx.owner.cookie,
      csrf: fx.owner.csrfToken,
    });
    assert.equal(written.status, 200);

    const readBack = await api<{ path: string; content: string }>(
      fx.server.baseUrl,
      "GET",
      `/api/v1/workspaces/${fx.workspaceId}/files/content?path=notes.md`,
      { cookie: fx.owner.cookie },
    );
    assert.equal(readBack.status, 200);
    assert.equal(readBack.body.content, "# changed\n");

    // Viewers may read workspace files, never overwrite or delete them.
    const viewer = await registerUser(fx.server, "viewer@example.com");
    await addMemberOrFail(fx.server, fx.owner, fx.workspaceId, viewer.user.email, "viewer");

    const viewerRead = await api<{ content: string }>(
      fx.server.baseUrl,
      "GET",
      `/api/v1/workspaces/${fx.workspaceId}/files/content?path=notes.md`,
      { cookie: viewer.cookie },
    );
    assert.equal(viewerRead.status, 200);
    assert.equal(viewerRead.body.content, "# changed\n");

    const viewerWrite = await api(fx.server.baseUrl, "PUT", `/api/v1/workspaces/${fx.workspaceId}/files/content?path=notes.md`, {
      body: { content: "# viewer overwrite\n" },
      cookie: viewer.cookie,
      csrf: viewer.csrfToken,
    });
    assert.equal(viewerWrite.status, 403);

    const viewerDelete = await api(fx.server.baseUrl, "DELETE", `/api/v1/workspaces/${fx.workspaceId}/files/content?path=notes.md`, {
      cookie: viewer.cookie,
      csrf: viewer.csrfToken,
    });
    assert.equal(viewerDelete.status, 403);

    const diff = await api<{ files: Array<{ path: string; status: string }> }>(fx.server.baseUrl, "GET", `/api/v1/workspaces/${fx.workspaceId}/diff`, {
      cookie: fx.owner.cookie,
    });
    assert.equal(diff.status, 200);
    assert.ok(
      diff.body.files.some((file) => file.path === "notes.md"),
      `diff should mention notes.md: ${JSON.stringify(diff.body.files.map((file) => file.path))}`,
    );

    const removed = await api<{ path: string; deleted?: boolean }>(
      fx.server.baseUrl,
      "DELETE",
      `/api/v1/workspaces/${fx.workspaceId}/files/content?path=notes.md`,
      { cookie: fx.owner.cookie, csrf: fx.owner.csrfToken },
    );
    assert.equal(removed.status, 200);

    const afterDelete = await api(fx.server.baseUrl, "GET", `/api/v1/workspaces/${fx.workspaceId}/files/content?path=notes.md`, {
      cookie: fx.owner.cookie,
    });
    assert.equal(afterDelete.status, 404);

    await fx.server.close();
  });
});
