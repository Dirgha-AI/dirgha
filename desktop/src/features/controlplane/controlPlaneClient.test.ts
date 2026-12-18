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
});
