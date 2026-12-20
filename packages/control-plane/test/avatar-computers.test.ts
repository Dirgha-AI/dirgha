/**
 * Per-Avatar computer registry API over real HTTP: register/list, heartbeat,
 * human takeover/release, delete, and the RBAC/CSRF/workspace+Avatar-scoping
 * and validation edges.
 *
 * Every request runs through the real control-plane app against a throwaway
 * SQLite file with real sessions, workspaces, Avatars and CSRF tokens. The
 * computer API calls use literal full URL paths so route coverage stays real.
 */

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, it } from "node:test";
import { api, startTestServer, type TestServer } from "./support.ts";
import {
  addMemberOrFail,
  createWorkspace,
  registerUser,
  type AuthSession,
} from "./auth-helpers.ts";

interface ComputerDto {
  id: string;
  workspaceId: string;
  avatarId: string;
  ownerId: string | null;
  label: string;
  kind: string;
  status: string;
  rootPath: string | null;
  capabilities: string[];
  arch: string | null;
  gpu: string | null;
  tools: string[];
  lastSeenAt: string | null;
  leaseOwner: string | null;
  leaseExpiresAt: string | null;
  takeoverBy: string | null;
  takeoverAt: string | null;
  revokedAt: string | null;
  connection: Record<string, unknown> | null;
  createdAt: string;
  updatedAt: string;
}

interface ComputerBody {
  computer: ComputerDto;
}

interface ListBody {
  computers: ComputerDto[];
  count: number;
}

interface Fixture {
  server: TestServer;
  owner: AuthSession;
  viewer: AuthSession;
  workspaceId: string;
  otherWorkspaceId: string;
  foreignAvatarId: string;
}

const COMPUTER_KEYS = [
  "arch",
  "avatarId",
  "capabilities",
  "connection",
  "createdAt",
  "gpu",
  "id",
  "kind",
  "label",
  "lastSeenAt",
  "leaseExpiresAt",
  "leaseOwner",
  "ownerId",
  "revokedAt",
  "rootPath",
  "status",
  "takeoverAt",
  "takeoverBy",
  "tools",
  "updatedAt",
  "workspaceId",
];

async function createAvatar(
  server: TestServer,
  session: AuthSession,
  workspaceId: string,
  name: string,
): Promise<string> {
  const result = await api<{ avatar: { id: string } }>(
    server.baseUrl,
    "POST",
    `/api/v1/workspaces/${workspaceId}/avatars`,
    {
      cookie: session.cookie,
      csrf: session.csrfToken,
      body: {
        name,
        role: "Engineer",
        instructions: "Own the assigned computers.",
        model: "dirgha-fast",
      },
    },
  );
  assert.equal(result.status, 201, `create avatar: ${JSON.stringify(result.body)}`);
  return result.body.avatar.id;
}

describe("per-avatar computer registry", () => {
  let fx: Fixture;

  before(async () => {
    const server = await startTestServer();
    const suffix = randomUUID().slice(0, 8);
    const owner = await registerUser(server, `owner-${suffix}@example.test`, { name: "Owner" });
    const workspace = await createWorkspace(server, owner, "Avatar Computers WS");
    const viewer = await registerUser(server, `viewer-${suffix}@example.test`, { name: "Viewer" });
    await addMemberOrFail(server, owner, workspace.id, viewer.user.email, "viewer");
    const other = await createWorkspace(server, owner, "Foreign Computers WS");
    const foreignAvatarId = await createAvatar(server, owner, other.id, "Foreign Avatar");

    fx = {
      server,
      owner,
      viewer,
      workspaceId: workspace.id,
      otherWorkspaceId: other.id,
      foreignAvatarId,
    };
  });

  after(async () => {
    await fx.server.close();
  });

  it("registers computers, lists them oldest-first and returns the full DTO", async () => {
    const avatarId = await createAvatar(fx.server, fx.owner, fx.workspaceId, "Register Tester");

    const empty = await api<ListBody>(
      fx.server.baseUrl,
      "GET",
      `/api/v1/workspaces/${fx.workspaceId}/avatars/${avatarId}/computers`,
      { cookie: fx.viewer.cookie },
    );
    assert.equal(empty.status, 200);
    assert.deepEqual(empty.body, { computers: [], count: 0 });

    const first = await api<ComputerBody>(
      fx.server.baseUrl,
      "POST",
      `/api/v1/workspaces/${fx.workspaceId}/avatars/${avatarId}/computers`,
      {
        cookie: fx.owner.cookie,
        csrf: fx.owner.csrfToken,
        body: {
          label: "Primary worktree",
          kind: "worktree",
          rootPath: "  D:/work/register-tester  ",
          capabilities: ["code", "browser"],
        },
      },
    );
    assert.equal(first.status, 201, JSON.stringify(first.body));
    const computer = first.body.computer;
    assert.match(computer.id, /^cmp_/);
    assert.deepEqual(Object.keys(computer).sort(), COMPUTER_KEYS);
    assert.equal(computer.workspaceId, fx.workspaceId);
    assert.equal(computer.avatarId, avatarId);
    assert.equal(computer.ownerId, fx.owner.user.id);
    assert.equal(computer.label, "Primary worktree");
    assert.equal(computer.kind, "worktree");
    assert.equal(computer.status, "offline");
    assert.equal(computer.rootPath, "D:/work/register-tester");
    assert.deepEqual(computer.capabilities, ["code", "browser"]);
    assert.equal(computer.arch, null);
    assert.equal(computer.gpu, null);
    assert.deepEqual(computer.tools, []);
    assert.equal(computer.lastSeenAt, null);
    assert.equal(computer.leaseOwner, null);
    assert.equal(computer.leaseExpiresAt, null);
    assert.equal(computer.takeoverBy, null);
    assert.equal(computer.takeoverAt, null);
    assert.equal(computer.revokedAt, null);
    assert.equal(computer.connection, null);
    assert.equal(typeof computer.createdAt, "string");
    assert.equal(computer.updatedAt, computer.createdAt);

    // SQL proof: new rows start offline with no heartbeat or takeover.
    const stored = fx.server.repo.db
      .prepare("SELECT status, last_seen_at, takeover_by, takeover_at FROM avatar_computers WHERE id = ?")
      .get(computer.id) as Record<string, unknown>;
    assert.equal(stored.status, "offline");
    assert.equal(stored.last_seen_at, null);
    assert.equal(stored.takeover_by, null);
    assert.equal(stored.takeover_at, null);

    // Omitted kind defaults to worktree; omitted optional fields default cleanly.
    const second = await api<ComputerBody>(
      fx.server.baseUrl,
      "POST",
      `/api/v1/workspaces/${fx.workspaceId}/avatars/${avatarId}/computers`,
      {
        cookie: fx.owner.cookie,
        csrf: fx.owner.csrfToken,
        body: { label: "Default worktree" },
      },
    );
    assert.equal(second.status, 201, JSON.stringify(second.body));
    assert.equal(second.body.computer.kind, "worktree");
    assert.equal(second.body.computer.rootPath, null);
    assert.deepEqual(second.body.computer.capabilities, []);

    const third = await api<ComputerBody>(
      fx.server.baseUrl,
      "POST",
      `/api/v1/workspaces/${fx.workspaceId}/avatars/${avatarId}/computers`,
      {
        cookie: fx.owner.cookie,
        csrf: fx.owner.csrfToken,
        body: { label: "Docker sandbox", kind: "docker", rootPath: null },
      },
    );
    assert.equal(third.status, 201, JSON.stringify(third.body));
    assert.equal(third.body.computer.kind, "docker");

    const fourth = await api<ComputerBody>(
      fx.server.baseUrl,
      "POST",
      `/api/v1/workspaces/${fx.workspaceId}/avatars/${avatarId}/computers`,
      {
        cookie: fx.owner.cookie,
        csrf: fx.owner.csrfToken,
        body: { label: "Remote host", kind: "remote", rootPath: "/srv/avatar" },
      },
    );
    assert.equal(fourth.status, 201, JSON.stringify(fourth.body));
    assert.equal(fourth.body.computer.kind, "remote");
    assert.equal(fourth.body.computer.rootPath, "/srv/avatar");

    const listed = await api<ListBody>(
      fx.server.baseUrl,
      "GET",
      `/api/v1/workspaces/${fx.workspaceId}/avatars/${avatarId}/computers`,
      { cookie: fx.viewer.cookie },
    );
    assert.equal(listed.status, 200);
    assert.equal(listed.body.count, 4);
    assert.deepEqual(
      listed.body.computers.map((item) => item.id),
      [first.body.computer.id, second.body.computer.id, third.body.computer.id, fourth.body.computer.id],
      "ordered created_at ASC, rowid ASC",
    );
    assert.deepEqual(listed.body.computers[0], computer);
    assert.deepEqual(
      listed.body.computers.map((item) => item.label),
      ["Primary worktree", "Default worktree", "Docker sandbox", "Remote host"],
    );
  });

  it("heartbeat updates status and lastSeenAt, defaults to ready and rejects invalid status", async () => {
    const avatarId = await createAvatar(fx.server, fx.owner, fx.workspaceId, "Heartbeat Tester");
    const registered = await api<ComputerBody>(
      fx.server.baseUrl,
      "POST",
      `/api/v1/workspaces/${fx.workspaceId}/avatars/${avatarId}/computers`,
      {
        cookie: fx.owner.cookie,
        csrf: fx.owner.csrfToken,
        body: { label: "Heartbeat host", kind: "local" },
      },
    );
    assert.equal(registered.status, 201);
    const initial = registered.body.computer;
    assert.equal(initial.status, "offline");
    assert.equal(initial.lastSeenAt, null);

    // Empty body defaults the heartbeat status to "online".
    const ready = await api<ComputerBody>(
      fx.server.baseUrl,
      "POST",
      `/api/v1/workspaces/${fx.workspaceId}/avatars/${avatarId}/computers/${initial.id}/heartbeat`,
      { cookie: fx.owner.cookie, csrf: fx.owner.csrfToken, body: {} },
    );
    assert.equal(ready.status, 200, JSON.stringify(ready.body));
    assert.equal(ready.body.computer.status, "online");
    assert.equal(typeof ready.body.computer.lastSeenAt, "string");
    assert.ok(Date.parse(ready.body.computer.lastSeenAt as string) > 0);
    assert.ok(Date.parse(ready.body.computer.updatedAt) >= Date.parse(initial.updatedAt));
    assert.equal(ready.body.computer.createdAt, initial.createdAt);
    assert.equal(ready.body.computer.lastSeenAt, ready.body.computer.updatedAt);
    assert.equal(ready.body.computer.takeoverBy, null);
    const firstSeenAt = ready.body.computer.lastSeenAt;

    // An explicit status is applied and refreshes last_seen_at.
    const busy = await api<ComputerBody>(
      fx.server.baseUrl,
      "POST",
      `/api/v1/workspaces/${fx.workspaceId}/avatars/${avatarId}/computers/${initial.id}/heartbeat`,
      { cookie: fx.owner.cookie, csrf: fx.owner.csrfToken, body: { status: "busy" } },
    );
    assert.equal(busy.status, 200, JSON.stringify(busy.body));
    assert.equal(busy.body.computer.status, "busy");
    assert.equal(typeof busy.body.computer.lastSeenAt, "string");
    assert.ok(Date.parse(busy.body.computer.lastSeenAt as string) >= Date.parse(firstSeenAt as string));
    assert.ok(Date.parse(busy.body.computer.updatedAt) >= Date.parse(ready.body.computer.updatedAt));

    const offline = await api<ComputerBody>(
      fx.server.baseUrl,
      "POST",
      `/api/v1/workspaces/${fx.workspaceId}/avatars/${avatarId}/computers/${initial.id}/heartbeat`,
      { cookie: fx.owner.cookie, csrf: fx.owner.csrfToken, body: { status: "offline" } },
    );
    assert.equal(offline.status, 200, JSON.stringify(offline.body));
    assert.equal(offline.body.computer.status, "offline");
    assert.equal(typeof offline.body.computer.lastSeenAt, "string");

    // "takeover", "revoked", legacy "ready" and unknown values are not heartbeat statuses.
    for (const invalid of ["takeover", "revoked", "ready", "ready ", "", 42, null]) {
      const rejected = await api(
        fx.server.baseUrl,
        "POST",
        `/api/v1/workspaces/${fx.workspaceId}/avatars/${avatarId}/computers/${initial.id}/heartbeat`,
        { cookie: fx.owner.cookie, csrf: fx.owner.csrfToken, body: { status: invalid } },
      );
      assert.equal(rejected.status, 400, `status ${JSON.stringify(invalid)} should be rejected`);
    }

    // Rejected heartbeats never mutated the row.
    const listed = await api<ListBody>(
      fx.server.baseUrl,
      "GET",
      `/api/v1/workspaces/${fx.workspaceId}/avatars/${avatarId}/computers`,
      { cookie: fx.viewer.cookie },
    );
    assert.equal(listed.status, 200);
    assert.equal(listed.body.count, 1);
    assert.equal(listed.body.computers[0]?.status, "offline");
    assert.deepEqual(listed.body.computers[0], offline.body.computer);

    const missing = await api(
      fx.server.baseUrl,
      "POST",
      `/api/v1/workspaces/${fx.workspaceId}/avatars/${avatarId}/computers/cmp_missing/heartbeat`,
      { cookie: fx.owner.cookie, csrf: fx.owner.csrfToken, body: { status: "online" } },
    );
    assert.equal(missing.status, 404);
  });

  it("takeover records the human and release restores ready with cleared takeover fields", async () => {
    const avatarId = await createAvatar(fx.server, fx.owner, fx.workspaceId, "Takeover Tester");
    const registered = await api<ComputerBody>(
      fx.server.baseUrl,
      "POST",
      `/api/v1/workspaces/${fx.workspaceId}/avatars/${avatarId}/computers`,
      {
        cookie: fx.owner.cookie,
        csrf: fx.owner.csrfToken,
        body: { label: "Takeover host", kind: "worktree", capabilities: ["terminal"] },
      },
    );
    assert.equal(registered.status, 201);
    const computerId = registered.body.computer.id;

    const seen = await api<ComputerBody>(
      fx.server.baseUrl,
      "POST",
      `/api/v1/workspaces/${fx.workspaceId}/avatars/${avatarId}/computers/${computerId}/heartbeat`,
      { cookie: fx.owner.cookie, csrf: fx.owner.csrfToken, body: { status: "busy" } },
    );
    assert.equal(seen.status, 200);
    const lastSeenAt = seen.body.computer.lastSeenAt;
    assert.equal(typeof lastSeenAt, "string");

    const taken = await api<ComputerBody>(
      fx.server.baseUrl,
      "POST",
      `/api/v1/workspaces/${fx.workspaceId}/avatars/${avatarId}/computers/${computerId}/takeover`,
      { cookie: fx.owner.cookie, csrf: fx.owner.csrfToken },
    );
    assert.equal(taken.status, 200, JSON.stringify(taken.body));
    const takeover = taken.body.computer;
    assert.equal(takeover.id, computerId);
    assert.equal(takeover.status, "takeover");
    assert.equal(takeover.takeoverBy, fx.owner.user.id);
    assert.equal(takeover.leaseOwner, fx.owner.user.id);
    assert.equal(typeof takeover.leaseExpiresAt, "string");
    assert.equal(typeof takeover.takeoverAt, "string");
    assert.ok(Date.parse(takeover.takeoverAt as string) > 0);
    assert.equal(takeover.takeoverAt, takeover.updatedAt);
    assert.equal(takeover.lastSeenAt, lastSeenAt, "takeover does not fabricate a heartbeat");
    assert.ok(Date.parse(takeover.updatedAt) >= Date.parse(seen.body.computer.updatedAt));

    const listedTaken = await api<ListBody>(
      fx.server.baseUrl,
      "GET",
      `/api/v1/workspaces/${fx.workspaceId}/avatars/${avatarId}/computers`,
      { cookie: fx.viewer.cookie },
    );
    assert.equal(listedTaken.status, 200);
    assert.deepEqual(listedTaken.body.computers[0], takeover);

    const released = await api<ComputerBody>(
      fx.server.baseUrl,
      "POST",
      `/api/v1/workspaces/${fx.workspaceId}/avatars/${avatarId}/computers/${computerId}/release`,
      { cookie: fx.owner.cookie, csrf: fx.owner.csrfToken },
    );
    assert.equal(released.status, 200, JSON.stringify(released.body));
    const afterRelease = released.body.computer;
    assert.equal(afterRelease.status, "online");
    assert.equal(afterRelease.takeoverBy, null);
    assert.equal(afterRelease.takeoverAt, null);
    assert.equal(afterRelease.leaseOwner, null);
    assert.equal(afterRelease.leaseExpiresAt, null);
    assert.equal(afterRelease.lastSeenAt, lastSeenAt, "release does not fabricate a heartbeat");
    assert.equal(typeof afterRelease.updatedAt, "string");
    assert.ok(Date.parse(afterRelease.updatedAt) >= Date.parse(takeover.updatedAt));
    assert.equal(afterRelease.createdAt, registered.body.computer.createdAt);
    assert.equal(afterRelease.label, "Takeover host");
    assert.equal(afterRelease.kind, "worktree");
    assert.deepEqual(afterRelease.capabilities, ["terminal"]);

    const listedReleased = await api<ListBody>(
      fx.server.baseUrl,
      "GET",
      `/api/v1/workspaces/${fx.workspaceId}/avatars/${avatarId}/computers`,
      { cookie: fx.viewer.cookie },
    );
    assert.equal(listedReleased.status, 200);
    assert.deepEqual(listedReleased.body.computers[0], afterRelease);

    // SQL proof: takeover columns are cleared in the row.
    const stored = fx.server.repo.db
      .prepare(
        "SELECT status, takeover_by, takeover_at, lease_owner, lease_expires_at, last_seen_at FROM avatar_computers WHERE id = ?",
      )
      .get(computerId) as Record<string, unknown>;
    assert.equal(stored.status, "online");
    assert.equal(stored.takeover_by, null);
    assert.equal(stored.takeover_at, null);
    assert.equal(stored.lease_owner, null);
    assert.equal(stored.lease_expires_at, null);
    assert.equal(stored.last_seen_at, lastSeenAt);

    const missingTakeover = await api(
      fx.server.baseUrl,
      "POST",
      `/api/v1/workspaces/${fx.workspaceId}/avatars/${avatarId}/computers/cmp_missing/takeover`,
      { cookie: fx.owner.cookie, csrf: fx.owner.csrfToken },
    );
    assert.equal(missingTakeover.status, 404);
    const missingRelease = await api(
      fx.server.baseUrl,
      "POST",
      `/api/v1/workspaces/${fx.workspaceId}/avatars/${avatarId}/computers/cmp_missing/release`,
      { cookie: fx.owner.cookie, csrf: fx.owner.csrfToken },
    );
    assert.equal(missingRelease.status, 404);
  });

  it("deletes a computer and returns 404 on every later lookup", async () => {
    const avatarId = await createAvatar(fx.server, fx.owner, fx.workspaceId, "Delete Tester");
    const register = (label: string) =>
      api<ComputerBody>(
        fx.server.baseUrl,
        "POST",
        `/api/v1/workspaces/${fx.workspaceId}/avatars/${avatarId}/computers`,
        {
          cookie: fx.owner.cookie,
          csrf: fx.owner.csrfToken,
          body: { label },
        },
      );
    const first = await register("Delete me");
    assert.equal(first.status, 201);
    const second = await register("Keep me");
    assert.equal(second.status, 201);
    const targetId = first.body.computer.id;
    const keptId = second.body.computer.id;

    const deleted = await api<{ ok: boolean }>(
      fx.server.baseUrl,
      "DELETE",
      `/api/v1/workspaces/${fx.workspaceId}/avatars/${avatarId}/computers/${targetId}`,
      { cookie: fx.owner.cookie, csrf: fx.owner.csrfToken },
    );
    assert.equal(deleted.status, 200);
    assert.deepEqual(deleted.body, { ok: true });

    const deletedRow = fx.server.repo.db
      .prepare("SELECT id FROM avatar_computers WHERE id = ?")
      .get(targetId) as Record<string, unknown> | undefined;
    assert.equal(deletedRow, undefined);

    const listed = await api<ListBody>(
      fx.server.baseUrl,
      "GET",
      `/api/v1/workspaces/${fx.workspaceId}/avatars/${avatarId}/computers`,
      { cookie: fx.viewer.cookie },
    );
    assert.equal(listed.status, 200);
    assert.equal(listed.body.count, 1);
    assert.equal(listed.body.computers[0]?.id, keptId);

    const deleteAgain = await api(
      fx.server.baseUrl,
      "DELETE",
      `/api/v1/workspaces/${fx.workspaceId}/avatars/${avatarId}/computers/${targetId}`,
      { cookie: fx.owner.cookie, csrf: fx.owner.csrfToken },
    );
    assert.equal(deleteAgain.status, 404);

    const heartbeat = await api(
      fx.server.baseUrl,
      "POST",
      `/api/v1/workspaces/${fx.workspaceId}/avatars/${avatarId}/computers/${targetId}/heartbeat`,
      { cookie: fx.owner.cookie, csrf: fx.owner.csrfToken, body: { status: "online" } },
    );
    assert.equal(heartbeat.status, 404);
    const takeover = await api(
      fx.server.baseUrl,
      "POST",
      `/api/v1/workspaces/${fx.workspaceId}/avatars/${avatarId}/computers/${targetId}/takeover`,
      { cookie: fx.owner.cookie, csrf: fx.owner.csrfToken },
    );
    assert.equal(takeover.status, 404);
    const release = await api(
      fx.server.baseUrl,
      "POST",
      `/api/v1/workspaces/${fx.workspaceId}/avatars/${avatarId}/computers/${targetId}/release`,
      { cookie: fx.owner.cookie, csrf: fx.owner.csrfToken },
    );
    assert.equal(release.status, 404);
    const deleteUnknown = await api(
      fx.server.baseUrl,
      "DELETE",
      `/api/v1/workspaces/${fx.workspaceId}/avatars/${avatarId}/computers/cmp_missing`,
      { cookie: fx.owner.cookie, csrf: fx.owner.csrfToken },
    );
    assert.equal(deleteUnknown.status, 404);
  });

  it("enforces RBAC, CSRF, Avatar/workspace scoping and input validation", async () => {
    const avatarA = await createAvatar(fx.server, fx.owner, fx.workspaceId, "Scoping Alpha");
    const avatarB = await createAvatar(fx.server, fx.owner, fx.workspaceId, "Scoping Beta");

    const created = await api<ComputerBody>(
      fx.server.baseUrl,
      "POST",
      `/api/v1/workspaces/${fx.workspaceId}/avatars/${avatarA}/computers`,
      {
        cookie: fx.owner.cookie,
        csrf: fx.owner.csrfToken,
        body: { label: "Alpha host", kind: "worktree", rootPath: "D:/work/alpha" },
      },
    );
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const computerId = created.body.computer.id;

    // Viewer may read but is refused every write.
    const viewerList = await api<ListBody>(
      fx.server.baseUrl,
      "GET",
      `/api/v1/workspaces/${fx.workspaceId}/avatars/${avatarA}/computers`,
      { cookie: fx.viewer.cookie },
    );
    assert.equal(viewerList.status, 200);
    assert.equal(viewerList.body.count, 1);

    const viewerRegister = await api(
      fx.server.baseUrl,
      "POST",
      `/api/v1/workspaces/${fx.workspaceId}/avatars/${avatarA}/computers`,
      { cookie: fx.viewer.cookie, csrf: fx.viewer.csrfToken, body: { label: "Viewer host" } },
    );
    assert.equal(viewerRegister.status, 403);
    const viewerHeartbeat = await api(
      fx.server.baseUrl,
      "POST",
      `/api/v1/workspaces/${fx.workspaceId}/avatars/${avatarA}/computers/${computerId}/heartbeat`,
      { cookie: fx.viewer.cookie, csrf: fx.viewer.csrfToken, body: { status: "online" } },
    );
    assert.equal(viewerHeartbeat.status, 403);
    const viewerTakeover = await api(
      fx.server.baseUrl,
      "POST",
      `/api/v1/workspaces/${fx.workspaceId}/avatars/${avatarA}/computers/${computerId}/takeover`,
      { cookie: fx.viewer.cookie, csrf: fx.viewer.csrfToken },
    );
    assert.equal(viewerTakeover.status, 403);
    const viewerRelease = await api(
      fx.server.baseUrl,
      "POST",
      `/api/v1/workspaces/${fx.workspaceId}/avatars/${avatarA}/computers/${computerId}/release`,
      { cookie: fx.viewer.cookie, csrf: fx.viewer.csrfToken },
    );
    assert.equal(viewerRelease.status, 403);
    const viewerDelete = await api(
      fx.server.baseUrl,
      "DELETE",
      `/api/v1/workspaces/${fx.workspaceId}/avatars/${avatarA}/computers/${computerId}`,
      { cookie: fx.viewer.cookie, csrf: fx.viewer.csrfToken },
    );
    assert.equal(viewerDelete.status, 403);

    // CSRF is enforced on every mutation for cookie sessions.
    const noCsrfRegister = await api(
      fx.server.baseUrl,
      "POST",
      `/api/v1/workspaces/${fx.workspaceId}/avatars/${avatarA}/computers`,
      { cookie: fx.owner.cookie, body: { label: "No CSRF" } },
    );
    assert.equal(noCsrfRegister.status, 403);
    const wrongCsrfRegister = await api(
      fx.server.baseUrl,
      "POST",
      `/api/v1/workspaces/${fx.workspaceId}/avatars/${avatarA}/computers`,
      { cookie: fx.owner.cookie, csrf: "wrong-token", body: { label: "Wrong CSRF" } },
    );
    assert.equal(wrongCsrfRegister.status, 403);
    const noCsrfHeartbeat = await api(
      fx.server.baseUrl,
      "POST",
      `/api/v1/workspaces/${fx.workspaceId}/avatars/${avatarA}/computers/${computerId}/heartbeat`,
      { cookie: fx.owner.cookie, body: { status: "online" } },
    );
    assert.equal(noCsrfHeartbeat.status, 403);
    const noCsrfTakeover = await api(
      fx.server.baseUrl,
      "POST",
      `/api/v1/workspaces/${fx.workspaceId}/avatars/${avatarA}/computers/${computerId}/takeover`,
      { cookie: fx.owner.cookie },
    );
    assert.equal(noCsrfTakeover.status, 403);
    const noCsrfRelease = await api(
      fx.server.baseUrl,
      "POST",
      `/api/v1/workspaces/${fx.workspaceId}/avatars/${avatarA}/computers/${computerId}/release`,
      { cookie: fx.owner.cookie },
    );
    assert.equal(noCsrfRelease.status, 403);
    const noCsrfDelete = await api(
      fx.server.baseUrl,
      "DELETE",
      `/api/v1/workspaces/${fx.workspaceId}/avatars/${avatarA}/computers/${computerId}`,
      { cookie: fx.owner.cookie },
    );
    assert.equal(noCsrfDelete.status, 403);

    // Unauthenticated reads are 401, not 403 or 404.
    const anonymousList = await api(
      fx.server.baseUrl,
      "GET",
      `/api/v1/workspaces/${fx.workspaceId}/avatars/${avatarA}/computers`,
    );
    assert.equal(anonymousList.status, 401);

    // A computer owned by Avatar A is invisible under Avatar B.
    const siblingList = await api<ListBody>(
      fx.server.baseUrl,
      "GET",
      `/api/v1/workspaces/${fx.workspaceId}/avatars/${avatarB}/computers`,
      { cookie: fx.owner.cookie },
    );
    assert.equal(siblingList.status, 200);
    assert.deepEqual(siblingList.body, { computers: [], count: 0 });
    const siblingHeartbeat = await api(
      fx.server.baseUrl,
      "POST",
      `/api/v1/workspaces/${fx.workspaceId}/avatars/${avatarB}/computers/${computerId}/heartbeat`,
      { cookie: fx.owner.cookie, csrf: fx.owner.csrfToken, body: { status: "online" } },
    );
    assert.equal(siblingHeartbeat.status, 404);
    const siblingTakeover = await api(
      fx.server.baseUrl,
      "POST",
      `/api/v1/workspaces/${fx.workspaceId}/avatars/${avatarB}/computers/${computerId}/takeover`,
      { cookie: fx.owner.cookie, csrf: fx.owner.csrfToken },
    );
    assert.equal(siblingTakeover.status, 404);
    const siblingRelease = await api(
      fx.server.baseUrl,
      "POST",
      `/api/v1/workspaces/${fx.workspaceId}/avatars/${avatarB}/computers/${computerId}/release`,
      { cookie: fx.owner.cookie, csrf: fx.owner.csrfToken },
    );
    assert.equal(siblingRelease.status, 404);
    const siblingDelete = await api(
      fx.server.baseUrl,
      "DELETE",
      `/api/v1/workspaces/${fx.workspaceId}/avatars/${avatarB}/computers/${computerId}`,
      { cookie: fx.owner.cookie, csrf: fx.owner.csrfToken },
    );
    assert.equal(siblingDelete.status, 404);

    // Cross-workspace and unknown Avatars are 404 on every route.
    const foreignList = await api(
      fx.server.baseUrl,
      "GET",
      `/api/v1/workspaces/${fx.otherWorkspaceId}/avatars/${avatarA}/computers`,
      { cookie: fx.owner.cookie },
    );
    assert.equal(foreignList.status, 404);
    const foreignRegister = await api(
      fx.server.baseUrl,
      "POST",
      `/api/v1/workspaces/${fx.otherWorkspaceId}/avatars/${avatarA}/computers`,
      { cookie: fx.owner.cookie, csrf: fx.owner.csrfToken, body: { label: "Foreign workspace" } },
    );
    assert.equal(foreignRegister.status, 404);
    const foreignAvatarInMain = await api(
      fx.server.baseUrl,
      "GET",
      `/api/v1/workspaces/${fx.workspaceId}/avatars/${fx.foreignAvatarId}/computers`,
      { cookie: fx.owner.cookie },
    );
    assert.equal(foreignAvatarInMain.status, 404);
    const foreignRegisterInMain = await api(
      fx.server.baseUrl,
      "POST",
      `/api/v1/workspaces/${fx.workspaceId}/avatars/${fx.foreignAvatarId}/computers`,
      { cookie: fx.owner.cookie, csrf: fx.owner.csrfToken, body: { label: "Foreign avatar" } },
    );
    assert.equal(foreignRegisterInMain.status, 404);
    const unknownAvatarList = await api(
      fx.server.baseUrl,
      "GET",
      `/api/v1/workspaces/${fx.workspaceId}/avatars/avt_missing/computers`,
      { cookie: fx.owner.cookie },
    );
    assert.equal(unknownAvatarList.status, 404);

    // The foreign Avatar's own registry cannot reach the main workspace's computer.
    const foreignHeartbeat = await api(
      fx.server.baseUrl,
      "POST",
      `/api/v1/workspaces/${fx.otherWorkspaceId}/avatars/${fx.foreignAvatarId}/computers/${computerId}/heartbeat`,
      { cookie: fx.owner.cookie, csrf: fx.owner.csrfToken, body: { status: "online" } },
    );
    assert.equal(foreignHeartbeat.status, 404);
    const foreignTakeover = await api(
      fx.server.baseUrl,
      "POST",
      `/api/v1/workspaces/${fx.otherWorkspaceId}/avatars/${fx.foreignAvatarId}/computers/${computerId}/takeover`,
      { cookie: fx.owner.cookie, csrf: fx.owner.csrfToken },
    );
    assert.equal(foreignTakeover.status, 404);
    const foreignRelease = await api(
      fx.server.baseUrl,
      "POST",
      `/api/v1/workspaces/${fx.otherWorkspaceId}/avatars/${fx.foreignAvatarId}/computers/${computerId}/release`,
      { cookie: fx.owner.cookie, csrf: fx.owner.csrfToken },
    );
    assert.equal(foreignRelease.status, 404);
    const foreignDelete = await api(
      fx.server.baseUrl,
      "DELETE",
      `/api/v1/workspaces/${fx.otherWorkspaceId}/avatars/${fx.foreignAvatarId}/computers/${computerId}`,
      { cookie: fx.owner.cookie, csrf: fx.owner.csrfToken },
    );
    assert.equal(foreignDelete.status, 404);

    // Register validation: label, kind, rootPath and capabilities.
    const registerInvalid = (body: unknown) =>
      api(
        fx.server.baseUrl,
        "POST",
        `/api/v1/workspaces/${fx.workspaceId}/avatars/${avatarA}/computers`,
        { cookie: fx.owner.cookie, csrf: fx.owner.csrfToken, body },
      );
    assert.equal((await registerInvalid({})).status, 400);
    assert.equal((await registerInvalid({ label: "" })).status, 400);
    assert.equal((await registerInvalid({ label: "   " })).status, 400);
    assert.equal((await registerInvalid({ label: 42 })).status, 400);
    assert.equal((await registerInvalid({ label: "x".repeat(121) })).status, 400);
    assert.equal((await registerInvalid({ label: "x", kind: "cloud" })).status, 400);
    assert.equal((await registerInvalid({ label: "x", kind: 42 })).status, 400);
    assert.equal((await registerInvalid({ label: "x", rootPath: "d".repeat(1001) })).status, 400);
    assert.equal((await registerInvalid({ label: "x", rootPath: 7 })).status, 400);
    assert.equal((await registerInvalid({ label: "x", capabilities: "code" })).status, 400);
    assert.equal((await registerInvalid({ label: "x", capabilities: [1] })).status, 400);
    assert.equal((await registerInvalid({ label: "x", capabilities: ["  "] })).status, 400);
    assert.equal(
      (await registerInvalid({ label: "x", capabilities: Array.from({ length: 33 }, (_, i) => `c${i}`) }))
        .status,
      400,
    );

    // Boundary values that are valid are accepted.
    const maxLabel = await registerInvalid({ label: "x".repeat(120), capabilities: [] });
    assert.equal(maxLabel.status, 201, JSON.stringify(maxLabel.body));
    const maxPath = await registerInvalid({ label: "Long path", rootPath: "d".repeat(1000) });
    assert.equal(maxPath.status, 201, JSON.stringify(maxPath.body));

    // None of the rejected or stray calls mutated the original computer.
    const finalList = await api<ListBody>(
      fx.server.baseUrl,
      "GET",
      `/api/v1/workspaces/${fx.workspaceId}/avatars/${avatarA}/computers`,
      { cookie: fx.viewer.cookie },
    );
    assert.equal(finalList.status, 200);
    assert.equal(finalList.body.count, 3);
    assert.deepEqual(finalList.body.computers[0], created.body.computer);
  });
});
