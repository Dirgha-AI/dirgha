/**
 * Avatar core API over real HTTP (Wave 1, slice L1).
 *
 * Covers default seeding + list, create/get/patch/delete lifecycle,
 * instruction version history, RBAC + CSRF + workspace scoping, and request
 * validation. Each test boots the real app with a real session and workspace.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { api, startTestServer, type TestServer } from "./support.ts";
import { addMemberOrFail, createWorkspace, registerUser, type AuthSession } from "./auth-helpers.ts";
import { listAvatarTemplates } from "../src/avatars/templates.ts";

interface AvatarDto {
  id: string;
  workspaceId: string;
  name: string;
  role: string;
  instructions: string;
  instructionsVersion: number;
  model: string;
  roleModels: Record<string, string>;
  thinkingLevel: string;
  status: string;
  avatarColor: string;
  policyProfile: string;
  memoryScope: string;
  budgetCents: number;
  spentCents: number;
  capabilities: string[];
  templateId: string | null;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
  lastActiveAt: string | null;
}

interface VersionDto {
  id: string;
  avatarId: string;
  version: number;
  instructions: string;
  changedBy: string | null;
  changeNote: string | null;
  createdAt: string;
}

interface Fixture {
  server: TestServer;
  owner: AuthSession;
  workspaceId: string;
}

async function fixture(name = "Avatars"): Promise<Fixture> {
  const server = await startTestServer();
  const owner = await registerUser(server, "owner@example.com");
  const workspace = await createWorkspace(server, owner, name);
  return { server, owner, workspaceId: workspace.id };
}

const AVATAR_DTO_KEYS = [
  "id",
  "workspaceId",
  "name",
  "role",
  "instructions",
  "instructionsVersion",
  "model",
  "roleModels",
  "thinkingLevel",
  "status",
  "avatarColor",
  "policyProfile",
  "memoryScope",
  "budgetCents",
  "spentCents",
  "capabilities",
  "templateId",
  "createdBy",
  "createdAt",
  "updatedAt",
  "lastActiveAt",
].sort();

const VERSION_DTO_KEYS = [
  "id",
  "avatarId",
  "version",
  "instructions",
  "changedBy",
  "changeNote",
  "createdAt",
].sort();

const TEMPLATE_KEYS = [
  "id",
  "name",
  "role",
  "description",
  "instructions",
  "thinkingLevel",
  "policyProfile",
  "memoryScope",
  "capabilities",
  "avatarColor",
].sort();

describe("avatars core API", () => {
  it("seeds the three default avatars on first read and lists them in order", async () => {
    const fx = await fixture();
    try {
      const listed = await api<{ avatars: AvatarDto[]; count: number }>(
        fx.server.baseUrl,
        "GET",
        `/api/v1/workspaces/${fx.workspaceId}/avatars`,
        { cookie: fx.owner.cookie },
      );
      assert.equal(listed.status, 200, JSON.stringify(listed.body));
      assert.equal(listed.body.count, 3);
      assert.equal(listed.body.avatars.length, 3);
      assert.deepEqual(
        listed.body.avatars.map((avatar) => avatar.name),
        ["Dirgha Engineer", "Arniko Verifier", "Lokahi Policy Guard"],
      );
      assert.deepEqual(
        listed.body.avatars.map((avatar) => avatar.role),
        ["engineer", "security", "policy"],
      );
      assert.deepEqual(
        listed.body.avatars.map((avatar) => avatar.avatarColor),
        ["terracotta", "plum", "warm-olive"],
      );
      for (const avatar of listed.body.avatars) {
        assert.deepEqual(Object.keys(avatar).sort(), AVATAR_DTO_KEYS, "DTO has exact camelCase fields");
        assert.equal(avatar.workspaceId, fx.workspaceId);
        assert.ok(avatar.instructions.length > 0, "instructions come from DEFAULT_AGENTS.systemPrompt");
        assert.equal(avatar.instructionsVersion, 1);
        assert.equal(avatar.model.length > 0, true);
        assert.equal(avatar.thinkingLevel, "medium");
        assert.equal(avatar.status, "idle");
        assert.equal(avatar.policyProfile, "standard");
        assert.equal(avatar.memoryScope, "workspace");
        assert.equal(avatar.budgetCents, 0);
        assert.equal(avatar.spentCents, 0);
        assert.deepEqual(avatar.capabilities, []);
        assert.equal(avatar.templateId, null);
        assert.equal(avatar.createdBy, null);
        assert.equal(avatar.lastActiveAt, null);
        assert.equal(typeof avatar.createdAt, "string");
        assert.equal(avatar.updatedAt, avatar.createdAt);
        assert.equal("workspace_id" in (avatar as unknown as Record<string, unknown>), false);
        assert.equal("capabilities_json" in (avatar as unknown as Record<string, unknown>), false);
      }

      // Every seeded avatar has a version-1 instruction history row.
      const first = listed.body.avatars[0] as AvatarDto;
      const detail = await api<{ avatar: AvatarDto; versions: VersionDto[] }>(
        fx.server.baseUrl,
        "GET",
        `/api/v1/workspaces/${fx.workspaceId}/avatars/${first.id}`,
        { cookie: fx.owner.cookie },
      );
      assert.equal(detail.status, 200);
      assert.equal(detail.body.avatar.id, first.id);
      assert.equal(detail.body.versions.length, 1);
      assert.equal(detail.body.versions[0]?.version, 1);
      assert.equal(detail.body.versions[0]?.instructions, first.instructions);
      assert.equal(detail.body.versions[0]?.changedBy, null);
      assert.deepEqual(Object.keys(detail.body.versions[0] as unknown as Record<string, unknown>).sort(), VERSION_DTO_KEYS);

      // A second read does not reseed or reorder.
      const second = await api<{ avatars: AvatarDto[]; count: number }>(
        fx.server.baseUrl,
        "GET",
        `/api/v1/workspaces/${fx.workspaceId}/avatars`,
        { cookie: fx.owner.cookie },
      );
      assert.equal(second.status, 200);
      assert.equal(second.body.count, 3);
      assert.deepEqual(
        second.body.avatars.map((avatar) => avatar.id),
        listed.body.avatars.map((avatar) => avatar.id),
      );
    } finally {
      await fx.server.close();
    }
  });

  it("creates, inspects, patches fields and status, deletes, and 404s afterwards", async () => {
    const fx = await fixture();
    try {
      const created = await api<{ avatar: AvatarDto }>(
        fx.server.baseUrl,
        "POST",
        `/api/v1/workspaces/${fx.workspaceId}/avatars`,
        {
          body: {
            name: "Release Reviewer",
            role: "reviewer",
            systemPrompt: "Review every release before it ships.",
            model: "stub-model-large",
            thinkingLevel: "high",
            avatarColor: "plum",
            policyProfile: "strict",
            memoryScope: "agent",
            budgetCents: 250000,
            capabilities: ["release-review", "changelog"],
          },
          cookie: fx.owner.cookie,
          csrf: fx.owner.csrfToken,
        },
      );
      assert.equal(created.status, 201, `create returned ${created.status}: ${JSON.stringify(created.body)}`);
      const avatar = created.body.avatar;
      assert.deepEqual(Object.keys(avatar).sort(), AVATAR_DTO_KEYS);
      assert.equal(avatar.workspaceId, fx.workspaceId);
      assert.equal(avatar.name, "Release Reviewer");
      assert.equal(avatar.role, "reviewer");
      assert.equal(avatar.instructions, "Review every release before it ships.");
      assert.equal(avatar.instructionsVersion, 1);
      assert.equal(avatar.model, "stub-model-large");
      assert.equal(avatar.thinkingLevel, "high");
      assert.equal(avatar.status, "idle");
      assert.equal(avatar.avatarColor, "plum");
      assert.equal(avatar.policyProfile, "strict");
      assert.equal(avatar.memoryScope, "agent");
      assert.equal(avatar.budgetCents, 250000);
      assert.equal(avatar.spentCents, 0);
      assert.deepEqual(avatar.capabilities, ["release-review", "changelog"]);
      assert.equal(avatar.templateId, null);
      assert.equal(avatar.createdBy, fx.owner.user.id);
      assert.equal(avatar.lastActiveAt, null);
      assert.equal(typeof avatar.createdAt, "string");
      assert.equal(avatar.updatedAt, avatar.createdAt);

      const detail = await api<{ avatar: AvatarDto; versions: VersionDto[] }>(
        fx.server.baseUrl,
        "GET",
        `/api/v1/workspaces/${fx.workspaceId}/avatars/${avatar.id}`,
        { cookie: fx.owner.cookie },
      );
      assert.equal(detail.status, 200);
      assert.equal(detail.body.avatar.name, "Release Reviewer");
      assert.equal(detail.body.versions.length, 1);
      assert.equal(detail.body.versions[0]?.version, 1);
      assert.equal(detail.body.versions[0]?.instructions, "Review every release before it ships.");
      assert.equal(detail.body.versions[0]?.changedBy, fx.owner.user.id);
      assert.equal(detail.body.versions[0]?.changeNote, null);

      const patched = await api<{ avatar: AvatarDto }>(
        fx.server.baseUrl,
        "PATCH",
        `/api/v1/workspaces/${fx.workspaceId}/avatars/${avatar.id}`,
        {
          body: {
            name: "Release Approver",
            role: "security",
            model: "stub-model-v2",
            thinkingLevel: "low",
            status: "paused",
            avatarColor: "warm-olive",
            policyProfile: "standard",
            memoryScope: "workspace",
            budgetCents: 5000,
            capabilities: ["audit"],
          },
          cookie: fx.owner.cookie,
          csrf: fx.owner.csrfToken,
        },
      );
      assert.equal(patched.status, 200, JSON.stringify(patched.body));
      assert.equal(patched.body.avatar.name, "Release Approver");
      assert.equal(patched.body.avatar.role, "security");
      assert.equal(patched.body.avatar.model, "stub-model-v2");
      assert.equal(patched.body.avatar.thinkingLevel, "low");
      assert.equal(patched.body.avatar.status, "paused");
      assert.equal(patched.body.avatar.avatarColor, "warm-olive");
      assert.equal(patched.body.avatar.policyProfile, "standard");
      assert.equal(patched.body.avatar.memoryScope, "workspace");
      assert.equal(patched.body.avatar.budgetCents, 5000);
      assert.deepEqual(patched.body.avatar.capabilities, ["audit"]);
      assert.equal(patched.body.avatar.instructionsVersion, 1, "non-instruction edits do not bump version");

      const archived = await api<{ avatar: AvatarDto }>(
        fx.server.baseUrl,
        "PATCH",
        `/api/v1/workspaces/${fx.workspaceId}/avatars/${avatar.id}`,
        { body: { status: "archived" }, cookie: fx.owner.cookie, csrf: fx.owner.csrfToken },
      );
      assert.equal(archived.status, 200);
      assert.equal(archived.body.avatar.status, "archived");

      const reread = await api<{ avatar: AvatarDto }>(
        fx.server.baseUrl,
        "GET",
        `/api/v1/workspaces/${fx.workspaceId}/avatars/${avatar.id}`,
        { cookie: fx.owner.cookie },
      );
      assert.equal(reread.status, 200);
      assert.equal(reread.body.avatar.name, "Release Approver");
      assert.equal(reread.body.avatar.status, "archived");

      const deleted = await api<{ ok: boolean }>(
        fx.server.baseUrl,
        "DELETE",
        `/api/v1/workspaces/${fx.workspaceId}/avatars/${avatar.id}`,
        { cookie: fx.owner.cookie, csrf: fx.owner.csrfToken },
      );
      assert.equal(deleted.status, 200);
      assert.equal(deleted.body.ok, true);

      const goneGet = await api(
        fx.server.baseUrl,
        "GET",
        `/api/v1/workspaces/${fx.workspaceId}/avatars/${avatar.id}`,
        { cookie: fx.owner.cookie },
      );
      assert.equal(goneGet.status, 404);
      const gonePatch = await api(
        fx.server.baseUrl,
        "PATCH",
        `/api/v1/workspaces/${fx.workspaceId}/avatars/${avatar.id}`,
        { body: { name: "Ghost" }, cookie: fx.owner.cookie, csrf: fx.owner.csrfToken },
      );
      assert.equal(gonePatch.status, 404);
      const goneDelete = await api(
        fx.server.baseUrl,
        "DELETE",
        `/api/v1/workspaces/${fx.workspaceId}/avatars/${avatar.id}`,
        { cookie: fx.owner.cookie, csrf: fx.owner.csrfToken },
      );
      assert.equal(goneDelete.status, 404);

      const versionRows = fx.server.repo.db
        .prepare("SELECT COUNT(*) AS total FROM avatar_instruction_versions WHERE avatar_id = ?")
        .get(avatar.id) as { total?: number } | undefined;
      assert.equal(Number(versionRows?.total ?? -1), 0, "instruction versions cascade on delete");
    } finally {
      await fx.server.close();
    }
  });

  it("bumps the instruction version on a changing PATCH and keeps full history", async () => {
    const fx = await fixture();
    try {
      const created = await api<{ avatar: AvatarDto }>(
        fx.server.baseUrl,
        "POST",
        `/api/v1/workspaces/${fx.workspaceId}/avatars`,
        {
          body: {
            name: "Policy Desk",
            role: "policy",
            instructions: "Original instructions.",
            model: "stub-model",
          },
          cookie: fx.owner.cookie,
          csrf: fx.owner.csrfToken,
        },
      );
      assert.equal(created.status, 201, JSON.stringify(created.body));
      const avatar = created.body.avatar;
      // Defaults apply when optional fields are omitted.
      assert.equal(avatar.thinkingLevel, "medium");
      assert.equal(avatar.status, "idle");
      assert.equal(avatar.avatarColor, "terracotta");
      assert.equal(avatar.policyProfile, "standard");
      assert.equal(avatar.memoryScope, "workspace");
      assert.equal(avatar.budgetCents, 0);
      assert.deepEqual(avatar.capabilities, []);
      assert.equal(avatar.templateId, null);
      assert.equal(avatar.instructionsVersion, 1);

      const firstEdit = await api<{ avatar: AvatarDto }>(
        fx.server.baseUrl,
        "PATCH",
        `/api/v1/workspaces/${fx.workspaceId}/avatars/${avatar.id}`,
        {
          body: { instructions: "  Be precise and cite evidence.  ", changeNote: "Sharpened" },
          cookie: fx.owner.cookie,
          csrf: fx.owner.csrfToken,
        },
      );
      assert.equal(firstEdit.status, 200, JSON.stringify(firstEdit.body));
      assert.equal(firstEdit.body.avatar.instructions, "Be precise and cite evidence.");
      assert.equal(firstEdit.body.avatar.instructionsVersion, 2);

      // A non-instruction patch leaves the version alone.
      const nameOnly = await api<{ avatar: AvatarDto }>(
        fx.server.baseUrl,
        "PATCH",
        `/api/v1/workspaces/${fx.workspaceId}/avatars/${avatar.id}`,
        { body: { name: "Policy Desk Lead" }, cookie: fx.owner.cookie, csrf: fx.owner.csrfToken },
      );
      assert.equal(nameOnly.status, 200);
      assert.equal(nameOnly.body.avatar.instructionsVersion, 2);
      assert.equal(nameOnly.body.avatar.name, "Policy Desk Lead");

      // Re-sending identical instructions (even with surrounding whitespace) is a no-op.
      const sameEdit = await api<{ avatar: AvatarDto }>(
        fx.server.baseUrl,
        "PATCH",
        `/api/v1/workspaces/${fx.workspaceId}/avatars/${avatar.id}`,
        { body: { instructions: " Be precise and cite evidence. " }, cookie: fx.owner.cookie, csrf: fx.owner.csrfToken },
      );
      assert.equal(sameEdit.status, 200);
      assert.equal(sameEdit.body.avatar.instructionsVersion, 2);

      const secondEdit = await api<{ avatar: AvatarDto }>(
        fx.server.baseUrl,
        "PATCH",
        `/api/v1/workspaces/${fx.workspaceId}/avatars/${avatar.id}`,
        {
          body: { instructions: "Escalate anything uncertain.", changeNote: "Fail closed" },
          cookie: fx.owner.cookie,
          csrf: fx.owner.csrfToken,
        },
      );
      assert.equal(secondEdit.status, 200);
      assert.equal(secondEdit.body.avatar.instructionsVersion, 3);
      assert.equal(secondEdit.body.avatar.instructions, "Escalate anything uncertain.");

      const history = await api<{ versions: VersionDto[] }>(
        fx.server.baseUrl,
        "GET",
        `/api/v1/workspaces/${fx.workspaceId}/avatars/${avatar.id}/versions`,
        { cookie: fx.owner.cookie },
      );
      assert.equal(history.status, 200);
      assert.equal(history.body.versions.length, 3);
      assert.deepEqual(history.body.versions.map((entry) => entry.version), [3, 2, 1]);
      for (const entry of history.body.versions) {
        assert.deepEqual(Object.keys(entry).sort(), VERSION_DTO_KEYS);
        assert.equal(entry.avatarId, avatar.id);
        assert.equal(entry.changedBy, fx.owner.user.id);
        assert.equal(typeof entry.createdAt, "string");
      }
      assert.deepEqual(
        history.body.versions.map((entry) => entry.instructions),
        [
          "Escalate anything uncertain.",
          "Be precise and cite evidence.",
          "Original instructions.",
        ],
      );
      assert.deepEqual(
        history.body.versions.map((entry) => entry.changeNote),
        ["Fail closed", "Sharpened", null],
      );

      // Detail embeds the same history, newest first.
      const detail = await api<{ avatar: AvatarDto; versions: VersionDto[] }>(
        fx.server.baseUrl,
        "GET",
        `/api/v1/workspaces/${fx.workspaceId}/avatars/${avatar.id}`,
        { cookie: fx.owner.cookie },
      );
      assert.equal(detail.status, 200);
      assert.equal(detail.body.avatar.instructionsVersion, 3);
      assert.deepEqual(detail.body.versions.map((entry) => entry.version), [3, 2, 1]);
    } finally {
      await fx.server.close();
    }
  });

  it("enforces viewer/approver RBAC, CSRF, membership and workspace scoping", async () => {
    const fx = await fixture();
    try {
      const seeded = await api<{ avatars: AvatarDto[]; count: number }>(
        fx.server.baseUrl,
        "GET",
        `/api/v1/workspaces/${fx.workspaceId}/avatars`,
        { cookie: fx.owner.cookie },
      );
      assert.equal(seeded.status, 200);
      assert.equal(seeded.body.count, 3);
      const base = await api<{ avatar: AvatarDto }>(
        fx.server.baseUrl,
        "POST",
        `/api/v1/workspaces/${fx.workspaceId}/avatars`,
        {
          body: { name: "Base Avatar", role: "general", instructions: "Stay put.", model: "stub-model" },
          cookie: fx.owner.cookie,
          csrf: fx.owner.csrfToken,
        },
      );
      assert.equal(base.status, 201, JSON.stringify(base.body));
      const avatarId = base.body.avatar.id;

      // Viewer: reads allowed, writes refused.
      const viewer = await registerUser(fx.server, "viewer@example.com");
      await addMemberOrFail(fx.server, fx.owner, fx.workspaceId, "viewer@example.com", "viewer");
      const viewerList = await api<{ avatars: AvatarDto[]; count: number }>(
        fx.server.baseUrl,
        "GET",
        `/api/v1/workspaces/${fx.workspaceId}/avatars`,
        { cookie: viewer.cookie },
      );
      assert.equal(viewerList.status, 200);
      assert.equal(viewerList.body.count, 4, "three seeded defaults plus the created avatar");
      const viewerGet = await api(
        fx.server.baseUrl,
        "GET",
        `/api/v1/workspaces/${fx.workspaceId}/avatars/${avatarId}`,
        { cookie: viewer.cookie },
      );
      assert.equal(viewerGet.status, 200);
      const viewerVersions = await api(
        fx.server.baseUrl,
        "GET",
        `/api/v1/workspaces/${fx.workspaceId}/avatars/${avatarId}/versions`,
        { cookie: viewer.cookie },
      );
      assert.equal(viewerVersions.status, 200);
      const viewerPost = await api(
        fx.server.baseUrl,
        "POST",
        `/api/v1/workspaces/${fx.workspaceId}/avatars`,
        {
          body: { name: "Viewer Avatar", role: "general", instructions: "Nope.", model: "stub-model" },
          cookie: viewer.cookie,
          csrf: viewer.csrfToken,
        },
      );
      assert.equal(viewerPost.status, 403);
      const viewerPatch = await api(
        fx.server.baseUrl,
        "PATCH",
        `/api/v1/workspaces/${fx.workspaceId}/avatars/${avatarId}`,
        { body: { name: "Viewer Edit" }, cookie: viewer.cookie, csrf: viewer.csrfToken },
      );
      assert.equal(viewerPatch.status, 403);
      const viewerDelete = await api(
        fx.server.baseUrl,
        "DELETE",
        `/api/v1/workspaces/${fx.workspaceId}/avatars/${avatarId}`,
        { cookie: viewer.cookie, csrf: viewer.csrfToken },
      );
      assert.equal(viewerDelete.status, 403);

      // CSRF is required on every cookie-authenticated mutation.
      const noCsrfBodies = { name: "No CSRF", role: "general", instructions: "Nope.", model: "stub-model" };
      const postNoCsrf = await api(
        fx.server.baseUrl,
        "POST",
        `/api/v1/workspaces/${fx.workspaceId}/avatars`,
        { body: noCsrfBodies, cookie: fx.owner.cookie },
      );
      assert.equal(postNoCsrf.status, 403);
      const postBadCsrf = await api(
        fx.server.baseUrl,
        "POST",
        `/api/v1/workspaces/${fx.workspaceId}/avatars`,
        { body: noCsrfBodies, cookie: fx.owner.cookie, csrf: "not-the-csrf-token" },
      );
      assert.equal(postBadCsrf.status, 403);
      const patchNoCsrf = await api(
        fx.server.baseUrl,
        "PATCH",
        `/api/v1/workspaces/${fx.workspaceId}/avatars/${avatarId}`,
        { body: { name: "No CSRF" }, cookie: fx.owner.cookie },
      );
      assert.equal(patchNoCsrf.status, 403);
      const patchBadCsrf = await api(
        fx.server.baseUrl,
        "PATCH",
        `/api/v1/workspaces/${fx.workspaceId}/avatars/${avatarId}`,
        { body: { name: "Bad CSRF" }, cookie: fx.owner.cookie, csrf: "not-the-csrf-token" },
      );
      assert.equal(patchBadCsrf.status, 403);
      const deleteNoCsrf = await api(
        fx.server.baseUrl,
        "DELETE",
        `/api/v1/workspaces/${fx.workspaceId}/avatars/${avatarId}`,
        { cookie: fx.owner.cookie },
      );
      assert.equal(deleteNoCsrf.status, 403);
      const deleteBadCsrf = await api(
        fx.server.baseUrl,
        "DELETE",
        `/api/v1/workspaces/${fx.workspaceId}/avatars/${avatarId}`,
        { cookie: fx.owner.cookie, csrf: "not-the-csrf-token" },
      );
      assert.equal(deleteBadCsrf.status, 403);

      // Approver may write.
      const approver = await registerUser(fx.server, "approver@example.com");
      await addMemberOrFail(fx.server, fx.owner, fx.workspaceId, "approver@example.com", "approver");
      const approverPost = await api<{ avatar: AvatarDto }>(
        fx.server.baseUrl,
        "POST",
        `/api/v1/workspaces/${fx.workspaceId}/avatars`,
        {
          body: { name: "Approver Avatar", role: "general", instructions: "Created by approver.", model: "stub-model" },
          cookie: approver.cookie,
          csrf: approver.csrfToken,
        },
      );
      assert.equal(approverPost.status, 201, JSON.stringify(approverPost.body));
      const approverAvatarId = approverPost.body.avatar.id;
      const approverPatch = await api<{ avatar: AvatarDto }>(
        fx.server.baseUrl,
        "PATCH",
        `/api/v1/workspaces/${fx.workspaceId}/avatars/${avatarId}`,
        { body: { name: "Approver Edit", status: "paused" }, cookie: approver.cookie, csrf: approver.csrfToken },
      );
      assert.equal(approverPatch.status, 200, JSON.stringify(approverPatch.body));
      assert.equal(approverPatch.body.avatar.name, "Approver Edit");
      assert.equal(approverPatch.body.avatar.status, "paused");
      const approverDelete = await api<{ ok: boolean }>(
        fx.server.baseUrl,
        "DELETE",
        `/api/v1/workspaces/${fx.workspaceId}/avatars/${approverAvatarId}`,
        { cookie: approver.cookie, csrf: approver.csrfToken },
      );
      assert.equal(approverDelete.status, 200);
      assert.equal(approverDelete.body.ok, true);

      // Non-member has no access to the workspace at all (guard returns 403).
      const outsider = await registerUser(fx.server, "outsider@example.com");
      const outsiderList = await api(
        fx.server.baseUrl,
        "GET",
        `/api/v1/workspaces/${fx.workspaceId}/avatars`,
        { cookie: outsider.cookie },
      );
      assert.equal(outsiderList.status, 403);
      const outsiderPost = await api(
        fx.server.baseUrl,
        "POST",
        `/api/v1/workspaces/${fx.workspaceId}/avatars`,
        { body: noCsrfBodies, cookie: outsider.cookie, csrf: outsider.csrfToken },
      );
      assert.equal(outsiderPost.status, 403);

      // Another workspace's member addressing this avatar under their own
      // workspace id gets 404 for every avatar-scoped route.
      const otherOwner = await registerUser(fx.server, "other-owner@example.com");
      const otherWorkspace = await createWorkspace(fx.server, otherOwner, "Other Workspace");
      const otherList = await api<{ avatars: AvatarDto[]; count: number }>(
        fx.server.baseUrl,
        "GET",
        `/api/v1/workspaces/${otherWorkspace.id}/avatars`,
        { cookie: otherOwner.cookie },
      );
      assert.equal(otherList.status, 200);
      assert.equal(otherList.body.count, 3, "the other workspace gets its own defaults, not this workspace's");
      assert.equal(
        otherList.body.avatars.some((avatar) => avatar.id === avatarId),
        false,
      );
      const crossGet = await api(
        fx.server.baseUrl,
        "GET",
        `/api/v1/workspaces/${otherWorkspace.id}/avatars/${avatarId}`,
        { cookie: otherOwner.cookie },
      );
      assert.equal(crossGet.status, 404);
      const crossPatch = await api(
        fx.server.baseUrl,
        "PATCH",
        `/api/v1/workspaces/${otherWorkspace.id}/avatars/${avatarId}`,
        { body: { name: "Hijacked" }, cookie: otherOwner.cookie, csrf: otherOwner.csrfToken },
      );
      assert.equal(crossPatch.status, 404);
      const crossDelete = await api(
        fx.server.baseUrl,
        "DELETE",
        `/api/v1/workspaces/${otherWorkspace.id}/avatars/${avatarId}`,
        { cookie: otherOwner.cookie, csrf: otherOwner.csrfToken },
      );
      assert.equal(crossDelete.status, 404);
      const crossVersions = await api(
        fx.server.baseUrl,
        "GET",
        `/api/v1/workspaces/${otherWorkspace.id}/avatars/${avatarId}/versions`,
        { cookie: otherOwner.cookie },
      );
      assert.equal(crossVersions.status, 404);

      // The original workspace's avatar survived every refused write.
      const intact = await api<{ avatar: AvatarDto }>(
        fx.server.baseUrl,
        "GET",
        `/api/v1/workspaces/${fx.workspaceId}/avatars/${avatarId}`,
        { cookie: fx.owner.cookie },
      );
      assert.equal(intact.status, 200);
      assert.equal(intact.body.avatar.name, "Approver Edit");
      assert.equal(intact.body.avatar.status, "paused");
      assert.equal(intact.body.avatar.instructionsVersion, 1);
      assert.equal(intact.body.avatar.instructions, "Stay put.");
    } finally {
      await fx.server.close();
    }
  });

  it("rejects invalid create and patch payloads with 400 without mutating state", async () => {
    const fx = await fixture();
    try {
      const post = (body: unknown) =>
        api<{ error: { code: string; message: string } }>(
          fx.server.baseUrl,
          "POST",
          `/api/v1/workspaces/${fx.workspaceId}/avatars`,
          { body, cookie: fx.owner.cookie, csrf: fx.owner.csrfToken },
        );
      const valid = { name: "Valid", role: "general", instructions: "Valid instructions.", model: "stub-model" };
      const invalidCreates: Array<[string, Record<string, unknown>]> = [
        ["missing name", { role: "general", instructions: "x", model: "m" }],
        ["empty name", { ...valid, name: "   " }],
        ["long name", { ...valid, name: "n".repeat(121) }],
        ["missing role", { name: "No Role", instructions: "x", model: "m" }],
        ["empty role", { ...valid, role: " " }],
        ["long role", { ...valid, role: "r".repeat(81) }],
        ["missing instructions", { name: "No Instructions", role: "general", model: "m" }],
        ["empty instructions", { ...valid, instructions: "" }],
        ["empty systemPrompt", { name: "No Prompt", role: "general", systemPrompt: "   ", model: "m" }],
        ["long instructions", { ...valid, instructions: "i".repeat(20001) }],
        ["missing model", { name: "No Model", role: "general", instructions: "x" }],
        ["empty model", { ...valid, model: "  " }],
        ["long model", { ...valid, model: "m".repeat(201) }],
        ["bad thinkingLevel", { ...valid, thinkingLevel: "extreme" }],
        ["bad memoryScope", { ...valid, memoryScope: "global" }],
        ["negative budget", { ...valid, budgetCents: -1 }],
        ["oversized budget", { ...valid, budgetCents: 100000001 }],
        ["fractional budget", { ...valid, budgetCents: 1.5 }],
        ["string budget", { ...valid, budgetCents: "100" }],
        ["capabilities not array", { ...valid, capabilities: "code" }],
        ["too many capabilities", { ...valid, capabilities: Array.from({ length: 33 }, (_, i) => `cap-${i}`) }],
        ["non-string capability", { ...valid, capabilities: ["ok", 7] }],
        ["empty avatarColor", { ...valid, avatarColor: "  " }],
        ["empty policyProfile", { ...valid, policyProfile: " " }],
        ["bad templateId", { ...valid, templateId: 42 }],
      ];
      for (const [label, body] of invalidCreates) {
        const response = await post(body);
        assert.equal(response.status, 400, `${label} should be 400, got ${response.status}: ${JSON.stringify(response.body)}`);
        assert.equal(response.body.error?.code, "invalid_request", `${label} error code`);
      }

      // None of the rejected creates inserted a row; the list seeds exactly the three defaults.
      const listed = await api<{ avatars: AvatarDto[]; count: number }>(
        fx.server.baseUrl,
        "GET",
        `/api/v1/workspaces/${fx.workspaceId}/avatars`,
        { cookie: fx.owner.cookie },
      );
      assert.equal(listed.status, 200);
      assert.equal(listed.body.count, 3);

      const created = await post(valid);
      assert.equal(created.status, 201, JSON.stringify(created.body));
      const avatarId = (created.body as unknown as { avatar: AvatarDto }).avatar.id;
      const patch = (body: unknown, id = avatarId) =>
        api<{ error: { code: string; message: string } }>(
          fx.server.baseUrl,
          "PATCH",
          `/api/v1/workspaces/${fx.workspaceId}/avatars/${id}`,
          { body, cookie: fx.owner.cookie, csrf: fx.owner.csrfToken },
        );
      const invalidPatches: Array<[string, Record<string, unknown>]> = [
        ["bad status", { status: "active" }],
        ["unknown status", { status: "running" }],
        ["bad thinkingLevel", { thinkingLevel: "turbo" }],
        ["bad memoryScope", { memoryScope: "global" }],
        ["empty name", { name: "  " }],
        ["long name", { name: "n".repeat(121) }],
        ["empty role", { role: " " }],
        ["long role", { role: "r".repeat(81) }],
        ["empty model", { model: "" }],
        ["long model", { model: "m".repeat(201) }],
        ["empty instructions", { instructions: "   " }],
        ["long instructions", { instructions: "i".repeat(20001) }],
        ["negative budget", { budgetCents: -5 }],
        ["fractional budget", { budgetCents: 2.5 }],
        ["oversized budget", { budgetCents: 100000001 }],
        ["capabilities not array", { capabilities: { a: 1 } }],
        ["too many capabilities", { capabilities: Array.from({ length: 33 }, (_, i) => `cap-${i}`) }],
        ["long changeNote", { instructions: "New instructions.", changeNote: "c".repeat(501) }],
        ["empty avatarColor", { avatarColor: " " }],
        ["empty policyProfile", { policyProfile: " " }],
      ];
      for (const [label, body] of invalidPatches) {
        const response = await patch(body);
        assert.equal(response.status, 400, `${label} should be 400, got ${response.status}: ${JSON.stringify(response.body)}`);
        assert.equal(response.body.error?.code, "invalid_request", `${label} error code`);
      }
      const unknown = await patch({ name: "Nobody" }, "avt_does_not_exist");
      assert.equal(unknown.status, 404);

      // Every rejected PATCH left the avatar untouched.
      const after = await api<{ avatar: AvatarDto; versions: VersionDto[] }>(
        fx.server.baseUrl,
        "GET",
        `/api/v1/workspaces/${fx.workspaceId}/avatars/${avatarId}`,
        { cookie: fx.owner.cookie },
      );
      assert.equal(after.status, 200);
      assert.equal(after.body.avatar.name, "Valid");
      assert.equal(after.body.avatar.role, "general");
      assert.equal(after.body.avatar.status, "idle");
      assert.equal(after.body.avatar.instructions, "Valid instructions.");
      assert.equal(after.body.avatar.instructionsVersion, 1);
      assert.equal(after.body.versions.length, 1);
    } finally {
      await fx.server.close();
    }
  });

  it("lists the seventeen built-in avatar templates for viewers and rejects non-members", async () => {
    const fx = await fixture();
    try {
      const listed = await api<{
        templates: Array<{
          id: string;
          name: string;
          role: string;
          description: string;
          instructions: string;
          thinkingLevel: string;
          policyProfile: string;
          memoryScope: string;
          capabilities: string[];
          avatarColor: string;
        }>;
      }>(
        fx.server.baseUrl,
        "GET",
        `/api/v1/workspaces/${fx.workspaceId}/avatar-templates`,
        { cookie: fx.owner.cookie },
      );
      assert.equal(listed.status, 200, JSON.stringify(listed.body));
      assert.equal(listed.body.templates.length, 17);
      assert.deepEqual(
        listed.body.templates.map((template) => template.id),
        [
          "engineer",
          "security-reviewer",
          "release-captain",
          "health-tech-engineer",
          "research-ops",
          "code-review-lead",
          "verification-engineer",
          "ci-triage-engineer",
          "performance-engineer",
          "data-infra-engineer",
          "platform-optimizer",
          "supply-chain-reviewer",
          "appsec-tester",
          "browser-qa-engineer",
          "oncall-monitor",
          "migration-captain",
          "chief-of-staff",
        ],
      );
      for (const template of listed.body.templates) {
        assert.deepEqual(Object.keys(template).sort(), TEMPLATE_KEYS);
        assert.ok(template.name.length > 0);
        assert.ok(template.role.length > 0);
        assert.ok(template.description.length > 0);
        assert.ok(template.instructions.length > 0);
        assert.ok(template.capabilities.length > 0);
        assert.ok(template.capabilities.every((item) => typeof item === "string"));
        assert.ok(["low", "medium", "high"].includes(template.thinkingLevel));
        assert.ok(["workspace", "agent"].includes(template.memoryScope));
        assert.equal(typeof template.avatarColor, "string");
        assert.equal(typeof template.policyProfile, "string");
      }
      const engineer = listed.body.templates.find((template) => template.id === "engineer");
      assert.ok(engineer);
      assert.equal(engineer.name, "Dirgha Engineer");
      assert.equal(engineer.policyProfile, "standard");
      assert.equal(engineer.avatarColor, "terracotta");

      // A workspace viewer may read the catalogue.
      const viewer = await registerUser(fx.server, "templates-viewer@example.com");
      await addMemberOrFail(fx.server, fx.owner, fx.workspaceId, "templates-viewer@example.com", "viewer");
      const viewerRead = await api<{ templates: unknown[] }>(
        fx.server.baseUrl,
        "GET",
        `/api/v1/workspaces/${fx.workspaceId}/avatar-templates`,
        { cookie: viewer.cookie },
      );
      assert.equal(viewerRead.status, 200, JSON.stringify(viewerRead.body));
      assert.equal(viewerRead.body.templates.length, 17);

      // A non-member has no access to the workspace.
      const outsider = await registerUser(fx.server, "templates-outsider@example.com");
      const outsiderRead = await api<{ error: { code: string; message: string } }>(
        fx.server.baseUrl,
        "GET",
        `/api/v1/workspaces/${fx.workspaceId}/avatar-templates`,
        { cookie: outsider.cookie },
      );
      assert.equal(outsiderRead.status, 403);
    } finally {
      await fx.server.close();
    }
  });

  it("creates an avatar from a template, applies overrides, and rejects unknown or invalid templates", async () => {
    const fx = await fixture();
    try {
      const created = await api<{ avatar: AvatarDto }>(
        fx.server.baseUrl,
        "POST",
        `/api/v1/workspaces/${fx.workspaceId}/avatars`,
        {
          body: { templateId: "engineer", name: "Builder", model: "test/model" },
          cookie: fx.owner.cookie,
          csrf: fx.owner.csrfToken,
        },
      );
      assert.equal(created.status, 201, JSON.stringify(created.body));
      const avatar = created.body.avatar;
      const engineer = listAvatarTemplates().find((template) => template.id === "engineer");
      assert.ok(engineer);
      assert.deepEqual(Object.keys(avatar).sort(), AVATAR_DTO_KEYS);
      assert.equal(avatar.workspaceId, fx.workspaceId);
      assert.equal(avatar.templateId, "engineer");
      assert.equal(avatar.name, "Builder");
      assert.equal(avatar.model, "test/model");
      assert.equal(avatar.role, engineer.role);
      assert.equal(avatar.instructions, engineer.instructions);
      assert.equal(avatar.thinkingLevel, engineer.thinkingLevel);
      assert.equal(avatar.avatarColor, engineer.avatarColor);
      assert.equal(avatar.policyProfile, engineer.policyProfile);
      assert.equal(avatar.memoryScope, engineer.memoryScope);
      assert.deepEqual(avatar.capabilities, engineer.capabilities);
      assert.equal(avatar.budgetCents, 0);
      assert.equal(avatar.spentCents, 0);
      assert.equal(avatar.status, "idle");
      assert.equal(avatar.instructionsVersion, 1);
      assert.equal(avatar.createdBy, fx.owner.user.id);
      assert.equal(avatar.lastActiveAt, null);
      assert.equal(avatar.updatedAt, avatar.createdAt);

      // Creation also writes the version-1 instruction row.
      const detail = await api<{ avatar: AvatarDto; versions: VersionDto[] }>(
        fx.server.baseUrl,
        "GET",
        `/api/v1/workspaces/${fx.workspaceId}/avatars/${avatar.id}`,
        { cookie: fx.owner.cookie },
      );
      assert.equal(detail.status, 200);
      assert.equal(detail.body.versions.length, 1);
      assert.equal(detail.body.versions[0]?.version, 1);
      assert.equal(detail.body.versions[0]?.instructions, engineer.instructions);

      // Explicit overrides win over template defaults.
      const overridden = await api<{ avatar: AvatarDto }>(
        fx.server.baseUrl,
        "POST",
        `/api/v1/workspaces/${fx.workspaceId}/avatars`,
        {
          body: {
            templateId: "research-ops",
            name: "  Scout  ",
            model: "stub-model-mini",
            thinkingLevel: "low",
            avatarColor: "amber",
            budgetCents: 5000,
            capabilities: ["web_research"],
            instructions: "Gather primary sources only.",
            policyProfile: "strict",
            memoryScope: "workspace",
          },
          cookie: fx.owner.cookie,
          csrf: fx.owner.csrfToken,
        },
      );
      assert.equal(overridden.status, 201, JSON.stringify(overridden.body));
      const scout = overridden.body.avatar;
      assert.equal(scout.templateId, "research-ops");
      assert.equal(scout.name, "Scout");
      assert.equal(scout.model, "stub-model-mini");
      assert.equal(scout.role, "Research operations analyst");
      assert.equal(scout.instructions, "Gather primary sources only.");
      assert.equal(scout.thinkingLevel, "low");
      assert.equal(scout.avatarColor, "amber");
      assert.equal(scout.policyProfile, "strict");
      assert.equal(scout.memoryScope, "workspace");
      assert.equal(scout.budgetCents, 5000);
      assert.deepEqual(scout.capabilities, ["web_research"]);

      // Unknown template id → 400 with the builder's message.
      const unknown = await api<{ error: { code: string; message: string } }>(
        fx.server.baseUrl,
        "POST",
        `/api/v1/workspaces/${fx.workspaceId}/avatars`,
        {
          body: { templateId: "nope", model: "m" },
          cookie: fx.owner.cookie,
          csrf: fx.owner.csrfToken,
        },
      );
      assert.equal(unknown.status, 400, JSON.stringify(unknown.body));
      assert.equal(unknown.body.error.code, "invalid_request");
      assert.match(unknown.body.error.message, /unknown avatar template id: nope/);

      // Template flow requires a model and joins builder errors.
      const noModel = await api<{ error: { code: string; message: string } }>(
        fx.server.baseUrl,
        "POST",
        `/api/v1/workspaces/${fx.workspaceId}/avatars`,
        {
          body: { templateId: "engineer" },
          cookie: fx.owner.cookie,
          csrf: fx.owner.csrfToken,
        },
      );
      assert.equal(noModel.status, 400);
      assert.equal(noModel.body.error.code, "invalid_request");
      assert.match(noModel.body.error.message, /model must be a non-empty string/);

      // Non-string / blank templateId values are rejected outright.
      const invalidTemplateIds = [null, "   ", 42];
      for (const templateId of invalidTemplateIds) {
        const response = await api<{ error: { code: string; message: string } }>(
          fx.server.baseUrl,
          "POST",
          `/api/v1/workspaces/${fx.workspaceId}/avatars`,
          {
            body: { templateId, name: "X", role: "general", instructions: "x", model: "m" },
            cookie: fx.owner.cookie,
            csrf: fx.owner.csrfToken,
          },
        );
        assert.equal(response.status, 400, `templateId ${JSON.stringify(templateId)} should be 400`);
        assert.equal(response.body.error.code, "invalid_request");
      }

      // Every new engineering template creates through the API with its defaults.
      for (const templateId of [
        "code-review-lead",
        "verification-engineer",
        "ci-triage-engineer",
        "performance-engineer",
        "data-infra-engineer",
        "platform-optimizer",
        "supply-chain-reviewer",
        "appsec-tester",
        "browser-qa-engineer",
        "oncall-monitor",
        "migration-captain",
        "chief-of-staff",
      ]) {
        const engineering = await api<{ avatar: AvatarDto }>(
          fx.server.baseUrl,
          "POST",
          `/api/v1/workspaces/${fx.workspaceId}/avatars`,
          {
            body: { templateId, name: `Avatar ${templateId}`, model: "test/model" },
            cookie: fx.owner.cookie,
            csrf: fx.owner.csrfToken,
          },
        );
        assert.equal(engineering.status, 201, `${templateId}: ${JSON.stringify(engineering.body)}`);
        const template = listAvatarTemplates().find((entry) => entry.id === templateId);
        assert.ok(template, `${templateId} is registered`);
        assert.equal(engineering.body.avatar.templateId, templateId);
        assert.equal(engineering.body.avatar.role, template.role);
        assert.equal(engineering.body.avatar.instructions, template.instructions);
        assert.equal(engineering.body.avatar.policyProfile, template.policyProfile);
        assert.equal(engineering.body.avatar.memoryScope, template.memoryScope);
        assert.deepEqual(engineering.body.avatar.capabilities, template.capabilities);
      }

      // Failed creates added no rows: only the two original plus twelve new avatars exist.
      const listed = await api<{ avatars: AvatarDto[]; count: number }>(
        fx.server.baseUrl,
        "GET",
        `/api/v1/workspaces/${fx.workspaceId}/avatars`,
        { cookie: fx.owner.cookie },
      );
      assert.equal(listed.status, 200);
      assert.equal(listed.body.count, 14);
      const ids = listed.body.avatars.map((entry) => entry.id);
      assert.ok(ids.includes(avatar.id));
      assert.ok(ids.includes(scout.id));
    } finally {
      await fx.server.close();
    }
  });

  it("records usage against an avatar, updates lastActiveAt, and treats zero budget as unlimited", async () => {
    const fx = await fixture();
    try {
      const created = await api<{ avatar: AvatarDto }>(
        fx.server.baseUrl,
        "POST",
        `/api/v1/workspaces/${fx.workspaceId}/avatars`,
        {
          body: {
            name: "Metered Avatar",
            role: "general",
            instructions: "Track spend carefully.",
            model: "stub-model",
            budgetCents: 1000,
          },
          cookie: fx.owner.cookie,
          csrf: fx.owner.csrfToken,
        },
      );
      assert.equal(created.status, 201, JSON.stringify(created.body));
      const avatar = created.body.avatar;
      assert.equal(avatar.spentCents, 0);
      assert.equal(avatar.lastActiveAt, null);

      const first = await api<{ avatar: AvatarDto }>(
        fx.server.baseUrl,
        "POST",
        `/api/v1/workspaces/${fx.workspaceId}/avatars/${avatar.id}/usage`,
        {
          body: { cents: 125, note: "first model call" },
          cookie: fx.owner.cookie,
          csrf: fx.owner.csrfToken,
        },
      );
      assert.equal(first.status, 200, JSON.stringify(first.body));
      assert.deepEqual(Object.keys(first.body.avatar).sort(), AVATAR_DTO_KEYS);
      assert.equal(first.body.avatar.id, avatar.id);
      assert.equal(first.body.avatar.spentCents, 125);
      assert.equal(typeof first.body.avatar.lastActiveAt, "string");
      assert.equal(first.body.avatar.instructionsVersion, 1);
      assert.equal(first.body.avatar.budgetCents, 1000);
      const firstActive = first.body.avatar.lastActiveAt;

      const second = await api<{ avatar: AvatarDto }>(
        fx.server.baseUrl,
        "POST",
        `/api/v1/workspaces/${fx.workspaceId}/avatars/${avatar.id}/usage`,
        {
          body: { cents: 50 },
          cookie: fx.owner.cookie,
          csrf: fx.owner.csrfToken,
        },
      );
      assert.equal(second.status, 200, JSON.stringify(second.body));
      assert.equal(second.body.avatar.spentCents, 175);
      assert.equal(typeof second.body.avatar.lastActiveAt, "string");

      // Persisted values are visible on the next read and instructions stay version 1.
      const detail = await api<{ avatar: AvatarDto; versions: VersionDto[] }>(
        fx.server.baseUrl,
        "GET",
        `/api/v1/workspaces/${fx.workspaceId}/avatars/${avatar.id}`,
        { cookie: fx.owner.cookie },
      );
      assert.equal(detail.status, 200);
      assert.equal(detail.body.avatar.spentCents, 175);
      assert.equal(detail.body.avatar.lastActiveAt, second.body.avatar.lastActiveAt);
      assert.equal(detail.body.avatar.instructionsVersion, 1);
      assert.equal(detail.body.versions.length, 1);

      // Zero budget means unlimited spend; the maximum single charge is accepted.
      const unlimited = await api<{ avatar: AvatarDto }>(
        fx.server.baseUrl,
        "POST",
        `/api/v1/workspaces/${fx.workspaceId}/avatars`,
        {
          body: { name: "Unlimited", role: "general", instructions: "No cap.", model: "stub-model" },
          cookie: fx.owner.cookie,
          csrf: fx.owner.csrfToken,
        },
      );
      assert.equal(unlimited.status, 201, JSON.stringify(unlimited.body));
      assert.equal(unlimited.body.avatar.budgetCents, 0);
      const big = await api<{ avatar: AvatarDto }>(
        fx.server.baseUrl,
        "POST",
        `/api/v1/workspaces/${fx.workspaceId}/avatars/${unlimited.body.avatar.id}/usage`,
        {
          body: { cents: 100_000_000, note: "" },
          cookie: fx.owner.cookie,
          csrf: fx.owner.csrfToken,
        },
      );
      assert.equal(big.status, 200, JSON.stringify(big.body));
      assert.equal(big.body.avatar.spentCents, 100_000_000);
      assert.equal(typeof big.body.avatar.lastActiveAt, "string");

      // Reject malformed usage payloads without changing the avatar.
      const invalidBodies: unknown[] = [
        {},
        { cents: 0 },
        { cents: -5 },
        { cents: 1.5 },
        { cents: "10" },
        { cents: 100_000_001 },
        { cents: 10, note: "n".repeat(501) },
        { cents: 10, note: 7 },
      ];
      for (const body of invalidBodies) {
        const response = await api<{ error: { code: string; message: string } }>(
          fx.server.baseUrl,
          "POST",
          `/api/v1/workspaces/${fx.workspaceId}/avatars/${avatar.id}/usage`,
          { body, cookie: fx.owner.cookie, csrf: fx.owner.csrfToken },
        );
        assert.equal(response.status, 400, `usage body ${JSON.stringify(body)} should be 400`);
        assert.equal(response.body.error.code, "invalid_request");
      }
      const afterInvalid = await api<{ avatar: AvatarDto }>(
        fx.server.baseUrl,
        "GET",
        `/api/v1/workspaces/${fx.workspaceId}/avatars/${avatar.id}`,
        { cookie: fx.owner.cookie },
      );
      assert.equal(afterInvalid.status, 200);
      assert.equal(afterInvalid.body.avatar.spentCents, 175);
      assert.equal(afterInvalid.body.avatar.lastActiveAt, second.body.avatar.lastActiveAt);
      assert.equal(typeof firstActive, "string");
    } finally {
      await fx.server.close();
    }
  });

  it("enforces the avatar budget on usage, refuses viewers and bad CSRF, and 404s across workspaces", async () => {
    const fx = await fixture();
    try {
      const created = await api<{ avatar: AvatarDto }>(
        fx.server.baseUrl,
        "POST",
        `/api/v1/workspaces/${fx.workspaceId}/avatars`,
        {
          body: {
            name: "Capped Avatar",
            role: "general",
            instructions: "Stay under budget.",
            model: "stub-model",
            budgetCents: 100,
          },
          cookie: fx.owner.cookie,
          csrf: fx.owner.csrfToken,
        },
      );
      assert.equal(created.status, 201, JSON.stringify(created.body));
      const avatarId = created.body.avatar.id;

      const partial = await api<{ avatar: AvatarDto }>(
        fx.server.baseUrl,
        "POST",
        `/api/v1/workspaces/${fx.workspaceId}/avatars/${avatarId}/usage`,
        { body: { cents: 60 }, cookie: fx.owner.cookie, csrf: fx.owner.csrfToken },
      );
      assert.equal(partial.status, 200, JSON.stringify(partial.body));
      assert.equal(partial.body.avatar.spentCents, 60);
      const activeAfterPartial = partial.body.avatar.lastActiveAt;
      assert.equal(typeof activeAfterPartial, "string");

      // Overshooting the budget is a 409 conflict and leaves the row unchanged.
      const exceeded = await api<{ error: { code: string; message: string } }>(
        fx.server.baseUrl,
        "POST",
        `/api/v1/workspaces/${fx.workspaceId}/avatars/${avatarId}/usage`,
        { body: { cents: 41 }, cookie: fx.owner.cookie, csrf: fx.owner.csrfToken },
      );
      assert.equal(exceeded.status, 409, JSON.stringify(exceeded.body));
      assert.equal(exceeded.body.error.code, "conflict");
      assert.equal(exceeded.body.error.message, "Avatar budget exceeded");

      const unchanged = await api<{ avatar: AvatarDto }>(
        fx.server.baseUrl,
        "GET",
        `/api/v1/workspaces/${fx.workspaceId}/avatars/${avatarId}`,
        { cookie: fx.owner.cookie },
      );
      assert.equal(unchanged.status, 200);
      assert.equal(unchanged.body.avatar.spentCents, 60);
      assert.equal(unchanged.body.avatar.lastActiveAt, activeAfterPartial);

      // Spending exactly to the limit is allowed; one more cent is refused.
      const exact = await api<{ avatar: AvatarDto }>(
        fx.server.baseUrl,
        "POST",
        `/api/v1/workspaces/${fx.workspaceId}/avatars/${avatarId}/usage`,
        { body: { cents: 40 }, cookie: fx.owner.cookie, csrf: fx.owner.csrfToken },
      );
      assert.equal(exact.status, 200, JSON.stringify(exact.body));
      assert.equal(exact.body.avatar.spentCents, 100);
      const atLimit = await api<{ error: { code: string; message: string } }>(
        fx.server.baseUrl,
        "POST",
        `/api/v1/workspaces/${fx.workspaceId}/avatars/${avatarId}/usage`,
        { body: { cents: 1 }, cookie: fx.owner.cookie, csrf: fx.owner.csrfToken },
      );
      assert.equal(atLimit.status, 409);
      assert.equal(atLimit.body.error.code, "conflict");

      // Viewer is a member but not an approver → 403.
      const viewer = await registerUser(fx.server, "usage-viewer@example.com");
      await addMemberOrFail(fx.server, fx.owner, fx.workspaceId, "usage-viewer@example.com", "viewer");
      const viewerUsage = await api<{ error: { code: string; message: string } }>(
        fx.server.baseUrl,
        "POST",
        `/api/v1/workspaces/${fx.workspaceId}/avatars/${avatarId}/usage`,
        { body: { cents: 1 }, cookie: viewer.cookie, csrf: viewer.csrfToken },
      );
      assert.equal(viewerUsage.status, 403);

      // CSRF is required on the cookie session.
      const noCsrf = await api<{ error: { code: string; message: string } }>(
        fx.server.baseUrl,
        "POST",
        `/api/v1/workspaces/${fx.workspaceId}/avatars/${avatarId}/usage`,
        { body: { cents: 1 }, cookie: fx.owner.cookie },
      );
      assert.equal(noCsrf.status, 403);
      const badCsrf = await api<{ error: { code: string; message: string } }>(
        fx.server.baseUrl,
        "POST",
        `/api/v1/workspaces/${fx.workspaceId}/avatars/${avatarId}/usage`,
        { body: { cents: 1 }, cookie: fx.owner.cookie, csrf: "not-the-csrf-token" },
      );
      assert.equal(badCsrf.status, 403);

      // Non-member → 403.
      const outsider = await registerUser(fx.server, "usage-outsider@example.com");
      const outsiderUsage = await api<{ error: { code: string; message: string } }>(
        fx.server.baseUrl,
        "POST",
        `/api/v1/workspaces/${fx.workspaceId}/avatars/${avatarId}/usage`,
        { body: { cents: 1 }, cookie: outsider.cookie, csrf: outsider.csrfToken },
      );
      assert.equal(outsiderUsage.status, 403);

      // Unknown avatar id → 404.
      const missing = await api<{ error: { code: string; message: string } }>(
        fx.server.baseUrl,
        "POST",
        `/api/v1/workspaces/${fx.workspaceId}/avatars/avt_does_not_exist/usage`,
        { body: { cents: 1 }, cookie: fx.owner.cookie, csrf: fx.owner.csrfToken },
      );
      assert.equal(missing.status, 404);

      // Another workspace addressing this avatar id under its own workspace → 404
      // and the original row is untouched.
      const otherOwner = await registerUser(fx.server, "usage-other-owner@example.com");
      const otherWorkspace = await createWorkspace(fx.server, otherOwner, "Other Usage Workspace");
      const crossUsage = await api<{ error: { code: string; message: string } }>(
        fx.server.baseUrl,
        "POST",
        `/api/v1/workspaces/${otherWorkspace.id}/avatars/${avatarId}/usage`,
        { body: { cents: 1 }, cookie: otherOwner.cookie, csrf: otherOwner.csrfToken },
      );
      assert.equal(crossUsage.status, 404);

      const still = await api<{ avatar: AvatarDto }>(
        fx.server.baseUrl,
        "GET",
        `/api/v1/workspaces/${fx.workspaceId}/avatars/${avatarId}`,
        { cookie: fx.owner.cookie },
      );
      assert.equal(still.status, 200);
      assert.equal(still.body.avatar.spentCents, 100);
      assert.equal(still.body.avatar.budgetCents, 100);
      assert.equal(still.body.avatar.instructionsVersion, 1);
    } finally {
      await fx.server.close();
    }
  });
});
