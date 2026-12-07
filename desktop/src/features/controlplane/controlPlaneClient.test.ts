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

  it("lists schedules for a workspace and parses the stored rows", async () => {
    const { client, fetchImpl } = clientWith(
      jsonResponse(200, {
        schedules: [
          {
            id: "sch_1",
            workspaceId: "wsp_1",
            name: "nightly-report",
            cronExpr: "0 9 * * *",
            command: "Summarise yesterday's traces",
            enabled: true,
            lastRunAt: null,
            nextRunAt: "2026-12-08T09:00:00.000Z",
            createdBy: "usr_1",
            createdAt: "2026-12-07T09:00:00.000Z",
            updatedAt: "2026-12-07T09:00:00.000Z",
          },
          { name: "no id, rejected at the boundary" },
        ],
      }),
    );
    const { schedules } = await client.listSchedules("wsp_1");
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("http://127.0.0.1:4100/api/v1/workspaces/wsp_1/schedules");
    expect(init.method ?? "GET").toBe("GET");
    expect(schedules).toHaveLength(1);
    expect(schedules[0]?.nextRunAt).toBe("2026-12-08T09:00:00.000Z");
    expect(schedules[0]?.lastRunAt).toBeNull();
  });

  it("creates, updates and deletes schedules against the workspace endpoints", async () => {
    const stored = {
      id: "sch_1",
      workspaceId: "wsp_1",
      name: "nightly-report",
      cronExpr: "0 9 * * *",
      command: "Summarise yesterday's traces",
      enabled: true,
      lastRunAt: null,
      nextRunAt: "2026-12-08T09:00:00.000Z",
      createdBy: "usr_1",
      createdAt: "2026-12-07T09:00:00.000Z",
      updatedAt: "2026-12-07T09:00:00.000Z",
    };
    const { client, fetchImpl } = clientWith(jsonResponse(200, { schedule: stored }));

    const created = await client.createSchedule("wsp_1", {
      name: "nightly-report",
      cronExpr: "0 9 * * *",
      command: "Summarise yesterday's traces",
    });
    expect(created.schedule.id).toBe("sch_1");
    await client.updateSchedule("wsp_1", "sch_1", { enabled: false });
    await client.deleteSchedule("wsp_1", "sch_1");

    const calls = fetchImpl.mock.calls as unknown as Array<[string, RequestInit]>;
    expect(calls.map(([url]) => url)).toEqual([
      "http://127.0.0.1:4100/api/v1/workspaces/wsp_1/schedules",
      "http://127.0.0.1:4100/api/v1/workspaces/wsp_1/schedules/sch_1",
      "http://127.0.0.1:4100/api/v1/workspaces/wsp_1/schedules/sch_1",
    ]);
    expect(calls.map(([, init]) => init.method)).toEqual(["POST", "PATCH", "DELETE"]);
    expect(JSON.parse(String(calls[1]?.[1].body))).toEqual({ enabled: false });
  });

  it("lists skills for a workspace, parses scan fields, and defaults absent ones", async () => {
    const { client, fetchImpl } = clientWith(
      jsonResponse(200, {
        skills: [
          {
            id: "skl_1",
            workspaceId: "wsp_1",
            name: "nightly-digest",
            trigger: "every morning",
            body: "Summarise yesterday's traces.",
            enabled: true,
            createdAt: "2026-12-07T09:00:00.000Z",
            updatedAt: "2026-12-07T10:00:00.000Z",
            scanVerdict: "findings",
            scanFindings: [
              { ruleId: "s1-x", severity: "high", file: "SKILL.md", line: 3, message: "bad thing" },
            ],
            scanAt: "2026-12-07T10:00:00.000Z",
            scanError: null,
            scanTruncated: false,
          },
          {
            // A server predating the scan fields: none of them are present.
            id: "skl_2",
            workspaceId: "wsp_1",
            name: "legacy-skill",
            trigger: "on demand",
            body: "Legacy shape.",
            enabled: false,
            createdAt: "2026-12-07T09:00:00.000Z",
          },
          { name: "no id, rejected at the boundary" },
        ],
      }),
    );
    const { skills } = await client.listSkills("wsp_1");
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("http://127.0.0.1:4100/api/v1/workspaces/wsp_1/skills");
    expect(init.method ?? "GET").toBe("GET");
    expect(skills).toHaveLength(2);
    expect(skills[0]?.scanVerdict).toBe("findings");
    expect(skills[0]?.scanFindings?.[0]?.message).toBe("bad thing");
    expect(skills[0]?.scanTruncated).toBe(false);
    expect(skills[1]?.scanVerdict).toBeNull();
    expect(skills[1]?.scanFindings).toBeNull();
    expect(skills[1]?.scanAt).toBeNull();
    expect(skills[1]?.scanTruncated).toBe(false);
    expect(skills[1]?.enabled).toBe(false);
  });

  it("posts to the scan endpoint and parses the updated skill", async () => {
    const { client, fetchImpl } = clientWith(
      jsonResponse(200, {
        skill: {
          id: "skl_1",
          workspaceId: "wsp_1",
          name: "nightly-digest",
          trigger: "every morning",
          body: "Summarise yesterday's traces.",
          enabled: true,
          createdAt: "2026-12-07T09:00:00.000Z",
          scanVerdict: "clean",
          scanFindings: [],
          scanAt: "2026-12-07T11:00:00.000Z",
          scanError: null,
          scanTruncated: false,
        },
      }),
    );
    const { skill } = await client.scanSkill("wsp_1", "skl_1");
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("http://127.0.0.1:4100/api/v1/workspaces/wsp_1/skills/skl_1/scan");
    expect(init.method).toBe("POST");
    expect(skill.scanVerdict).toBe("clean");
    expect(skill.scanAt).toBe("2026-12-07T11:00:00.000Z");
  });

  it("surfaces a 503 scan refusal with the server's code and words", async () => {
    const { client } = clientWith(
      jsonResponse(503, {
        error: {
          code: "skill_scan_not_configured",
          message: "Skill scanning is not configured on this server.",
        },
      }),
    );
    const failure = (await client.scanSkill("wsp_1", "skl_1").catch((error: unknown) => error)) as ControlPlaneError;
    expect(failure.kind).toBe("server");
    expect(failure.status).toBe(503);
    expect(failure.code).toBe("skill_scan_not_configured");
    expect(failure.message).toBe("Skill scanning is not configured on this server.");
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
});
