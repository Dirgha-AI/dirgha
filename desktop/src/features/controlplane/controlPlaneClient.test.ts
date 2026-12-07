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
});
