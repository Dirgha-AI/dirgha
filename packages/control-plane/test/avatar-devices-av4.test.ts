/**
 * Connected-device (AV4) registry and SSH-config import API over real HTTP:
 * device kinds, structured capabilities, owner scoping, leases, revocation,
 * preview/confirm import, dangerous-option rejection and no key-material
 * storage.
 */

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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

interface Fixture {
  server: TestServer;
  owner: AuthSession;
  viewer: AuthSession;
  workspaceId: string;
  otherWorkspaceId: string;
}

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
        instructions: "Use the registered devices.",
        model: "dirgha-fast",
      },
    },
  );
  assert.equal(result.status, 201, `create avatar: ${JSON.stringify(result.body)}`);
  return result.body.avatar.id;
}

function sshPreviewPath(wid: string, aid: string): string {
  return `/api/v1/workspaces/${wid}/avatars/${aid}/computers/ssh-import/preview`;
}
function sshConfirmPath(wid: string, aid: string): string {
  return `/api/v1/workspaces/${wid}/avatars/${aid}/computers/ssh-import/confirm`;
}
function leasePath(wid: string, aid: string, cid: string): string {
  return `/api/v1/workspaces/${wid}/avatars/${aid}/computers/${cid}/lease`;
}
function leaseReleasePath(wid: string, aid: string, cid: string): string {
  return `/api/v1/workspaces/${wid}/avatars/${aid}/computers/${cid}/lease/release`;
}
function revokePath(wid: string, aid: string, cid: string): string {
  return `/api/v1/workspaces/${wid}/avatars/${aid}/computers/${cid}/revoke`;
}

const SSH_CONFIG = [
  "# global defaults",
  "ServerAliveInterval 30",
  "Host web1 !web-bad",
  "  HostName 10.0.0.5",
  "  Port 2222",
  "  User deploy",
  '  IdentityFile "~/.ssh/id ed25519"',
  "  ProxyJump bastion",
  "Host web2",
  "  HostName 10.0.0.6",
  "  User deploy",
  'Host "quoted-host"',
  '  HostName "quoted.example.test"',
  "  User quoteduser",
  "Host bare",
  "  HostName bare.example.test",
  "Host *",
  "  User fallback",
  "Host bad-proxy",
  "  HostName 10.0.0.9",
  "  ProxyCommand ssh -W %h:%p bastion",
  "Host strict-no",
  "  HostName 10.0.0.10",
  "  StrictHostKeyChecking no",
  "Host bad-port",
  "  HostName 10.0.0.11",
  "  Port 99999",
  "Include ~/.ssh/extra",
  'Match exec "echo hi"',
  "  User evil",
  "Host after-match",
  "  HostName after.example.test",
  'Host "unterminated',
].join("\n");

describe("connected devices (AV4)", () => {
  let fx: Fixture;

  before(async () => {
    const server = await startTestServer();
    const suffix = randomUUID().slice(0, 8);
    const owner = await registerUser(server, `owner-${suffix}@example.test`, { name: "Owner" });
    const workspace = await createWorkspace(server, owner, "AV4 Devices WS");
    const viewer = await registerUser(server, `viewer-${suffix}@example.test`, { name: "Viewer" });
    await addMemberOrFail(server, owner, workspace.id, viewer.user.email, "viewer");
    const other = await createWorkspace(server, owner, "AV4 Other WS");
    fx = { server, owner, viewer, workspaceId: workspace.id, otherWorkspaceId: other.id };
  });

  after(async () => {
    await fx.server.close();
  });

  it("registers device kinds with structured capabilities, owner and sanitized connection refs", async () => {
    const avatarId = await createAvatar(fx.server, fx.owner, fx.workspaceId, "Device Kinds");
    const base = `/api/v1/workspaces/${fx.workspaceId}/avatars/${avatarId}/computers`;

    const gpu = await api<{ computer: ComputerDto }>(fx.server.baseUrl, "POST", base, {
      cookie: fx.owner.cookie,
      csrf: fx.owner.csrfToken,
      body: {
        label: "Training GPU",
        kind: "gpu",
        rootPath: "/srv/train",
        capabilities: { arch: "x86_64", gpu: "A100-80GB", tools: ["cuda", "python"] },
        connection: {
          host: "gpu-01.internal",
          port: 2222,
          user: "trainer",
          identityFile: "~/.ssh/id_ed25519",
          proxyJump: "bastion",
        },
      },
    });
    assert.equal(gpu.status, 201, JSON.stringify(gpu.body));
    const row = gpu.body.computer;
    assert.equal(row.kind, "gpu");
    assert.equal(row.status, "offline");
    assert.equal(row.ownerId, fx.owner.user.id);
    assert.equal(row.arch, "x86_64");
    assert.equal(row.gpu, "A100-80GB");
    assert.deepEqual(row.tools, ["cuda", "python"]);
    assert.equal(row.connection?.host, "gpu-01.internal");
    assert.equal(row.connection?.port, 2222);
    assert.equal(row.connection?.identityFile, "~/.ssh/id_ed25519");
    assert.equal(row.connection?.source, "manual");
    assert.equal("privateKey" in (row.connection ?? {}), false);

    for (const kind of ["laptop", "workstation", "server", "robot"]) {
      const created = await api<{ computer: ComputerDto }>(fx.server.baseUrl, "POST", base, {
        cookie: fx.owner.cookie,
        csrf: fx.owner.csrfToken,
        body: { label: `Device ${kind}`, kind, arch: "arm64", tools: ["git"] },
      });
      assert.equal(created.status, 201, JSON.stringify(created.body));
      assert.equal(created.body.computer.kind, kind);
      assert.equal(created.body.computer.arch, "arm64");
      assert.deepEqual(created.body.computer.tools, ["git"]);
    }

    // Private key material and unknown connection keys are rejected.
    const keyRejected = await api(fx.server.baseUrl, "POST", base, {
      cookie: fx.owner.cookie,
      csrf: fx.owner.csrfToken,
      body: {
        label: "Bad connection",
        kind: "server",
        connection: { host: "h.example.test", privateKey: "-----BEGIN PRIVATE KEY-----" },
      },
    });
    assert.equal(keyRejected.status, 400);
    const keyInPath = await api(fx.server.baseUrl, "POST", base, {
      cookie: fx.owner.cookie,
      csrf: fx.owner.csrfToken,
      body: {
        label: "Bad identity",
        kind: "server",
        connection: { host: "h.example.test", identityFile: "-----BEGIN PRIVATE KEY-----" },
      },
    });
    assert.equal(keyInPath.status, 400);
    const badHost = await api(fx.server.baseUrl, "POST", base, {
      cookie: fx.owner.cookie,
      csrf: fx.owner.csrfToken,
      body: { label: "Bad host", kind: "server", connection: { host: "-oProxyCommand=x" } },
    });
    assert.equal(badHost.status, 400);

    // Viewer cannot register; cross-workspace reads are 404.
    const viewerRegister = await api(fx.server.baseUrl, "POST", base, {
      cookie: fx.viewer.cookie,
      csrf: fx.viewer.csrfToken,
      body: { label: "Viewer device", kind: "laptop" },
    });
    assert.equal(viewerRegister.status, 403);
    const crossWorkspace = await api(
      fx.server.baseUrl,
      "GET",
      `/api/v1/workspaces/${fx.otherWorkspaceId}/avatars/${avatarId}/computers`,
      { cookie: fx.owner.cookie },
    );
    assert.equal(crossWorkspace.status, 404);
  });

  it("leases a device, renews, refuses conflicts, releases and expires", async () => {
    const avatarId = await createAvatar(fx.server, fx.owner, fx.workspaceId, "Lease Tester");
    const base = `/api/v1/workspaces/${fx.workspaceId}/avatars/${avatarId}/computers`;
    const created = await api<{ computer: ComputerDto }>(fx.server.baseUrl, "POST", base, {
      cookie: fx.owner.cookie,
      csrf: fx.owner.csrfToken,
      body: { label: "Lease laptop", kind: "laptop", capabilities: { arch: "arm64" } },
    });
    assert.equal(created.status, 201);
    const cid = created.body.computer.id;

    const leased = await api<{ computer: ComputerDto }>(
      fx.server.baseUrl,
      "POST",
      leasePath(fx.workspaceId, avatarId, cid),
      { cookie: fx.owner.cookie, csrf: fx.owner.csrfToken, body: { owner: "agent-a", ttlMs: 60_000 } },
    );
    assert.equal(leased.status, 200, JSON.stringify(leased.body));
    assert.equal(leased.body.computer.status, "busy");
    assert.equal(leased.body.computer.leaseOwner, "agent-a");
    const firstExpiry = Date.parse(leased.body.computer.leaseExpiresAt as string);
    assert.ok(firstExpiry > Date.now());

    const conflict = await api(
      fx.server.baseUrl,
      "POST",
      leasePath(fx.workspaceId, avatarId, cid),
      { cookie: fx.owner.cookie, csrf: fx.owner.csrfToken, body: { owner: "agent-b" } },
    );
    assert.equal(conflict.status, 409);

    const renewed = await api<{ computer: ComputerDto }>(
      fx.server.baseUrl,
      "POST",
      leasePath(fx.workspaceId, avatarId, cid),
      { cookie: fx.owner.cookie, csrf: fx.owner.csrfToken, body: { owner: "agent-a", ttlMs: 120_000 } },
    );
    assert.equal(renewed.status, 200);
    assert.ok(Date.parse(renewed.body.computer.leaseExpiresAt as string) > firstExpiry);

    const wrongHeartbeat = await api(
      fx.server.baseUrl,
      "POST",
      `${base}/${cid}/heartbeat`,
      { cookie: fx.owner.cookie, csrf: fx.owner.csrfToken, body: { status: "online", leaseOwner: "agent-b" } },
    );
    assert.equal(wrongHeartbeat.status, 409);
    const ownerHeartbeat = await api<{ computer: ComputerDto }>(
      fx.server.baseUrl,
      "POST",
      `${base}/${cid}/heartbeat`,
      { cookie: fx.owner.cookie, csrf: fx.owner.csrfToken, body: { status: "busy", leaseOwner: "agent-a" } },
    );
    assert.equal(ownerHeartbeat.status, 200);
    assert.equal(ownerHeartbeat.body.computer.leaseOwner, "agent-a");

    const wrongRelease = await api(
      fx.server.baseUrl,
      "POST",
      leaseReleasePath(fx.workspaceId, avatarId, cid),
      { cookie: fx.owner.cookie, csrf: fx.owner.csrfToken, body: { owner: "agent-b" } },
    );
    assert.equal(wrongRelease.status, 409);
    const released = await api<{ computer: ComputerDto }>(
      fx.server.baseUrl,
      "POST",
      leaseReleasePath(fx.workspaceId, avatarId, cid),
      { cookie: fx.owner.cookie, csrf: fx.owner.csrfToken, body: { owner: "agent-a" } },
    );
    assert.equal(released.status, 200);
    assert.equal(released.body.computer.leaseOwner, null);
    assert.equal(released.body.computer.leaseExpiresAt, null);
    assert.equal(released.body.computer.status, "online");

    // Expired lease is reclaimable by another owner (store-level clock check).
    const { acquireAvatarComputerLease } = await import("../src/avatars/computer-store.ts");
    const now = new Date().toISOString();
    const shortLease = acquireAvatarComputerLease(fx.server.repo, fx.workspaceId, avatarId, cid, {
      owner: "agent-a",
      ttlMs: 1_000,
      nowIso: now,
    });
    assert.equal(shortLease?.leaseOwner, "agent-a");
    const future = new Date(Date.parse(now) + 5_000).toISOString();
    const reclaimed = acquireAvatarComputerLease(fx.server.repo, fx.workspaceId, avatarId, cid, {
      owner: "agent-b",
      ttlMs: 30_000,
      nowIso: future,
    });
    assert.equal(reclaimed?.leaseOwner, "agent-b");
    assert.equal(reclaimed?.status, "busy");

    // Viewer and missing CSRF are refused on lease routes.
    const viewerLease = await api(
      fx.server.baseUrl,
      "POST",
      leasePath(fx.workspaceId, avatarId, cid),
      { cookie: fx.viewer.cookie, csrf: fx.viewer.csrfToken, body: { owner: "viewer" } },
    );
    assert.equal(viewerLease.status, 403);
    const noCsrf = await api(
      fx.server.baseUrl,
      "POST",
      leasePath(fx.workspaceId, avatarId, cid),
      {
        cookie: fx.owner.cookie,
        body: { owner: "owner" },
      },
    );
    assert.equal(noCsrf.status, 403);
  });

  it("revokes a device terminally and refuses later heartbeats, leases and takeovers", async () => {
    const avatarId = await createAvatar(fx.server, fx.owner, fx.workspaceId, "Revoke Tester");
    const base = `/api/v1/workspaces/${fx.workspaceId}/avatars/${avatarId}/computers`;
    const created = await api<{ computer: ComputerDto }>(fx.server.baseUrl, "POST", base, {
      cookie: fx.owner.cookie,
      csrf: fx.owner.csrfToken,
      body: { label: "Revoke me", kind: "robot" },
    });
    assert.equal(created.status, 201);
    const cid = created.body.computer.id;

    const revoked = await api<{ computer: ComputerDto }>(
      fx.server.baseUrl,
      "POST",
      revokePath(fx.workspaceId, avatarId, cid),
      { cookie: fx.owner.cookie, csrf: fx.owner.csrfToken },
    );
    assert.equal(revoked.status, 200);
    assert.equal(revoked.body.computer.status, "revoked");
    assert.equal(typeof revoked.body.computer.revokedAt, "string");
    const revokedAt = revoked.body.computer.revokedAt;

    const revokedAgain = await api<{ computer: ComputerDto }>(
      fx.server.baseUrl,
      "POST",
      revokePath(fx.workspaceId, avatarId, cid),
      { cookie: fx.owner.cookie, csrf: fx.owner.csrfToken },
    );
    assert.equal(revokedAgain.status, 200);
    assert.equal(revokedAgain.body.computer.revokedAt, revokedAt, "revoke is idempotent");

    for (const [path, body] of [
      [`${base}/${cid}/heartbeat`, { status: "online" }],
      [leasePath(fx.workspaceId, avatarId, cid), { owner: "agent-a" }],
      [leaseReleasePath(fx.workspaceId, avatarId, cid), { owner: "agent-a" }],
      [`${base}/${cid}/takeover`, {}],
      [`${base}/${cid}/release`, {}],
    ] as const) {
      const refused = await api(fx.server.baseUrl, "POST", path, {
        cookie: fx.owner.cookie,
        csrf: fx.owner.csrfToken,
        body,
      });
      assert.equal(refused.status, 409, `${path} should refuse revoked device`);
    }
    const viewerRevoke = await api(
      fx.server.baseUrl,
      "POST",
      revokePath(fx.workspaceId, avatarId, cid),
      { cookie: fx.viewer.cookie, csrf: fx.viewer.csrfToken },
    );
    assert.equal(viewerRevoke.status, 403);
  });

  it("previews and explicitly confirms SSH config import without storing key material", async () => {
    const avatarId = await createAvatar(fx.server, fx.owner, fx.workspaceId, "SSH Import");
    const base = `/api/v1/workspaces/${fx.workspaceId}/avatars/${avatarId}/computers`;

    const preview = await api<{
      candidates: Array<Record<string, unknown>>;
      rejected: Array<{ alias: string; reasons: string[] }>;
      warnings: Array<{ code: string }>;
      count: number;
      requiresConfirmation: boolean;
      source: { kind: string };
    }>(fx.server.baseUrl, "POST", sshPreviewPath(fx.workspaceId, avatarId), {
      cookie: fx.owner.cookie,
      csrf: fx.owner.csrfToken,
      body: { configText: SSH_CONFIG },
    });
    assert.equal(preview.status, 200, JSON.stringify(preview.body));
    assert.equal(preview.body.requiresConfirmation, true);
    assert.equal(preview.body.source.kind, "inline");
    assert.equal(preview.body.count, preview.body.candidates.length);
    const aliases = preview.body.candidates.map((candidate) => candidate.alias);
    assert.deepEqual(aliases, ["web1", "web2", "quoted-host", "bare", "after-match"]);
    const web1 = preview.body.candidates.find((candidate) => candidate.alias === "web1");
    assert.equal(web1?.host, "10.0.0.5");
    assert.equal(web1?.port, 2222);
    assert.equal(web1?.user, "deploy");
    assert.equal(web1?.identityFile, "~/.ssh/id ed25519");
    assert.equal(web1?.proxyJump, "bastion");
    const bare = preview.body.candidates.find((candidate) => candidate.alias === "bare");
    assert.equal(bare?.host, "bare.example.test");
    assert.equal(bare?.user, "fallback");
    assert.equal(bare?.port, 22);
    const quoted = preview.body.candidates.find((candidate) => candidate.alias === "quoted-host");
    assert.equal(quoted?.host, "quoted.example.test");
    assert.equal(quoted?.user, "quoteduser");

    const rejected = new Map(preview.body.rejected.map((entry) => [entry.alias, entry.reasons]));
    assert.ok(rejected.get("bad-proxy")?.includes("dangerous_option:proxycommand"));
    assert.ok(rejected.get("strict-no")?.includes("dangerous_option:stricthostkeychecking"));
    assert.ok(rejected.get("bad-port")?.includes("invalid_port"));
    const warningCodes = preview.body.warnings.map((warning) => warning.code);
    assert.ok(warningCodes.includes("include_unsupported"));
    assert.ok(warningCodes.includes("match_exec_rejected"));
    assert.ok(warningCodes.includes("invalid_quote"));

    // Preview never creates registry rows.
    const beforeConfirm = await api<{ count: number }>(fx.server.baseUrl, "GET", base, {
      cookie: fx.viewer.cookie,
    });
    assert.equal(beforeConfirm.body.count, 0);

    // Confirm requires an explicit true and rejects raw key material fields.
    const noConfirm = await api(fx.server.baseUrl, "POST", sshConfirmPath(fx.workspaceId, avatarId), {
      cookie: fx.owner.cookie,
      csrf: fx.owner.csrfToken,
      body: { configText: SSH_CONFIG },
    });
    assert.equal(noConfirm.status, 400);
    const falseConfirm = await api(fx.server.baseUrl, "POST", sshConfirmPath(fx.workspaceId, avatarId), {
      cookie: fx.owner.cookie,
      csrf: fx.owner.csrfToken,
      body: { configText: SSH_CONFIG, confirm: false },
    });
    assert.equal(falseConfirm.status, 400);
    const keyBody = await api(fx.server.baseUrl, "POST", sshConfirmPath(fx.workspaceId, avatarId), {
      cookie: fx.owner.cookie,
      csrf: fx.owner.csrfToken,
      body: {
        configText: SSH_CONFIG,
        confirm: true,
        privateKey: "-----BEGIN PRIVATE KEY-----",
      },
    });
    assert.equal(keyBody.status, 400);

    const confirmed = await api<{
      imported: ComputerDto[];
      skipped: Array<{ alias: string; reason: string }>;
      count: number;
    }>(fx.server.baseUrl, "POST", sshConfirmPath(fx.workspaceId, avatarId), {
      cookie: fx.owner.cookie,
      csrf: fx.owner.csrfToken,
      body: { configText: SSH_CONFIG, confirm: true, hosts: ["web1", "bare", "missing"], kind: "workstation" },
    });
    assert.equal(confirmed.status, 201, JSON.stringify(confirmed.body));
    assert.equal(confirmed.body.count, 2);
    assert.deepEqual(
      confirmed.body.imported.map((computer) => computer.label),
      ["web1", "bare"],
    );
    assert.equal(confirmed.body.imported[0]?.kind, "workstation");
    assert.equal(confirmed.body.imported[0]?.ownerId, fx.owner.user.id);
    assert.equal(confirmed.body.imported[0]?.connection?.host, "10.0.0.5");
    assert.equal(confirmed.body.imported[0]?.connection?.identityFile, "~/.ssh/id ed25519");
    assert.equal(confirmed.body.imported[0]?.connection?.source, "ssh-config");
    assert.ok(confirmed.body.skipped.some((entry) => entry.alias === "missing"));
    assert.ok(!JSON.stringify(confirmed.body).includes("PRIVATE KEY"));

    // Stored connection JSON is sanitized and holds no key bytes.
    const stored = fx.server.repo.db
      .prepare("SELECT connection_json FROM avatar_computers WHERE id = ?")
      .get(confirmed.body.imported[0]?.id) as { connection_json: string };
    assert.ok(!stored.connection_json.includes("PRIVATE KEY"));
    assert.equal(JSON.parse(stored.connection_json).identityFile, "~/.ssh/id ed25519");

    const again = await api<{
      imported: ComputerDto[];
      skipped: Array<{ alias: string; reason: string }>;
      count: number;
    }>(fx.server.baseUrl, "POST", sshConfirmPath(fx.workspaceId, avatarId), {
      cookie: fx.owner.cookie,
      csrf: fx.owner.csrfToken,
      body: { configText: SSH_CONFIG, confirm: true, hosts: ["web1", "bare"] },
    });
    assert.equal(again.status, 200);
    assert.equal(again.body.count, 0);
    assert.deepEqual(
      again.body.skipped.map((entry) => entry.reason),
      ["duplicate", "duplicate"],
    );

    // configPath is read from the home/tmp scope and rejected elsewhere.
    const dir = mkdtempSync(join(tmpdir(), "dirgha-ssh-config-"));
    try {
      const configPath = join(dir, "config");
      writeFileSync(configPath, "Host filehost\n  HostName file.example.test\n", "utf8");
      const fromPath = await api<{ candidates: Array<{ alias: string }> }>(
        fx.server.baseUrl,
        "POST",
        sshPreviewPath(fx.workspaceId, avatarId),
        { cookie: fx.owner.cookie, csrf: fx.owner.csrfToken, body: { configPath } },
      );
      assert.equal(fromPath.status, 200, JSON.stringify(fromPath.body));
      assert.deepEqual(fromPath.body.candidates.map((candidate) => candidate.alias), ["filehost"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    const outside = await api(fx.server.baseUrl, "POST", sshPreviewPath(fx.workspaceId, avatarId), {
      cookie: fx.owner.cookie,
      csrf: fx.owner.csrfToken,
      body: { configPath: "/etc/hosts" },
    });
    assert.equal(outside.status, 400);

    // Viewer / CSRF edges on import routes.
    const viewerPreview = await api(fx.server.baseUrl, "POST", sshPreviewPath(fx.workspaceId, avatarId), {
      cookie: fx.viewer.cookie,
      csrf: fx.viewer.csrfToken,
      body: { configText: SSH_CONFIG },
    });
    assert.equal(viewerPreview.status, 403);
    const noCsrfConfirm = await api(fx.server.baseUrl, "POST", sshConfirmPath(fx.workspaceId, avatarId), {
      cookie: fx.owner.cookie,
      body: { configText: SSH_CONFIG, confirm: true },
    });
    assert.equal(noCsrfConfirm.status, 403);
  });
});
