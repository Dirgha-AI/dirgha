import { describe, expect, it } from "vitest";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildFederationView,
  createArnikoJobsClient,
  normalizeRemoteState,
  toRemoteJobView,
} from "../remote.js";
import { createBackgroundJob, FileBackgroundJobStore } from "../durable.js";
import type { CustomAgentDefinition } from "../definitions.js";
import type { ConnectorFn, ConnectorRequest } from "../../utils/safe-fetch.js";

function connectorQueue(responses: Array<{ status: number; body: unknown }>): {
  connector: ConnectorFn;
  calls: ConnectorRequest[];
} {
  const calls: ConnectorRequest[] = [];
  let index = 0;
  const connector: ConnectorFn = async (req) => {
    calls.push(req);
    const response = responses[Math.min(index, responses.length - 1)]!;
    index += 1;
    return {
      status: response.status,
      headers: { "content-type": "application/json" },
      body: Buffer.from(typeof response.body === "string" ? response.body : JSON.stringify(response.body)),
    };
  };
  return { connector, calls };
}

function definition(): CustomAgentDefinition {
  return {
    name: "helper",
    description: "A helper",
    tools: { allow: ["fs_read"], deny: [] },
    prompt: "You help carefully.",
    path: "/repo/.dirgha/agents/helper.md",
    source: "project",
  };
}

describe("remote background job federation", () => {
  it("maps remote states and payloads with unknown states preserved as unknown", async () => {
    expect(normalizeRemoteState("In_Progress")).toBe("running");
    expect(normalizeRemoteState("Cancelled")).toBe("canceled");
    expect(normalizeRemoteState(42)).toBe("unknown");
    expect(toRemoteJobView({})).toBeUndefined();
    const view = toRemoteJobView({
      jobId: "job_9",
      status: "pending",
      message: "queued on worker",
      updated_at: "2026-12-30T00:00:00.000Z",
    });
    expect(view).toMatchObject({ id: "job_9", state: "queued", lastLine: "queued on worker" });
    expect(view?.updatedAt).toBe(Date.parse("2026-12-30T00:00:00.000Z"));

    const dir = await mkdtemp(join(tmpdir(), "dirgha-remote-"));
    const store = new FileBackgroundJobStore({ dir });
    const local = createBackgroundJob(store, {
      definition: definition(),
      task: "local task",
      cwd: "/repo",
      ownerSessionId: "ses_1",
      knownTools: ["fs_read"],
      now: 1000,
    });
    const federation = buildFederationView([local], { ok: true, jobs: [view!, view!] });
    expect(federation.jobs.map((job) => `${job.source}:${job.id}`)).toEqual(["local:job_1".replace("job_1", local.id), "remote:job_9"]);
    expect(federation.remote).toEqual({ ok: true, count: 1 });

    const degraded = buildFederationView([local], { ok: false, reason: "credentials-unavailable" });
    expect(degraded.jobs).toHaveLength(1);
    expect(degraded.remote).toEqual({ ok: false, reason: "credentials-unavailable" });
  });

  it("fails closed without credentials and maps 401/403, 404 and transport errors", async () => {
    const noToken = createArnikoJobsClient({ baseUrl: "http://127.0.0.1:3010", bearerToken: "" });
    expect(await noToken.listJobs()).toEqual({ ok: false, reason: "credentials-unavailable" });
    expect(await noToken.getJob("job_1")).toEqual({ ok: false, reason: "credentials-unavailable" });

    const denied = connectorQueue([{ status: 401, body: { error: "nope" } }]);
    const deniedClient = createArnikoJobsClient({
      baseUrl: "http://127.0.0.1:3010",
      bearerToken: "tok",
      connector: denied.connector,
    });
    expect(await deniedClient.listJobs()).toMatchObject({ ok: false, reason: "scope-denied" });

    const missing = connectorQueue([{ status: 404, body: { error: "not found" } }]);
    const missingClient = createArnikoJobsClient({
      baseUrl: "http://127.0.0.1:3010",
      bearerToken: "tok",
      connector: missing.connector,
    });
    expect(await missingClient.getJob("job_404")).toMatchObject({ ok: false, reason: "invalid-response" });

    const failing: ConnectorFn = async () => {
      throw new Error("connect ECONNREFUSED");
    };
    const downClient = createArnikoJobsClient({ baseUrl: "http://127.0.0.1:3010", bearerToken: "tok", connector: failing });
    expect(await downClient.listJobs()).toMatchObject({ ok: false, reason: "unavailable" });
  });

  it("lists and reads remote jobs through the guarded client", async () => {
    const { connector, calls } = connectorQueue([
      {
        status: 200,
        body: {
          jobs: [
            { id: "job_1", title: "Nightly scan", status: "running", lastLine: "scanning", checkpointSeq: 4 },
            { nonsense: true },
          ],
        },
      },
      { status: 200, body: { job: { id: "job_1", name: "Nightly scan", state: "completed", message: "clean" } } },
      { status: 200, body: { jobs: "not-an-array" } },
    ]);
    const client = createArnikoJobsClient({
      baseUrl: "http://127.0.0.1:3010",
      bearerToken: "tok",
      connector,
    });
    const listed = await client.listJobs();
    expect(listed.ok).toBe(true);
    if (!listed.ok) return;
    expect(listed.jobs).toHaveLength(1);
    expect(listed.jobs[0]).toMatchObject({ id: "job_1", name: "Nightly scan", state: "running", checkpointSeq: 4 });
    expect(calls[0]!.url.toString()).toBe("http://127.0.0.1:3010/api/arniko/jobs");
    expect(calls[0]!.method).toBe("GET");
    expect(calls[0]!.headers.Authorization).toBe("Bearer tok");
    expect(calls[0]!.address.address).toBe("127.0.0.1");

    const got = await client.getJob("job_1");
    expect(got).toMatchObject({ ok: true, job: { id: "job_1", state: "completed", lastLine: "clean" } });
    expect(calls[1]!.url.toString()).toBe("http://127.0.0.1:3010/api/arniko/jobs/job_1");
    expect(calls[1]!.method).toBe("GET");
    expect(calls[1]!.headers.Authorization).toBe("Bearer tok");
    expect(await client.getJob("..")).toMatchObject({ ok: false, reason: "invalid-response" });
    expect(calls).toHaveLength(2);
    expect(await client.listJobs()).toMatchObject({ ok: false, reason: "invalid-response" });
  });
});
