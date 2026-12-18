/**
 * Runner registry API over real HTTP: register/list/get, name upsert,
 * heartbeat, delete, and the RBAC/CSRF/workspace-scoping edges.
 *
 * Each test boots the real control-plane app against a throwaway SQLite file
 * and drives it with real sessions, workspaces and CSRF tokens.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { api, startTestServer, type TestServer } from "./support.ts";
import { addMemberOrFail, createWorkspace, registerUser, type AuthSession } from "./auth-helpers.ts";

interface RunnerDto {
  id: string;
  workspaceId: string;
  name: string;
  status: string;
  capabilities: string[];
  lastHeartbeatAt: string | null;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
}

interface RegisterBody {
  runner: RunnerDto;
  created: boolean;
}

interface ListBody {
  runners: RunnerDto[];
  count: number;
}

interface Fixture {
  server: TestServer;
  owner: AuthSession;
  workspaceId: string;
}

async function fixture(): Promise<Fixture> {
  const server = await startTestServer();
  const owner = await registerUser(server, "owner@example.com");
  const workspace = await createWorkspace(server, owner, "Runners");
  return { server, owner, workspaceId: workspace.id };
}

function runnersPath(workspaceId: string): string {
  return `/api/v1/workspaces/${workspaceId}/runners`;
}

describe("runners", () => {
  it("registers, lists in creation order and gets a runner with its fields", async (t) => {
    const fx = await fixture();
    t.after(() => fx.server.close());
    const base = runnersPath(fx.workspaceId);

    const empty = await api<ListBody>(fx.server.baseUrl, "GET", base, { cookie: fx.owner.cookie });
    assert.equal(empty.status, 200);
    assert.equal(empty.body.count, 0);
    assert.deepEqual(empty.body.runners, []);

    const first = await api<RegisterBody>(fx.server.baseUrl, "POST", `/api/v1/workspaces/${fx.workspaceId}/runners/register`, {
      body: { name: "alpha-runner", capabilities: ["code", "browser"] },
      cookie: fx.owner.cookie,
      csrf: fx.owner.csrfToken,
    });
    assert.equal(first.status, 201, `register returned ${first.status}: ${JSON.stringify(first.body)}`);
    assert.equal(first.body.created, true);
    const runner = first.body.runner;
    assert.match(runner.id, /^rtr_/);
    assert.equal(runner.workspaceId, fx.workspaceId);
    assert.equal(runner.name, "alpha-runner");
    assert.equal(runner.status, "online");
    assert.deepEqual(runner.capabilities, ["code", "browser"]);
    assert.equal(typeof runner.lastHeartbeatAt, "string");
    assert.equal(runner.createdBy, fx.owner.user.id);
    assert.equal(typeof runner.createdAt, "string");
    assert.equal(typeof runner.updatedAt, "string");
    assert.equal("leaseToken" in first.body, false, "register never returns a lease token");
    assert.equal("leaseToken" in runner, false, "no lease token on the runner DTO");

    const second = await api<RegisterBody>(fx.server.baseUrl, "POST", `${base}/register`, {
      body: { name: "beta-runner" },
      cookie: fx.owner.cookie,
      csrf: fx.owner.csrfToken,
    });
    assert.equal(second.status, 201);
    assert.equal(second.body.created, true);
    assert.deepEqual(second.body.runner.capabilities, []);

    const listed = await api<ListBody>(fx.server.baseUrl, "GET", base, { cookie: fx.owner.cookie });
    assert.equal(listed.status, 200);
    assert.equal(listed.body.count, 2);
    assert.deepEqual(
      listed.body.runners.map((item) => item.name),
      ["alpha-runner", "beta-runner"],
      "ordered created_at ASC, rowid ASC",
    );
    assert.deepEqual(listed.body.runners[0], runner);

    const got = await api<{ runner: RunnerDto }>(fx.server.baseUrl, "GET", `/api/v1/workspaces/${fx.workspaceId}/runners/${runner.id}`, {
      cookie: fx.owner.cookie,
    });
    assert.equal(got.status, 200);
    assert.deepEqual(got.body.runner, runner);
    assert.equal(typeof got.body.runner.createdAt, "string");
    assert.equal(typeof got.body.runner.updatedAt, "string");
    assert.equal(typeof got.body.runner.lastHeartbeatAt, "string");
    assert.deepEqual(got.body.runner.capabilities, ["code", "browser"]);
    assert.equal(got.body.runner.createdBy, fx.owner.user.id);

    // Validation: name required and bounded, capabilities a bounded string array.
    const missingName = await api(fx.server.baseUrl, "POST", `${base}/register`, {
      body: {},
      cookie: fx.owner.cookie,
      csrf: fx.owner.csrfToken,
    });
    assert.equal(missingName.status, 400);

    const longName = await api(fx.server.baseUrl, "POST", `${base}/register`, {
      body: { name: "x".repeat(121) },
      cookie: fx.owner.cookie,
      csrf: fx.owner.csrfToken,
    });
    assert.equal(longName.status, 400);

    const notArray = await api(fx.server.baseUrl, "POST", `${base}/register`, {
      body: { name: "gamma-runner", capabilities: "code" },
      cookie: fx.owner.cookie,
      csrf: fx.owner.csrfToken,
    });
    assert.equal(notArray.status, 400);

    const tooMany = await api(fx.server.baseUrl, "POST", `${base}/register`, {
      body: { name: "gamma-runner", capabilities: Array.from({ length: 33 }, (_, i) => `cap-${i}`) },
      cookie: fx.owner.cookie,
      csrf: fx.owner.csrfToken,
    });
    assert.equal(tooMany.status, 400);

    const nonString = await api(fx.server.baseUrl, "POST", `${base}/register`, {
      body: { name: "gamma-runner", capabilities: ["code", 7] },
      cookie: fx.owner.cookie,
      csrf: fx.owner.csrfToken,
    });
    assert.equal(nonString.status, 400);

    const stillTwo = await api<ListBody>(fx.server.baseUrl, "GET", base, { cookie: fx.owner.cookie });
    assert.equal(stillTwo.body.count, 2, "rejected registers create nothing");
  });

  it("upserts by exact name without creating a duplicate", async (t) => {
    const fx = await fixture();
    t.after(() => fx.server.close());
    const base = runnersPath(fx.workspaceId);
    const approver = await registerUser(fx.server, "approver@example.com");
    await addMemberOrFail(fx.server, fx.owner, fx.workspaceId, "approver@example.com", "approver");

    const created = await api<RegisterBody>(fx.server.baseUrl, "POST", `${base}/register`, {
      body: { name: "worker-one", capabilities: ["alpha"] },
      cookie: fx.owner.cookie,
      csrf: fx.owner.csrfToken,
    });
    assert.equal(created.status, 201);
    assert.equal(created.body.created, true);
    const original = created.body.runner;

    const upserted = await api<RegisterBody>(fx.server.baseUrl, "POST", `${base}/register`, {
      body: { name: "worker-one", capabilities: ["beta", "gamma"] },
      cookie: approver.cookie,
      csrf: approver.csrfToken,
    });
    assert.equal(upserted.status, 201, `upsert returned ${upserted.status}: ${JSON.stringify(upserted.body)}`);
    assert.equal(upserted.body.created, false);
    assert.equal(upserted.body.runner.id, original.id, "the existing row is updated, not replaced");
    assert.equal(upserted.body.runner.workspaceId, fx.workspaceId);
    assert.equal(upserted.body.runner.name, "worker-one");
    assert.equal(upserted.body.runner.status, "online");
    assert.deepEqual(upserted.body.runner.capabilities, ["beta", "gamma"]);
    assert.equal(upserted.body.runner.createdBy, fx.owner.user.id, "created_by keeps the original creator");
    assert.equal(upserted.body.runner.createdAt, original.createdAt);
    assert.equal(typeof upserted.body.runner.lastHeartbeatAt, "string");

    const listed = await api<ListBody>(fx.server.baseUrl, "GET", base, { cookie: fx.owner.cookie });
    assert.equal(listed.status, 200);
    assert.equal(listed.body.count, 1, "the upsert did not create a second row");
    assert.equal(listed.body.runners[0]?.id, original.id);
    assert.deepEqual(listed.body.runners[0]?.capabilities, ["beta", "gamma"]);

    // Exact, case-sensitive match is the documented contract: a different
    // casing is a distinct runner in the same workspace.
    const differentCase = await api<RegisterBody>(fx.server.baseUrl, "POST", `${base}/register`, {
      body: { name: "Worker-One" },
      cookie: fx.owner.cookie,
      csrf: fx.owner.csrfToken,
    });
    assert.equal(differentCase.status, 201);
    assert.equal(differentCase.body.created, true);
    assert.notEqual(differentCase.body.runner.id, original.id);

    const listedAfter = await api<ListBody>(fx.server.baseUrl, "GET", base, { cookie: fx.owner.cookie });
    assert.equal(listedAfter.body.count, 2);
  });

  it("heartbeats status and timestamp, rejects bad status, and deletes to 404", async (t) => {
    const fx = await fixture();
    t.after(() => fx.server.close());
    const base = runnersPath(fx.workspaceId);

    const created = await api<RegisterBody>(fx.server.baseUrl, "POST", `${base}/register`, {
      body: { name: "heartbeat-runner", capabilities: ["code"] },
      cookie: fx.owner.cookie,
      csrf: fx.owner.csrfToken,
    });
    assert.equal(created.status, 201);
    const runner = created.body.runner;

    // Age the stored heartbeat so the refresh is observable regardless of clock speed.
    const stale = "2000-01-01T00:00:00.000Z";
    fx.server.repo.db.prepare("UPDATE runners SET last_heartbeat_at = ? WHERE id = ?").run(stale, runner.id);

    const busy = await api<{ runner: RunnerDto }>(fx.server.baseUrl, "POST", `/api/v1/workspaces/${fx.workspaceId}/runners/${runner.id}/heartbeat`, {
      body: { status: "busy" },
      cookie: fx.owner.cookie,
      csrf: fx.owner.csrfToken,
    });
    assert.equal(busy.status, 200, `heartbeat returned ${busy.status}: ${JSON.stringify(busy.body)}`);
    assert.equal(busy.body.runner.status, "busy");
    assert.equal(busy.body.runner.id, runner.id);
    assert.notEqual(busy.body.runner.lastHeartbeatAt, stale);
    assert.ok(
      Date.parse(busy.body.runner.lastHeartbeatAt ?? "") > Date.parse(stale),
      "lastHeartbeatAt moved forward",
    );
    assert.equal(typeof busy.body.runner.updatedAt, "string");
    assert.deepEqual(busy.body.runner.capabilities, ["code"], "heartbeat leaves capabilities intact");

    // No body at all defaults the status back to online and still refreshes the heartbeat.
    fx.server.repo.db.prepare("UPDATE runners SET last_heartbeat_at = ? WHERE id = ?").run(stale, runner.id);
    const defaulted = await api<{ runner: RunnerDto }>(fx.server.baseUrl, "POST", `${base}/${runner.id}/heartbeat`, {
      cookie: fx.owner.cookie,
      csrf: fx.owner.csrfToken,
    });
    assert.equal(defaulted.status, 200);
    assert.equal(defaulted.body.runner.status, "online");
    assert.notEqual(defaulted.body.runner.lastHeartbeatAt, stale);

    for (const status of ["disabled", "sleeping", "", 7]) {
      const bad = await api(fx.server.baseUrl, "POST", `${base}/${runner.id}/heartbeat`, {
        body: { status },
        cookie: fx.owner.cookie,
        csrf: fx.owner.csrfToken,
      });
      assert.equal(bad.status, 400, `status ${JSON.stringify(status)} must be rejected`);
    }

    const unknown = "rtr_0000000000000000deadbeef";
    const unknownHeartbeat = await api(fx.server.baseUrl, "POST", `${base}/${unknown}/heartbeat`, {
      body: { status: "online" },
      cookie: fx.owner.cookie,
      csrf: fx.owner.csrfToken,
    });
    assert.equal(unknownHeartbeat.status, 404);

    const unknownGet = await api(fx.server.baseUrl, "GET", `${base}/${unknown}`, { cookie: fx.owner.cookie });
    assert.equal(unknownGet.status, 404);

    const unknownDelete = await api(fx.server.baseUrl, "DELETE", `${base}/${unknown}`, {
      cookie: fx.owner.cookie,
      csrf: fx.owner.csrfToken,
    });
    assert.equal(unknownDelete.status, 404);

    const deleted = await api<{ ok: boolean }>(fx.server.baseUrl, "DELETE", `/api/v1/workspaces/${fx.workspaceId}/runners/${runner.id}`, {
      cookie: fx.owner.cookie,
      csrf: fx.owner.csrfToken,
    });
    assert.equal(deleted.status, 200);
    assert.deepEqual(deleted.body, { ok: true });

    const gone = await api(fx.server.baseUrl, "GET", `${base}/${runner.id}`, { cookie: fx.owner.cookie });
    assert.equal(gone.status, 404);
    const goneHeartbeat = await api(fx.server.baseUrl, "POST", `${base}/${runner.id}/heartbeat`, {
      cookie: fx.owner.cookie,
      csrf: fx.owner.csrfToken,
    });
    assert.equal(goneHeartbeat.status, 404);
    const goneDelete = await api(fx.server.baseUrl, "DELETE", `${base}/${runner.id}`, {
      cookie: fx.owner.cookie,
      csrf: fx.owner.csrfToken,
    });
    assert.equal(goneDelete.status, 404);

    const listed = await api<ListBody>(fx.server.baseUrl, "GET", base, { cookie: fx.owner.cookie });
    assert.equal(listed.body.count, 0);
  });

  it("enforces viewer/approver RBAC, workspace scoping and CSRF", async (t) => {
    const fx = await fixture();
    t.after(() => fx.server.close());
    const base = runnersPath(fx.workspaceId);

    const viewer = await registerUser(fx.server, "viewer@example.com");
    await addMemberOrFail(fx.server, fx.owner, fx.workspaceId, "viewer@example.com", "viewer");
    const outsider = await registerUser(fx.server, "outsider@example.com");

    const created = await api<RegisterBody>(fx.server.baseUrl, "POST", `${base}/register`, {
      body: { name: "rbac-runner", capabilities: ["code"] },
      cookie: fx.owner.cookie,
      csrf: fx.owner.csrfToken,
    });
    assert.equal(created.status, 201);
    const runner = created.body.runner;

    // A viewer reads the registry but cannot mutate it.
    const viewerList = await api<ListBody>(fx.server.baseUrl, "GET", base, { cookie: viewer.cookie });
    assert.equal(viewerList.status, 200);
    assert.equal(viewerList.body.count, 1);
    const viewerGet = await api<{ runner: RunnerDto }>(fx.server.baseUrl, "GET", `${base}/${runner.id}`, {
      cookie: viewer.cookie,
    });
    assert.equal(viewerGet.status, 200);
    assert.equal(viewerGet.body.runner.id, runner.id);

    const viewerRegister = await api(fx.server.baseUrl, "POST", `${base}/register`, {
      body: { name: "viewer-owned" },
      cookie: viewer.cookie,
      csrf: viewer.csrfToken,
    });
    assert.equal(viewerRegister.status, 403);
    const viewerHeartbeat = await api(fx.server.baseUrl, "POST", `${base}/${runner.id}/heartbeat`, {
      body: { status: "busy" },
      cookie: viewer.cookie,
      csrf: viewer.csrfToken,
    });
    assert.equal(viewerHeartbeat.status, 403);
    const viewerDelete = await api(fx.server.baseUrl, "DELETE", `${base}/${runner.id}`, {
      cookie: viewer.cookie,
      csrf: viewer.csrfToken,
    });
    assert.equal(viewerDelete.status, 403);

    // Unauthenticated callers are 401 before any workspace check.
    const anonymous = await api(fx.server.baseUrl, "GET", base);
    assert.equal(anonymous.status, 401);

    // A non-member is refused on reads and writes alike.
    const outsiderList = await api(fx.server.baseUrl, "GET", base, { cookie: outsider.cookie });
    assert.equal(outsiderList.status, 403);
    const outsiderRegister = await api(fx.server.baseUrl, "POST", `${base}/register`, {
      body: { name: "outsider-runner" },
      cookie: outsider.cookie,
      csrf: outsider.csrfToken,
    });
    assert.equal(outsiderRegister.status, 403);
    const outsiderGet = await api(fx.server.baseUrl, "GET", `${base}/${runner.id}`, { cookie: outsider.cookie });
    assert.equal(outsiderGet.status, 403);

    // A runner in another workspace is a 404 when addressed through this workspace.
    const other = await registerUser(fx.server, "other-owner@example.com");
    const otherWorkspace = await createWorkspace(fx.server, other, "Other");
    const otherBase = runnersPath(otherWorkspace.id);
    const otherCreated = await api<RegisterBody>(fx.server.baseUrl, "POST", `${otherBase}/register`, {
      body: { name: "rbac-runner", capabilities: ["other"] },
      cookie: other.cookie,
      csrf: other.csrfToken,
    });
    assert.equal(otherCreated.status, 201, "same runner name in a different workspace is independent");
    assert.equal(otherCreated.body.created, true);
    const otherRunner = otherCreated.body.runner;
    assert.notEqual(otherRunner.id, runner.id);

    const foreignGet = await api(fx.server.baseUrl, "GET", `${base}/${otherRunner.id}`, { cookie: fx.owner.cookie });
    assert.equal(foreignGet.status, 404);
    const foreignHeartbeat = await api(fx.server.baseUrl, "POST", `${base}/${otherRunner.id}/heartbeat`, {
      body: { status: "busy" },
      cookie: fx.owner.cookie,
      csrf: fx.owner.csrfToken,
    });
    assert.equal(foreignHeartbeat.status, 404);
    const foreignDelete = await api(fx.server.baseUrl, "DELETE", `${base}/${otherRunner.id}`, {
      cookie: fx.owner.cookie,
      csrf: fx.owner.csrfToken,
    });
    assert.equal(foreignDelete.status, 404);

    const wrongWorkspace = await api(fx.server.baseUrl, "GET", `${otherBase}`, { cookie: fx.owner.cookie });
    assert.equal(wrongWorkspace.status, 403);

    // The foreign runner is untouched by the refused attempts.
    const otherList = await api<ListBody>(fx.server.baseUrl, "GET", otherBase, { cookie: other.cookie });
    assert.equal(otherList.body.count, 1);
    assert.equal(otherList.body.runners[0]?.status, "online");
    assert.deepEqual(otherList.body.runners[0]?.capabilities, ["other"]);

    // CSRF: cookie-authenticated mutations require the matching header.
    const noCsrfRegister = await api(fx.server.baseUrl, "POST", `${base}/register`, {
      body: { name: "csrf-runner" },
      cookie: fx.owner.cookie,
    });
    assert.equal(noCsrfRegister.status, 403);
    const wrongCsrfRegister = await api(fx.server.baseUrl, "POST", `${base}/register`, {
      body: { name: "csrf-runner" },
      cookie: fx.owner.cookie,
      csrf: "not-the-token",
    });
    assert.equal(wrongCsrfRegister.status, 403);
    const noCsrfHeartbeat = await api(fx.server.baseUrl, "POST", `${base}/${runner.id}/heartbeat`, {
      body: { status: "busy" },
      cookie: fx.owner.cookie,
    });
    assert.equal(noCsrfHeartbeat.status, 403);
    const noCsrfDelete = await api(fx.server.baseUrl, "DELETE", `${base}/${runner.id}`, {
      cookie: fx.owner.cookie,
    });
    assert.equal(noCsrfDelete.status, 403);

    const afterRefusals = await api<ListBody>(fx.server.baseUrl, "GET", base, { cookie: fx.owner.cookie });
    assert.equal(afterRefusals.body.count, 1, "refused mutations changed nothing");
    assert.equal(afterRefusals.body.runners[0]?.status, "online");
  });
});
