import { describe, expect, it, vi } from "vitest";

import { ControlPlaneClient, ControlPlaneError } from "./controlPlaneClient";

const target = { baseUrl: "http://127.0.0.1:4100", authMode: "token" as const, token: "drg_live_t" };

function jsonResponse(status: number, body: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(body),
  } as unknown as Response;
}

function clientWith(response: Response | Error) {
  const fetchImpl = vi.fn(async () => {
    if (response instanceof Error) throw response;
    return response;
  });
  return { client: new ControlPlaneClient(target, fetchImpl as unknown as typeof fetch), fetchImpl };
}

describe("ControlPlaneClient", () => {
  it("sends the token as a bearer header and omits credentials", async () => {
    const { client, fetchImpl } = clientWith(jsonResponse(200, { status: "ok" }));
    await client.health();
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("http://127.0.0.1:4100/api/v1/health");
    expect((init.headers as Record<string, string>).authorization).toBe("Bearer drg_live_t");
    expect(init.credentials).toBe("omit");
  });

  it("names an unreachable control plane instead of surfacing a network error", async () => {
    const { client } = clientWith(new TypeError("Failed to fetch"));
    await expect(client.health()).rejects.toMatchObject({
      kind: "unreachable",
    });
    await expect(client.health()).rejects.toThrow(/did not answer/);
  });

  it("maps a rejected token to unauthorized", async () => {
    const { client } = clientWith(
      jsonResponse(401, { error: { code: "unauthenticated", message: "Authentication required" } }),
    );
    const failure = (await client.identity().catch((error: unknown) => error)) as ControlPlaneError;
    expect(failure.kind).toBe("unauthorized");
    expect(failure.status).toBe(401);
    expect(failure.message).toBe("Authentication required");
  });

  it("maps a closed approval window to expired and keeps the server's words", async () => {
    const { client } = clientWith(
      jsonResponse(410, {
        error: { code: "gone", message: "The approval window has expired" },
      }),
    );
    const failure = (await client.decide("apr_1", "approve").catch((error: unknown) => error)) as ControlPlaneError;
    expect(failure.kind).toBe("expired");
    expect(failure.message).toBe("The approval window has expired");
  });

  it("refuses a response that does not match the contract", async () => {
    const { client } = clientWith(jsonResponse(200, { nothing: true }));
    await expect(client.approvals("wsp_1")).rejects.toMatchObject({ kind: "invalid_response" });
  });

  it("parses the approval queue and its server clock", async () => {
    const { client } = clientWith(
      jsonResponse(200, {
        approvals: [
          {
            id: "apr_1",
            workspaceId: "wsp_1",
            tool: "bash",
            action: "shell.run",
            target: "git push",
            input: { command: "git push" },
            hostDigest: "a".repeat(64),
            ruleId: "s2-push",
            ttlSeconds: 45,
            requestedAt: "2026-11-30T07:00:00.000Z",
            expiresAt: "2026-11-30T07:00:45.000Z",
            status: "pending",
            secondsRemaining: 44,
          },
        ],
        serverTime: "2026-11-30T07:00:01.000Z",
      }),
    );
    const queue = await client.approvals("wsp_1");
    expect(queue.serverTime).toBe("2026-11-30T07:00:01.000Z");
    expect(queue.approvals).toHaveLength(1);
    expect(queue.approvals[0]?.ruleId).toBe("s2-push");
  });

  it("posts the bundle it was given to the verifier", async () => {
    const { client, fetchImpl } = clientWith(
      jsonResponse(200, { valid: false, checkedCount: 1, failedIndex: 0, reason: "chain_broken_at_index_0" }),
    );
    const document = { schemaVersion: "dirgha.lokahi-trace.v1", entries: [] };
    const verdict = await client.verify(document, { workspaceId: "wsp_1", publicKeyPem: "PEM" });
    expect(verdict.valid).toBe(false);
    expect(verdict.failedIndex).toBe(0);
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("http://127.0.0.1:4100/api/v1/traces/verify");
    expect(init.method).toBe("POST");
    expect(JSON.parse(String(init.body))).toEqual({ trace: document, workspaceId: "wsp_1", publicKeyPem: "PEM" });
  });

  it("parses signed and draft policies with their tool rules", async () => {
    const { client, fetchImpl } = clientWith(
      jsonResponse(200, {
        policies: [
          {
            id: "pol_1",
            name: "Developer Safe",
            status: "signed",
            starterKey: "developer-safe",
            signerFingerprint: "SHA256:abc",
            signedAt: "2026-12-01T00:00:00.000Z",
            manifest: { manifest_version: "1.1", tools: {} },
            signedManifest: {
              manifest_version: "1.1",
              frameworks: ["EU-AI-ACT"],
              tools: {
                shell: {
                  class: "irreversible",
                  args: { command: "command" },
                  constraints: { deny: { command: ["a", "b"] } },
                },
                fs_read: {
                  class: "read",
                  args: { path: "path" },
                  constraints: { path_scope: "workspace", max_matches: 500 },
                },
              },
              signature: "ed25519:c2ln",
            },
          },
          { id: "pol_2", name: "Draft ideas", status: "draft", manifest: { tools: { git: { class: "write" } } } },
          { noId: true },
        ],
      }),
    );
    const list = await client.policies("wsp_1");
    const [url] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("http://127.0.0.1:4100/api/v1/policies?workspaceId=wsp_1");
    // The unreadable record is dropped, never rendered half-known.
    expect(list.policies).toHaveLength(2);
    const signed = list.policies[0]!;
    expect(signed.status).toBe("signed");
    expect(signed.manifestVersion).toBe("1.1");
    expect(signed.frameworks).toEqual(["EU-AI-ACT"]);
    // Rules are named in manifest order sorted by tool, with class, bound
    // arguments and constraint counts read from the signed manifest.
    expect(signed.rules.map((rule) => rule.tool)).toEqual(["fs_read", "shell"]);
    expect(signed.rules[0]).toMatchObject({
      toolClass: "read",
      args: ["path"],
      pathScope: "workspace",
      maxMatches: 500,
      denyCount: 0,
    });
    expect(signed.rules[1]).toMatchObject({
      toolClass: "irreversible",
      args: ["command"],
      denyCount: 2,
    });
    expect(list.policies[1]?.status).toBe("draft");
  });

  it("refuses a policy response with no policies array", async () => {
    const { client } = clientWith(jsonResponse(200, { starterPacks: [] }));
    await expect(client.policies("wsp_1")).rejects.toMatchObject({ kind: "invalid_response" });
  });

  it("lists stored evidence bundles and drops unreadable rows", async () => {
    const { client, fetchImpl } = clientWith(
      jsonResponse(200, {
        bundles: [
          {
            id: "evb_1",
            workspaceId: "wsp_1",
            bundleId: "bundle-1",
            bundleDigest: "a".repeat(64),
            receiptCount: 2,
            signerFingerprint: "SHA256:abc",
            verified: true,
            createdAt: "2026-12-10T00:00:00.000Z",
          },
          { noId: true },
        ],
      }),
    );
    const list = await client.evidenceBundles("wsp_1");
    const [url] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("http://127.0.0.1:4100/api/v1/evidence/bundles?workspaceId=wsp_1");
    expect(list.bundles).toHaveLength(1);
    expect(list.bundles[0]).toMatchObject({ id: "evb_1", receiptCount: 2, verified: true });
  });

  it("reads one bundle with its canonical document verbatim, checkpoint included", async () => {
    const document = {
      schema: "dirgha.evidence-bundle/1",
      receipts: [],
      checkpoint: { schema: "dirgha.evidence-checkpoint/1", count: 2 },
    };
    const { client, fetchImpl } = clientWith(
      jsonResponse(200, {
        bundle: {
          id: "evb_1",
          workspaceId: "wsp_1",
          bundleId: "bundle-1",
          bundleDigest: "a".repeat(64),
          receiptCount: 2,
          signerFingerprint: null,
          verified: true,
          createdAt: "2026-12-10T00:00:00.000Z",
          document,
        },
      }),
    );
    const bundle = await client.evidenceBundle("evb_1", "wsp_1");
    const [url] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("http://127.0.0.1:4100/api/v1/evidence/bundles/evb_1?workspaceId=wsp_1");
    expect(bundle.document).toEqual(document);
  });

  it("refuses an evidence bundle detail with no document", async () => {
    const { client } = clientWith(jsonResponse(200, { bundle: { id: "evb_1" } }));
    await expect(client.evidenceBundle("evb_1", "wsp_1")).rejects.toMatchObject({
      kind: "invalid_response",
    });
  });

  it("projects stack health with explicit unknowns when no lock is configured", async () => {
    const { client, fetchImpl } = clientWith(
      jsonResponse(200, {
        workspaceId: "wsp_1",
        generatedAt: "2026-12-10T00:00:00.000Z",
        status: "unknown",
        service: { name: "dirgha-control-plane", version: "0.1.0", database: "ok" },
        receiptSchema: "dirgha.decision-receipt/1",
        bundleSchema: "dirgha.evidence-bundle/1",
        checkpointSchema: "dirgha.evidence-checkpoint/1",
        stack: null,
        unknowns: ["stack lockfile not configured (DIRGHA_STACK_LOCK_PATH unset)"],
      }),
    );
    const health = await client.stackHealth("wsp_1");
    const [url] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("http://127.0.0.1:4100/api/v1/stack/health?workspaceId=wsp_1");
    expect(health.stack).toBeNull();
    expect(health.status).toBe("unknown");
    expect(health.unknowns[0]).toMatch(/not configured/);
    expect(health.receiptSchema).toBe("dirgha.decision-receipt/1");
  });

  it("parses a lockfile-backed stack health projection", async () => {
    const { client } = clientWith(
      jsonResponse(200, {
        workspaceId: "wsp_1",
        generatedAt: "2026-12-10T00:00:00.000Z",
        status: "ok",
        service: { name: "dirgha-control-plane", version: "0.1.0", database: "ok" },
        receiptSchema: "dirgha.decision-receipt/1",
        bundleSchema: "dirgha.evidence-bundle/1",
        checkpointSchema: "dirgha.evidence-checkpoint/1",
        stack: {
          source: "lockfile",
          schema: "dirgha.stack-lock/1",
          contract: "dirgha/1",
          profile: "team",
          createdAt: "2026-12-10T00:00:00.000Z",
          signaturePresent: true,
          modules: [
            {
              name: "lokahi",
              version: "1.4.0",
              apiVersion: 1,
              artifactDigest: "sha256:0123",
              sourceCommit: "abc123",
            },
          ],
          policy: { pack: "team-default/1", mode: "enforce", digest: null },
          evidence: { receipt: "dirgha.decision-receipt/1", export: "scitt+jsonl" },
          controlPlane: { enabled: true },
          services: [{ name: "gateway", readiness: "unknown", healthTarget: null }],
        },
        unknowns: ["policy.digest absent from lockfile"],
      }),
    );
    const health = await client.stackHealth("wsp_1");
    expect(health.stack?.modules[0]).toEqual({
      name: "lokahi",
      version: "1.4.0",
      apiVersion: 1,
      artifactDigest: "sha256:0123",
      sourceCommit: "abc123",
    });
    expect(health.stack?.policy.digest).toBeNull();
    expect(health.stack?.services[0]?.readiness).toBe("unknown");
  });

  describe("avatars", () => {
    const avatarPayload = {
      id: "avt_1",
      workspaceId: "wsp_1",
      name: "Dirgha Engineer",
      role: "Full-stack software engineer",
      instructions: "Verify every change with tests.",
      instructionsVersion: 2,
      model: "test/model",
      thinkingLevel: "medium",
      status: "idle",
      avatarColor: "terracotta",
      policyProfile: "standard",
      memoryScope: "workspace",
      budgetCents: 2500,
      spentCents: 125,
      capabilities: ["read_code"],
      templateId: "engineer",
      createdBy: "usr_1",
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-02T00:00:00.000Z",
      lastActiveAt: null,
    };

    const versionPayload = {
      id: "avv_1",
      avatarId: "avt_1",
      version: 2,
      instructions: "Verify every change with tests.",
      changedBy: "usr_1",
      changeNote: "tightened",
      createdAt: "2026-12-02T00:00:00.000Z",
    };

    it("lists workspace avatars with bearer auth and drops unreadable rows", async () => {
      const { client, fetchImpl } = clientWith(
        jsonResponse(200, {
          avatars: [avatarPayload, { id: "avt_bad", name: "Broken", status: "nonsense" }],
          count: 2,
        }),
      );
      const list = await client.listAvatars("wsp_1");
      const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
      expect(url).toBe("http://127.0.0.1:4100/api/v1/workspaces/wsp_1/avatars");
      expect(init.method).toBe("GET");
      expect((init.headers as Record<string, string>).authorization).toBe("Bearer drg_live_t");
      expect(init.credentials).toBe("omit");
      expect(list.avatars).toHaveLength(1);
      expect(list.count).toBe(2);
      expect(list.avatars[0]).toMatchObject({
        id: "avt_1",
        status: "idle",
        instructionsVersion: 2,
        budgetCents: 2500,
        templateId: "engineer",
      });
    });

    it("refuses an avatar list response without an avatars array", async () => {
      const { client } = clientWith(jsonResponse(200, { rows: [] }));
      await expect(client.listAvatars("wsp_1")).rejects.toMatchObject({
        kind: "invalid_response",
      });
    });

    it("reads one avatar with its instruction versions", async () => {
      const { client, fetchImpl } = clientWith(
        jsonResponse(200, { avatar: avatarPayload, versions: [versionPayload] }),
      );
      const detail = await client.getAvatar("wsp_1", "avt_1");
      const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
      expect(url).toBe("http://127.0.0.1:4100/api/v1/workspaces/wsp_1/avatars/avt_1");
      expect(init.method).toBe("GET");
      expect(detail.avatar.name).toBe("Dirgha Engineer");
      expect(detail.versions).toHaveLength(1);
      expect(detail.versions[0]).toMatchObject({ version: 2, changeNote: "tightened" });
    });

    it("refuses an avatar detail response missing its versions", async () => {
      const { client } = clientWith(jsonResponse(200, { avatar: avatarPayload }));
      await expect(client.getAvatar("wsp_1", "avt_1")).rejects.toMatchObject({
        kind: "invalid_response",
      });
    });

    it("creates an avatar from a template with POST and the template body", async () => {
      const { client, fetchImpl } = clientWith(
        jsonResponse(201, { avatar: { ...avatarPayload, name: "Builder" } }),
      );
      const created = await client.createAvatar("wsp_1", {
        name: "Builder",
        model: "test/model",
        templateId: "engineer",
      });
      const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
      expect(url).toBe("http://127.0.0.1:4100/api/v1/workspaces/wsp_1/avatars");
      expect(init.method).toBe("POST");
      expect((init.headers as Record<string, string>).authorization).toBe("Bearer drg_live_t");
      expect(JSON.parse(String(init.body))).toEqual({
        name: "Builder",
        model: "test/model",
        templateId: "engineer",
      });
      expect(created.name).toBe("Builder");
    });

    it("refuses a create response with no readable avatar", async () => {
      const { client } = clientWith(jsonResponse(201, { ok: true }));
      await expect(
        client.createAvatar("wsp_1", { name: "Builder", model: "m", templateId: "engineer" }),
      ).rejects.toMatchObject({ kind: "invalid_response" });
    });

    it("patches instructions and status with PATCH", async () => {
      const { client, fetchImpl } = clientWith(
        jsonResponse(200, { avatar: { ...avatarPayload, status: "paused" } }),
      );
      const updated = await client.updateAvatar("wsp_1", "avt_1", { status: "paused" });
      const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
      expect(url).toBe("http://127.0.0.1:4100/api/v1/workspaces/wsp_1/avatars/avt_1");
      expect(init.method).toBe("PATCH");
      expect(JSON.parse(String(init.body))).toEqual({ status: "paused" });
      expect(updated.status).toBe("paused");
    });

    it("refuses an update response with an unknown status", async () => {
      const { client } = clientWith(
        jsonResponse(200, { avatar: { ...avatarPayload, status: "retired" } }),
      );
      await expect(
        client.updateAvatar("wsp_1", "avt_1", { status: "paused" }),
      ).rejects.toMatchObject({ kind: "invalid_response" });
    });

    it("deletes an avatar with DELETE and requires an ok acknowledgement", async () => {
      const { client, fetchImpl } = clientWith(jsonResponse(200, { ok: true }));
      await client.deleteAvatar("wsp_1", "avt_1");
      const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
      expect(url).toBe("http://127.0.0.1:4100/api/v1/workspaces/wsp_1/avatars/avt_1");
      expect(init.method).toBe("DELETE");

      const malformed = clientWith(jsonResponse(200, { deleted: true }));
      await expect(
        malformed.client.deleteAvatar("wsp_1", "avt_1"),
      ).rejects.toMatchObject({ kind: "invalid_response" });
    });

    it("lists avatar versions from the versions sub-route", async () => {
      const { client, fetchImpl } = clientWith(
        jsonResponse(200, { versions: [versionPayload, { id: "avv_bad" }] }),
      );
      const result = await client.listAvatarVersions("wsp_1", "avt_1");
      const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
      expect(url).toBe("http://127.0.0.1:4100/api/v1/workspaces/wsp_1/avatars/avt_1/versions");
      expect(init.method).toBe("GET");
      expect(result.versions).toHaveLength(1);
      expect(result.versions[0]?.version).toBe(2);
    });

    it("lists avatar templates and refuses a response without templates", async () => {
      const { client, fetchImpl } = clientWith(
        jsonResponse(200, {
          templates: [
            {
              id: "engineer",
              name: "Dirgha Engineer",
              role: "Full-stack software engineer",
              description: "Writes and verifies changes.",
              instructions: "Verify every change.",
              thinkingLevel: "medium",
              avatarColor: "terracotta",
              policyProfile: "standard",
              memoryScope: "workspace",
              capabilities: ["read_code"],
            },
            { id: "broken", name: "Broken", thinkingLevel: "maximum" },
          ],
        }),
      );
      const result = await client.listAvatarTemplates("wsp_1");
      const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
      expect(url).toBe("http://127.0.0.1:4100/api/v1/workspaces/wsp_1/avatar-templates");
      expect(init.method).toBe("GET");
      expect(result.templates).toHaveLength(1);
      expect(result.templates[0]).toMatchObject({ id: "engineer", thinkingLevel: "medium" });

      const malformed = clientWith(jsonResponse(200, { avatarTemplates: [] }));
      await expect(
        malformed.client.listAvatarTemplates("wsp_1"),
      ).rejects.toMatchObject({ kind: "invalid_response" });
    });
  });

  describe("avatar teams, tasks, memory, computers, usage and automations", () => {
    const avatarPayload = {
      id: "avt_1",
      workspaceId: "wsp_1",
      name: "Dirgha Engineer",
      role: "Full-stack software engineer",
      instructions: "Verify every change with tests.",
      instructionsVersion: 2,
      model: "test/model",
      thinkingLevel: "medium",
      status: "idle",
      avatarColor: "terracotta",
      policyProfile: "standard",
      memoryScope: "workspace",
      budgetCents: 2500,
      spentCents: 125,
      capabilities: ["read_code"],
      templateId: "engineer",
      createdBy: "usr_1",
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-02T00:00:00.000Z",
      lastActiveAt: null,
    };

    const teamPayload = {
      id: "team_1",
      workspaceId: "wsp_1",
      name: "Release Team",
      description: "Ships releases.",
      leadAvatarId: "avt_1",
      memberCount: 2,
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:00:00.000Z",
    };

    const memberPayload = {
      avatarId: "avt_1",
      memberRole: "captain",
      joinedAt: "2026-12-01T00:00:00.000Z",
      avatar: {
        id: "avt_1",
        name: "Dirgha Engineer",
        role: "Full-stack software engineer",
        status: "idle",
        model: "test/model",
      },
    };

    const messagePayload = {
      id: "msg_1",
      teamId: "team_1",
      workspaceId: "wsp_1",
      senderAvatarId: null,
      senderUserId: "usr_1",
      content: "@Arniko Verifier review the release",
      mentions: [{ avatarId: "avt_2", name: "Arniko Verifier" }],
      taskId: "task_1",
      createdAt: "2026-12-01T00:00:00.000Z",
    };

    const taskPayload = {
      id: "task_1",
      workspaceId: "wsp_1",
      teamId: "team_1",
      avatarId: "avt_2",
      title: "Review the release",
      description: "@Arniko Verifier review the release",
      status: "queued",
      createdBy: "usr_1",
      creatorType: "user",
      sourceMessageId: "msg_1",
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:00:00.000Z",
      completedAt: null,
    };

    const memoryPayload = {
      id: "mem_1",
      workspaceId: "wsp_1",
      agentId: "avt_1",
      scope: "workspace",
      category: "decision",
      content: "Run tests before tagging",
      sourceThreadId: null,
      pinned: true,
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:00:00.000Z",
    };

    const computerPayload = {
      id: "cmp_1",
      workspaceId: "wsp_1",
      avatarId: "avt_1",
      label: "dev-box",
      kind: "docker",
      status: "offline",
      rootPath: "/work",
      capabilities: ["node"],
      lastSeenAt: null,
      takeoverBy: null,
      takeoverAt: null,
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:00:00.000Z",
    };

    const automationPayload = {
      id: "aut_1",
      workspaceId: "wsp_1",
      name: "Daily triage",
      prompt: "Triage new issues",
      triggerType: "cron",
      schedule: "0 9 * * *",
      timezone: "UTC",
      enabled: true,
      avatarId: "avt_1",
      createdBy: "usr_1",
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:00:00.000Z",
      lastRunAt: "2026-12-10T09:00:00.000Z",
      nextRunAt: "2026-12-11T09:00:00.000Z",
    };

    it("lists avatar teams, drops unreadable rows and refuses a response with no teams array", async () => {
      const { client, fetchImpl } = clientWith(
        jsonResponse(200, { teams: [teamPayload, { id: "team_bad" }], count: 2 }),
      );
      const list = await client.listAvatarTeams("wsp_1");
      const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
      expect(url).toBe("http://127.0.0.1:4100/api/v1/workspaces/wsp_1/avatar-teams");
      expect(init.method).toBe("GET");
      expect(list.teams).toHaveLength(1);
      expect(list.count).toBe(2);
      expect(list.teams[0]).toMatchObject({
        id: "team_1",
        leadAvatarId: "avt_1",
        memberCount: 2,
      });

      const malformed = clientWith(jsonResponse(200, { counts: [] }));
      await expect(malformed.client.listAvatarTeams("wsp_1")).rejects.toMatchObject({
        kind: "invalid_response",
      });
    });

    it("creates, updates and deletes an avatar team with the expected verbs", async () => {
      const created = clientWith(jsonResponse(201, { team: teamPayload }));
      const team = await created.client.createAvatarTeam("wsp_1", {
        name: "Release Team",
        description: "Ships releases.",
        leadAvatarId: "avt_1",
      });
      const [url, init] = created.fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
      expect(url).toBe("http://127.0.0.1:4100/api/v1/workspaces/wsp_1/avatar-teams");
      expect(init.method).toBe("POST");
      expect(JSON.parse(String(init.body))).toEqual({
        name: "Release Team",
        description: "Ships releases.",
        leadAvatarId: "avt_1",
      });
      expect(team.name).toBe("Release Team");

      const badCreate = clientWith(jsonResponse(201, { ok: true }));
      await expect(
        badCreate.client.createAvatarTeam("wsp_1", { name: "X" }),
      ).rejects.toMatchObject({ kind: "invalid_response" });

      const patched = clientWith(
        jsonResponse(200, { team: { ...teamPayload, name: "Release Crew" } }),
      );
      const updated = await patched.client.updateAvatarTeam("wsp_1", "team_1", {
        name: "Release Crew",
      });
      const [patchUrl, patchInit] = patched.fetchImpl.mock.calls[0] as unknown as [
        string,
        RequestInit,
      ];
      expect(patchUrl).toBe("http://127.0.0.1:4100/api/v1/workspaces/wsp_1/avatar-teams/team_1");
      expect(patchInit.method).toBe("PATCH");
      expect(JSON.parse(String(patchInit.body))).toEqual({ name: "Release Crew" });
      expect(updated.name).toBe("Release Crew");

      const deleted = clientWith(jsonResponse(200, { ok: true }));
      await deleted.client.deleteAvatarTeam("wsp_1", "team_1");
      const [delUrl, delInit] = deleted.fetchImpl.mock.calls[0] as unknown as [
        string,
        RequestInit,
      ];
      expect(delUrl).toBe("http://127.0.0.1:4100/api/v1/workspaces/wsp_1/avatar-teams/team_1");
      expect(delInit.method).toBe("DELETE");

      const badDelete = clientWith(jsonResponse(200, { deleted: true }));
      await expect(badDelete.client.deleteAvatarTeam("wsp_1", "team_1")).rejects.toMatchObject({
        kind: "invalid_response",
      });
    });

    it("reads one team with members, messages and tasks and refuses malformed detail shapes", async () => {
      const { client, fetchImpl } = clientWith(
        jsonResponse(200, {
          team: teamPayload,
          members: [
            memberPayload,
            {
              avatarId: "avt_bad",
              memberRole: "owner",
              avatar: { id: "avt_bad", name: "Bad" },
            },
          ],
          messages: [messagePayload, { id: "msg_bad" }],
          tasks: [taskPayload, { id: "task_bad", title: "Broken", status: "paused" }],
        }),
      );
      const detail = await client.getAvatarTeam("wsp_1", "team_1");
      const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
      expect(url).toBe("http://127.0.0.1:4100/api/v1/workspaces/wsp_1/avatar-teams/team_1");
      expect(init.method).toBe("GET");
      expect(detail.team.id).toBe("team_1");
      expect(detail.members).toHaveLength(1);
      expect(detail.members[0]).toMatchObject({ avatarId: "avt_1", memberRole: "captain" });
      expect(detail.members[0]?.avatar.name).toBe("Dirgha Engineer");
      expect(detail.messages).toHaveLength(1);
      expect(detail.messages[0]?.mentions).toEqual([
        { avatarId: "avt_2", name: "Arniko Verifier" },
      ]);
      expect(detail.tasks).toHaveLength(1);
      expect(detail.tasks[0]).toMatchObject({
        id: "task_1",
        status: "queued",
        avatarId: "avt_2",
      });

      const missingArrays = clientWith(
        jsonResponse(200, { team: teamPayload, members: [], messages: [] }),
      );
      await expect(
        missingArrays.client.getAvatarTeam("wsp_1", "team_1"),
      ).rejects.toMatchObject({ kind: "invalid_response" });

      const badTeam = clientWith(
        jsonResponse(200, { team: { id: "" }, members: [], messages: [], tasks: [] }),
      );
      await expect(
        badTeam.client.getAvatarTeam("wsp_1", "team_1"),
      ).rejects.toMatchObject({ kind: "invalid_response" });
    });

    it("adds and removes team members", async () => {
      const { client, fetchImpl } = clientWith(
        jsonResponse(201, { member: memberPayload }),
      );
      const member = await client.addAvatarTeamMember("wsp_1", "team_1", {
        avatarId: "avt_1",
        memberRole: "captain",
      });
      const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
      expect(url).toBe(
        "http://127.0.0.1:4100/api/v1/workspaces/wsp_1/avatar-teams/team_1/members",
      );
      expect(init.method).toBe("POST");
      expect(JSON.parse(String(init.body))).toEqual({
        avatarId: "avt_1",
        memberRole: "captain",
      });
      expect(member.memberRole).toBe("captain");

      const badMember = clientWith(
        jsonResponse(201, {
          member: {
            avatarId: "avt_1",
            memberRole: "owner",
            avatar: { id: "avt_1", name: "X" },
          },
        }),
      );
      await expect(
        badMember.client.addAvatarTeamMember("wsp_1", "team_1", { avatarId: "avt_1" }),
      ).rejects.toMatchObject({ kind: "invalid_response" });

      const removed = clientWith(jsonResponse(200, { ok: true }));
      await removed.client.removeAvatarTeamMember("wsp_1", "team_1", "avt_1");
      const [delUrl, delInit] = removed.fetchImpl.mock.calls[0] as unknown as [
        string,
        RequestInit,
      ];
      expect(delUrl).toBe(
        "http://127.0.0.1:4100/api/v1/workspaces/wsp_1/avatar-teams/team_1/members/avt_1",
      );
      expect(delInit.method).toBe("DELETE");

      const badRemove = clientWith(jsonResponse(200, { removed: true }));
      await expect(
        badRemove.client.removeAvatarTeamMember("wsp_1", "team_1", "avt_1"),
      ).rejects.toMatchObject({ kind: "invalid_response" });
    });

    it("lists and posts team messages with delegated tasks", async () => {
      const list = clientWith(
        jsonResponse(200, { messages: [messagePayload, { id: "msg_bad" }] }),
      );
      const listed = await list.client.listAvatarTeamMessages("wsp_1", "team_1");
      const [listUrl, listInit] = list.fetchImpl.mock.calls[0] as unknown as [
        string,
        RequestInit,
      ];
      expect(listUrl).toBe(
        "http://127.0.0.1:4100/api/v1/workspaces/wsp_1/avatar-teams/team_1/messages",
      );
      expect(listInit.method).toBe("GET");
      expect(listed.messages).toHaveLength(1);

      const badList = clientWith(jsonResponse(200, { rows: [] }));
      await expect(
        badList.client.listAvatarTeamMessages("wsp_1", "team_1"),
      ).rejects.toMatchObject({ kind: "invalid_response" });

      const posted = clientWith(
        jsonResponse(201, {
          message: messagePayload,
          delegatedTasks: [
            taskPayload,
            { id: "task_bad", title: "Broken", status: "nope" },
          ],
        }),
      );
      const result = await posted.client.postAvatarTeamMessage("wsp_1", "team_1", {
        content: "@Arniko Verifier review the release",
        senderAvatarId: "avt_1",
      });
      const [postUrl, postInit] = posted.fetchImpl.mock.calls[0] as unknown as [
        string,
        RequestInit,
      ];
      expect(postUrl).toBe(
        "http://127.0.0.1:4100/api/v1/workspaces/wsp_1/avatar-teams/team_1/messages",
      );
      expect(postInit.method).toBe("POST");
      expect(JSON.parse(String(postInit.body))).toEqual({
        content: "@Arniko Verifier review the release",
        senderAvatarId: "avt_1",
      });
      expect(result.message.mentions[0]?.name).toBe("Arniko Verifier");
      expect(result.delegatedTasks).toHaveLength(1);
      expect(result.delegatedTasks[0]?.id).toBe("task_1");

      const badPost = clientWith(jsonResponse(201, { message: messagePayload }));
      await expect(
        badPost.client.postAvatarTeamMessage("wsp_1", "team_1", { content: "hi" }),
      ).rejects.toMatchObject({ kind: "invalid_response" });
    });

    it("lists the Captain fleet and parses an approval-gated act response", async () => {
      const fleetAvatar = {
        id: "avt_1",
        name: "Dirgha Engineer",
        role: "Full-stack software engineer",
        status: "idle",
        model: "test/model",
        instructionsVersion: 2,
      };
      const fleetClient = clientWith(
        jsonResponse(200, { fleet: [fleetAvatar, { name: "broken" }] }),
      );
      const fleet = await fleetClient.client.captainListFleet("wsp_1", "team_1", {
        actorAvatarId: "avt_1",
      });
      const [fleetUrl, fleetInit] = fleetClient.fetchImpl.mock.calls[0] as unknown as [
        string,
        RequestInit,
      ];
      expect(fleetUrl).toBe(
        "http://127.0.0.1:4100/api/v1/workspaces/wsp_1/avatar-teams/team_1/captain/list-fleet",
      );
      expect(fleetInit.method).toBe("POST");
      expect(JSON.parse(String(fleetInit.body))).toEqual({ actorAvatarId: "avt_1" });
      expect(fleet.fleet).toHaveLength(1);
      expect(fleet.fleet[0]).toMatchObject({ id: "avt_1", instructionsVersion: 2 });

      const badFleet = clientWith(jsonResponse(200, { avatars: [] }));
      await expect(
        badFleet.client.captainListFleet("wsp_1", "team_1", { actorAvatarId: "avt_1" }),
      ).rejects.toMatchObject({ kind: "invalid_response" });

      const approval = {
        id: "apr_cap_1",
        workspaceId: "wsp_1",
        tool: "avatar.captain",
        action: "set_child_model",
        target: "avt_2",
        input: {
          tool: "set_child_model",
          targetAvatarId: "avt_2",
          payload: { model: "test/new-model" },
        },
        hostDigest: "a".repeat(64),
        ruleId: null,
        ttlSeconds: 45,
        requestedAt: "2026-12-19T00:00:00.000Z",
        expiresAt: "2026-12-19T00:00:45.000Z",
        status: "pending",
        secondsRemaining: 44,
      };
      const act = clientWith(
        jsonResponse(202, {
          status: "pending_approval",
          approvalId: "apr_cap_1",
          approval,
        }),
      );
      const result = await act.client.captainAct("wsp_1", "team_1", {
        actorAvatarId: "avt_1",
        tool: "set_child_model",
        targetAvatarId: "avt_2",
        payload: { model: "test/new-model" },
      });
      const [actUrl, actInit] = act.fetchImpl.mock.calls[0] as unknown as [
        string,
        RequestInit,
      ];
      expect(actUrl).toBe(
        "http://127.0.0.1:4100/api/v1/workspaces/wsp_1/avatar-teams/team_1/captain/act",
      );
      expect(actInit.method).toBe("POST");
      expect(JSON.parse(String(actInit.body))).toEqual({
        actorAvatarId: "avt_1",
        tool: "set_child_model",
        targetAvatarId: "avt_2",
        payload: { model: "test/new-model" },
      });
      expect(result.status).toBe("pending_approval");
      expect(result.approvalId).toBe("apr_cap_1");
      expect(result.approval.action).toBe("set_child_model");

      const archiveAct = clientWith(
        jsonResponse(202, {
          status: "pending_approval",
          approvalId: "apr_cap_2",
          approval: { ...approval, id: "apr_cap_2", action: "archive_child" },
        }),
      );
      await archiveAct.client.captainAct("wsp_1", "team_1", {
        actorAvatarId: "avt_1",
        tool: "archive_child",
        targetAvatarId: "avt_2",
      });
      const [, archiveInit] = archiveAct.fetchImpl.mock.calls[0] as unknown as [
        string,
        RequestInit,
      ];
      expect(JSON.parse(String(archiveInit.body))).toMatchObject({
        tool: "archive_child",
        payload: null,
      });

      const badAct = clientWith(
        jsonResponse(202, { status: "pending_approval", approvalId: "apr_cap_1" }),
      );
      await expect(
        badAct.client.captainAct("wsp_1", "team_1", {
          actorAvatarId: "avt_1",
          tool: "archive_child",
          targetAvatarId: "avt_2",
        }),
      ).rejects.toMatchObject({ kind: "invalid_response" });
    });

    it("lists, creates and updates avatar tasks", async () => {
      const listed = clientWith(
        jsonResponse(200, {
          tasks: [taskPayload, { id: "task_bad", title: "Broken", status: "done" }],
          count: 2,
        }),
      );
      const list = await listed.client.listAvatarTasks("wsp_1", {
        avatarId: "avt_2",
        status: "queued",
      });
      const [url, init] = listed.fetchImpl.mock.calls[0] as unknown as [
        string,
        RequestInit,
      ];
      expect(url).toBe(
        "http://127.0.0.1:4100/api/v1/workspaces/wsp_1/avatar-tasks?avatarId=avt_2&status=queued",
      );
      expect(init.method).toBe("GET");
      expect(list.tasks).toHaveLength(1);
      expect(list.count).toBe(2);

      const unfiltered = clientWith(jsonResponse(200, { tasks: [], count: 0 }));
      await unfiltered.client.listAvatarTasks("wsp_1");
      expect(
        (unfiltered.fetchImpl.mock.calls[0] as unknown as [string])[0],
      ).toBe("http://127.0.0.1:4100/api/v1/workspaces/wsp_1/avatar-tasks");

      const badList = clientWith(jsonResponse(200, { items: [] }));
      await expect(badList.client.listAvatarTasks("wsp_1")).rejects.toMatchObject({
        kind: "invalid_response",
      });

      const created = clientWith(jsonResponse(201, { task: taskPayload }));
      const task = await created.client.createAvatarTask("wsp_1", {
        title: "Review the release",
        description: "Please review",
        avatarId: "avt_2",
        teamId: "team_1",
      });
      const [createUrl, createInit] = created.fetchImpl.mock.calls[0] as unknown as [
        string,
        RequestInit,
      ];
      expect(createUrl).toBe("http://127.0.0.1:4100/api/v1/workspaces/wsp_1/avatar-tasks");
      expect(createInit.method).toBe("POST");
      expect(JSON.parse(String(createInit.body))).toEqual({
        title: "Review the release",
        description: "Please review",
        avatarId: "avt_2",
        teamId: "team_1",
      });
      expect(task.id).toBe("task_1");

      const badCreate = clientWith(jsonResponse(201, { ok: true }));
      await expect(
        badCreate.client.createAvatarTask("wsp_1", { title: "Review" }),
      ).rejects.toMatchObject({ kind: "invalid_response" });

      const updated = clientWith(
        jsonResponse(200, { task: { ...taskPayload, status: "working" } }),
      );
      const patched = await updated.client.updateAvatarTask("wsp_1", "task_1", {
        status: "working",
      });
      const [patchUrl, patchInit] = updated.fetchImpl.mock.calls[0] as unknown as [
        string,
        RequestInit,
      ];
      expect(patchUrl).toBe(
        "http://127.0.0.1:4100/api/v1/workspaces/wsp_1/avatar-tasks/task_1",
      );
      expect(patchInit.method).toBe("PATCH");
      expect(JSON.parse(String(patchInit.body))).toEqual({ status: "working" });
      expect(patched.status).toBe("working");

      const badUpdate = clientWith(
        jsonResponse(200, { task: { ...taskPayload, status: "retired" } }),
      );
      await expect(
        badUpdate.client.updateAvatarTask("wsp_1", "task_1", { status: "working" }),
      ).rejects.toMatchObject({ kind: "invalid_response" });
    });

    it("lists, creates, updates and deletes avatar memory", async () => {
      const listed = clientWith(
        jsonResponse(200, {
          memories: [
            memoryPayload,
            { id: "mem_bad", content: "x", category: "fact", scope: "workspace", pinned: "yes" },
          ],
          count: 2,
        }),
      );
      const list = await listed.client.listAvatarMemories("wsp_1", "avt_1");
      const [listUrl, listInit] = listed.fetchImpl.mock.calls[0] as unknown as [
        string,
        RequestInit,
      ];
      expect(listUrl).toBe(
        "http://127.0.0.1:4100/api/v1/workspaces/wsp_1/avatars/avt_1/memories",
      );
      expect(listInit.method).toBe("GET");
      expect(list.memories).toHaveLength(1);
      expect(list.memories[0]).toMatchObject({ id: "mem_1", pinned: true, category: "decision" });
      expect(list.count).toBe(2);

      const badList = clientWith(jsonResponse(200, { memories: "no" }));
      await expect(
        badList.client.listAvatarMemories("wsp_1", "avt_1"),
      ).rejects.toMatchObject({ kind: "invalid_response" });

      const created = clientWith(
        jsonResponse(201, {
          memory: { ...memoryPayload, id: "mem_2", pinned: false },
          created: true,
          traceId: "trc_1",
        }),
      );
      const write = await created.client.createAvatarMemory("wsp_1", "avt_1", {
        content: "Run tests before tagging",
        category: "decision",
        pinned: true,
      });
      const [createUrl, createInit] = created.fetchImpl.mock.calls[0] as unknown as [
        string,
        RequestInit,
      ];
      expect(createUrl).toBe(
        "http://127.0.0.1:4100/api/v1/workspaces/wsp_1/avatars/avt_1/memories",
      );
      expect(createInit.method).toBe("POST");
      expect(JSON.parse(String(createInit.body))).toEqual({
        content: "Run tests before tagging",
        category: "decision",
        pinned: true,
      });
      expect(write.created).toBe(true);
      expect(write.traceId).toBe("trc_1");
      expect(write.memory.id).toBe("mem_2");

      const duplicate = clientWith(
        jsonResponse(201, {
          memory: { ...memoryPayload, pinned: false },
          created: false,
        }),
      );
      const dupe = await duplicate.client.createAvatarMemory("wsp_1", "avt_1", {
        content: "Run tests before tagging",
      });
      expect(dupe.created).toBe(false);
      expect(dupe.traceId).toBeNull();

      const badCreate = clientWith(
        jsonResponse(201, {
          memory: { ...memoryPayload, id: "mem_2", pinned: false },
          created: "yes",
        }),
      );
      await expect(
        badCreate.client.createAvatarMemory("wsp_1", "avt_1", { content: "x" }),
      ).rejects.toMatchObject({ kind: "invalid_response" });

      const updated = clientWith(
        jsonResponse(200, {
          memory: { ...memoryPayload, content: "Edited", pinned: false },
        }),
      );
      const memory = await updated.client.updateAvatarMemory("wsp_1", "avt_1", "mem_1", {
        content: "Edited",
        pinned: false,
      });
      const [patchUrl, patchInit] = updated.fetchImpl.mock.calls[0] as unknown as [
        string,
        RequestInit,
      ];
      expect(patchUrl).toBe(
        "http://127.0.0.1:4100/api/v1/workspaces/wsp_1/avatars/avt_1/memories/mem_1",
      );
      expect(patchInit.method).toBe("PATCH");
      expect(JSON.parse(String(patchInit.body))).toEqual({
        content: "Edited",
        pinned: false,
      });
      expect(memory.content).toBe("Edited");

      const badUpdate = clientWith(jsonResponse(200, { memory: null }));
      await expect(
        badUpdate.client.updateAvatarMemory("wsp_1", "avt_1", "mem_1", { pinned: true }),
      ).rejects.toMatchObject({ kind: "invalid_response" });

      const deleted = clientWith(jsonResponse(200, { ok: true }));
      await deleted.client.deleteAvatarMemory("wsp_1", "avt_1", "mem_1");
      const [delUrl, delInit] = deleted.fetchImpl.mock.calls[0] as unknown as [
        string,
        RequestInit,
      ];
      expect(delUrl).toBe(
        "http://127.0.0.1:4100/api/v1/workspaces/wsp_1/avatars/avt_1/memories/mem_1",
      );
      expect(delInit.method).toBe("DELETE");

      const badDelete = clientWith(jsonResponse(200, { ok: false }));
      await expect(
        badDelete.client.deleteAvatarMemory("wsp_1", "avt_1", "mem_1"),
      ).rejects.toMatchObject({ kind: "invalid_response" });
    });

    it("lists, registers, heartbeats, takes over, releases and deletes avatar computers", async () => {
      const listed = clientWith(
        jsonResponse(200, {
          computers: [
            computerPayload,
            { id: "cmp_bad", label: "Bad", kind: "mainframe", status: "ready" },
          ],
          count: 2,
        }),
      );
      const list = await listed.client.listAvatarComputers("wsp_1", "avt_1");
      const [listUrl, listInit] = listed.fetchImpl.mock.calls[0] as unknown as [
        string,
        RequestInit,
      ];
      expect(listUrl).toBe(
        "http://127.0.0.1:4100/api/v1/workspaces/wsp_1/avatars/avt_1/computers",
      );
      expect(listInit.method).toBe("GET");
      expect(list.computers).toHaveLength(1);
      expect(list.computers[0]).toMatchObject({
        id: "cmp_1",
        kind: "docker",
        status: "offline",
        rootPath: "/work",
      });
      expect(list.count).toBe(2);

      const badList = clientWith(jsonResponse(200, { computers: null }));
      await expect(
        badList.client.listAvatarComputers("wsp_1", "avt_1"),
      ).rejects.toMatchObject({ kind: "invalid_response" });

      const created = clientWith(
        jsonResponse(201, { computer: computerPayload }),
      );
      const computer = await created.client.createAvatarComputer("wsp_1", "avt_1", {
        label: "dev-box",
        kind: "docker",
        rootPath: "/work",
        capabilities: ["node"],
      });
      const [createUrl, createInit] = created.fetchImpl.mock.calls[0] as unknown as [
        string,
        RequestInit,
      ];
      expect(createUrl).toBe(
        "http://127.0.0.1:4100/api/v1/workspaces/wsp_1/avatars/avt_1/computers",
      );
      expect(createInit.method).toBe("POST");
      expect(JSON.parse(String(createInit.body))).toEqual({
        label: "dev-box",
        kind: "docker",
        rootPath: "/work",
        capabilities: ["node"],
      });
      expect(computer.id).toBe("cmp_1");

      const badCreate = clientWith(
        jsonResponse(201, { computer: { ...computerPayload, status: "sleeping" } }),
      );
      await expect(
        badCreate.client.createAvatarComputer("wsp_1", "avt_1", { label: "dev-box" }),
      ).rejects.toMatchObject({ kind: "invalid_response" });

      const heartbeat = clientWith(
        jsonResponse(200, {
          computer: {
            ...computerPayload,
            status: "ready",
            lastSeenAt: "2026-12-19T00:00:00.000Z",
          },
        }),
      );
      const beat = await heartbeat.client.heartbeatAvatarComputer(
        "wsp_1",
        "avt_1",
        "cmp_1",
        { status: "ready" },
      );
      const [hbUrl, hbInit] = heartbeat.fetchImpl.mock.calls[0] as unknown as [
        string,
        RequestInit,
      ];
      expect(hbUrl).toBe(
        "http://127.0.0.1:4100/api/v1/workspaces/wsp_1/avatars/avt_1/computers/cmp_1/heartbeat",
      );
      expect(hbInit.method).toBe("POST");
      expect(JSON.parse(String(hbInit.body))).toEqual({ status: "ready" });
      expect(beat.status).toBe("ready");
      expect(beat.lastSeenAt).toBe("2026-12-19T00:00:00.000Z");

      const takeover = clientWith(
        jsonResponse(200, {
          computer: { ...computerPayload, status: "takeover", takeoverBy: "usr_1" },
        }),
      );
      const taken = await takeover.client.takeoverAvatarComputer("wsp_1", "avt_1", "cmp_1");
      const [toUrl, toInit] = takeover.fetchImpl.mock.calls[0] as unknown as [
        string,
        RequestInit,
      ];
      expect(toUrl).toBe(
        "http://127.0.0.1:4100/api/v1/workspaces/wsp_1/avatars/avt_1/computers/cmp_1/takeover",
      );
      expect(toInit.method).toBe("POST");
      expect(taken.status).toBe("takeover");
      expect(taken.takeoverBy).toBe("usr_1");

      const release = clientWith(
        jsonResponse(200, { computer: { ...computerPayload, status: "ready" } }),
      );
      const released = await release.client.releaseAvatarComputer("wsp_1", "avt_1", "cmp_1");
      const [relUrl, relInit] = release.fetchImpl.mock.calls[0] as unknown as [
        string,
        RequestInit,
      ];
      expect(relUrl).toBe(
        "http://127.0.0.1:4100/api/v1/workspaces/wsp_1/avatars/avt_1/computers/cmp_1/release",
      );
      expect(relInit.method).toBe("POST");
      expect(released.status).toBe("ready");

      const badTakeover = clientWith(
        jsonResponse(200, { computer: { ...computerPayload, status: "unknown" } }),
      );
      await expect(
        badTakeover.client.takeoverAvatarComputer("wsp_1", "avt_1", "cmp_1"),
      ).rejects.toMatchObject({ kind: "invalid_response" });

      const deleted = clientWith(jsonResponse(200, { ok: true }));
      await deleted.client.deleteAvatarComputer("wsp_1", "avt_1", "cmp_1");
      const [delUrl, delInit] = deleted.fetchImpl.mock.calls[0] as unknown as [
        string,
        RequestInit,
      ];
      expect(delUrl).toBe(
        "http://127.0.0.1:4100/api/v1/workspaces/wsp_1/avatars/avt_1/computers/cmp_1",
      );
      expect(delInit.method).toBe("DELETE");

      const badDelete = clientWith(jsonResponse(200, {}));
      await expect(
        badDelete.client.deleteAvatarComputer("wsp_1", "avt_1", "cmp_1"),
      ).rejects.toMatchObject({ kind: "invalid_response" });
    });

    it("records avatar usage and maps a 409 budget refusal to conflict", async () => {
      const { client, fetchImpl } = clientWith(
        jsonResponse(200, { avatar: { ...avatarPayload, spentCents: 375 } }),
      );
      const result = await client.recordAvatarUsage("wsp_1", "avt_1", {
        cents: 250,
        note: "one run",
      });
      const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
      expect(url).toBe("http://127.0.0.1:4100/api/v1/workspaces/wsp_1/avatars/avt_1/usage");
      expect(init.method).toBe("POST");
      expect(JSON.parse(String(init.body))).toEqual({ cents: 250, note: "one run" });
      expect(result.avatar.spentCents).toBe(375);

      const conflict = clientWith(
        jsonResponse(409, {
          error: { code: "conflict", message: "Avatar budget exceeded" },
        }),
      );
      const failure = (await conflict.client
        .recordAvatarUsage("wsp_1", "avt_1", { cents: 99999 })
        .catch((error: unknown) => error)) as ControlPlaneError;
      expect(failure.kind).toBe("conflict");
      expect(failure.status).toBe(409);
      expect(failure.message).toBe("Avatar budget exceeded");

      const malformed = clientWith(jsonResponse(200, { spentCents: 375 }));
      await expect(
        malformed.client.recordAvatarUsage("wsp_1", "avt_1", { cents: 250 }),
      ).rejects.toMatchObject({ kind: "invalid_response" });
    });

    it("lists automations with their avatar binding and drops unreadable rows", async () => {
      const { client, fetchImpl } = clientWith(
        jsonResponse(200, {
          automations: [
            automationPayload,
            { id: "aut_bad", name: "Broken", triggerType: "manual", enabled: true },
            { id: "aut_bad2", name: "Broken", triggerType: "cron", enabled: "yes" },
          ],
        }),
      );
      const list = await client.listAutomations("wsp_1");
      const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
      expect(url).toBe("http://127.0.0.1:4100/api/v1/workspaces/wsp_1/automations");
      expect(init.method).toBe("GET");
      expect(list.automations).toHaveLength(1);
      expect(list.automations[0]).toMatchObject({
        id: "aut_1",
        avatarId: "avt_1",
        name: "Daily triage",
        enabled: true,
        triggerType: "cron",
        lastRunAt: "2026-12-10T09:00:00.000Z",
      });

      const malformed = clientWith(jsonResponse(200, { automations: {} }));
      await expect(malformed.client.listAutomations("wsp_1")).rejects.toMatchObject({
        kind: "invalid_response",
      });
    });
  });
});
