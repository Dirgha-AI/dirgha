/**
 * SIEM exporter end-to-end: real HTTP webhook receiver, real TCP and UDP
 * syslog receivers, real SQLite, real approval and trace routes.
 *
 * Proves the acceptance criteria: a clean receiver reconstructs allow, deny,
 * approval and tamper events; secrets and raw restricted inputs are absent;
 * an outage holds the checkpoint and recovers without loss or duplicates; a
 * permanently refused batch is dead-lettered and can be replayed; CEF and
 * RFC 5424 framing parse; and the admin surface enforces roles and validation.
 */

import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import { createServer as createTcpServer, type Server as TcpServer } from "node:net";
import { createSocket } from "node:dgram";
import type { AddressInfo } from "node:net";
import test from "node:test";
import {
  canonicalizeJcs,
  generateEd25519Keypair,
  sha256Hex,
  signManifest,
} from "../src/lib/crypto.ts";
import { DEFAULT_SIEM_RUNTIME, loadSiemConfig, type SiemRuntimeConfig } from "../src/siem/config.ts";
import { flushWorkspaceSiem, sendSiemTestEvent, startSiemScheduler } from "../src/siem/exporter.ts";
import { deliverBatch } from "../src/siem/sinks.ts";
import {
  assertSiemDestinationAllowed,
  classifyAddress,
  classifyHostname,
  isPrivateNetworkHost,
  validateSiemAllowlistEntry,
} from "../src/siem/ssrf.ts";
import {
  buildSiemEvent,
  correlationOf,
  formatSyslogRfc5424,
  redactPayload,
  verifySiemChain,
  type SiemEvent,
} from "../src/siem/schema.ts";
import { api, startTestServer, type TestServer } from "./support.ts";
import { createWorkspace, registerUser, type AuthSession } from "./auth-helpers.ts";

const SIEM_CONFIG: SiemRuntimeConfig = {
  intervalMs: 0,
  batchSize: 100,
  maxAttempts: 2,
  timeoutMs: 2_000,
  maxBatchesPerRun: 20,
  allowedHosts: ["127.0.0.1"],
  allowPrivateNetwork: false,
};

interface ReceivedRequest {
  headers: IncomingHttpHeaders;
  body: string;
}

interface WebhookReceiver {
  url: string;
  requests: ReceivedRequest[];
  mode: "ok" | "fail500" | "fail400" | "redirect";
  redirectTo: string | null;
  close(): Promise<void>;
}

async function startWebhookReceiver(): Promise<WebhookReceiver> {
  const requests: ReceivedRequest[] = [];
  const receiver = {
    requests,
    mode: "ok" as WebhookReceiver["mode"],
    redirectTo: null as string | null,
  } as WebhookReceiver;
  const server: Server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array));
    requests.push({ headers: req.headers, body: Buffer.concat(chunks).toString("utf8") });
    if (receiver.mode === "redirect") {
      res.writeHead(307, { location: receiver.redirectTo ?? "http://169.254.169.254/latest/meta-data" });
      res.end();
      return;
    }
    if (receiver.mode === "fail500") {
      res.writeHead(503, { "content-type": "text/plain" });
      res.end("unavailable");
      return;
    }
    if (receiver.mode === "fail400") {
      res.writeHead(400, { "content-type": "text/plain" });
      res.end("bad request");
      return;
    }
    res.writeHead(202, { "content-type": "text/plain" });
    res.end("accepted");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const port = (server.address() as AddressInfo).port;
  receiver.url = `http://127.0.0.1:${port}/siem`;
  receiver.close = () => new Promise<void>((resolve) => server.close(() => resolve()));
  return receiver;
}

interface TcpSyslogReceiver {
  port: number;
  messages: string[];
  close(): Promise<void>;
}

async function startTcpSyslogReceiver(): Promise<TcpSyslogReceiver> {
  const messages: string[] = [];
  const server: TcpServer = createTcpServer((socket) => {
    let buffer = Buffer.alloc(0);
    socket.on("data", (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      for (;;) {
        const space = buffer.indexOf(0x20);
        if (space === -1) break;
        const length = Number(buffer.subarray(0, space).toString("utf8"));
        if (!Number.isInteger(length) || length <= 0) break;
        if (buffer.length < space + 1 + length) break;
        messages.push(buffer.subarray(space + 1, space + 1 + length).toString("utf8"));
        buffer = buffer.subarray(space + 1 + length);
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  return {
    port: (server.address() as AddressInfo).port,
    messages,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

interface UdpSyslogReceiver {
  port: number;
  messages: string[];
  close(): Promise<void>;
}

async function startUdpSyslogReceiver(): Promise<UdpSyslogReceiver> {
  const messages: string[] = [];
  const socket = createSocket("udp4");
  await new Promise<void>((resolve) => socket.bind(0, "127.0.0.1", () => resolve()));
  socket.on("message", (message) => messages.push(message.toString("utf8")));
  return {
    port: socket.address().port,
    messages,
    close: () => new Promise<void>((resolve) => socket.close(() => resolve())),
  };
}

async function startUdp6SyslogReceiver(): Promise<UdpSyslogReceiver> {
  const messages: string[] = [];
  const socket = createSocket("udp6");
  await new Promise<void>((resolve) => socket.bind(0, "::1", () => resolve()));
  socket.on("message", (message) => messages.push(message.toString("utf8")));
  return {
    port: socket.address().port,
    messages,
    close: () => new Promise<void>((resolve) => socket.close(() => resolve())),
  };
}

function buildTrace(workspace: string, keys: ReturnType<typeof generateEd25519Keypair>): Record<string, unknown> {
  const unsigned = {
    seq: 1,
    ts: "2026-12-27T12:00:00.000Z",
    kind: "policy_decision",
    subject: "deploy",
    verdict: "REFUSE",
    reason: "destructive shell refused",
    detail: { rule: "rule-1" },
    prevHash: "GENESIS",
  };
  const entry = { ...unsigned, hash: sha256Hex(canonicalizeJcs(unsigned)) };
  const document = {
    schemaVersion: "dirgha.lokahi-trace.v1",
    traceId: "trace-siem-1",
    createdAt: "2026-12-27T12:00:00.000Z",
    workspace,
    entryCount: 1,
    chainHead: entry.hash,
    entries: [entry],
  };
  return signManifest(document, keys.privateKeyPem).signedManifest;
}

interface Fixture {
  session: AuthSession;
  workspaceId: string;
}

async function fixture(server: TestServer, email: string): Promise<Fixture> {
  const session = await registerUser(server, email);
  const workspace = await createWorkspace(server, session, "SIEM workspace");
  return { session, workspaceId: workspace.id };
}

async function createApproval(
  server: TestServer,
  session: AuthSession,
  workspaceId: string,
  action: string,
  input: Record<string, unknown>,
): Promise<{ id: string }> {
  const response = await api<{ approval: { id: string } }>(server.baseUrl, "POST", "/api/v1/approvals", {
    cookie: session.cookie,
    csrf: session.csrfToken,
    body: {
      workspaceId,
      tool: "shell",
      action,
      target: "prod",
      input,
      hostDigest: sha256Hex(canonicalizeJcs(input)),
      riskLevel: "low",
      ttlSeconds: 600,
    },
  });
  assert.equal(response.status, 201, JSON.stringify(response.body));
  return response.body.approval;
}

async function decide(
  server: TestServer,
  session: AuthSession,
  approvalId: string,
  decision: "approve" | "deny",
): Promise<void> {
  const response = await api(server.baseUrl, "POST", `/api/v1/approvals/${approvalId}/decide`, {
    cookie: session.cookie,
    csrf: session.csrfToken,
    body: { decision, reason: "siem test" },
  });
  assert.equal(response.status, 200, JSON.stringify(response.body));
}

async function configureWebhook(
  server: TestServer,
  session: AuthSession,
  workspaceId: string,
  body: Record<string, unknown>,
): Promise<void> {
  const response = await api(server.baseUrl, "PUT", `/api/v1/workspaces/${workspaceId}/siem`, {
    cookie: session.cookie,
    csrf: session.csrfToken,
    body: { type: "webhook", format: "json", ...body },
  });
  assert.equal(response.status, 200, JSON.stringify(response.body));
}

function parseBatch(body: string): { schema: string; workspaceId: string; count: number; events: SiemEvent[] } {
  return JSON.parse(body) as { schema: string; workspaceId: string; count: number; events: SiemEvent[] };
}

test("E2E webhook ingest reconstructs allow, deny, approval and tamper events with secrets redacted", async () => {
  const server = await startTestServer({ siem: SIEM_CONFIG });
  const receiver = await startWebhookReceiver();
  try {
    const { session, workspaceId } = await fixture(server, "siem-e2e@example.test");
    const secret = "siem-hmac-secret-value";
    await configureWebhook(server, session, workspaceId, { url: receiver.url, secret });

    // Allow path: approval requested then approved.
    const approved = await createApproval(server, session, workspaceId, "deploy", {
      command: "rm -rf /",
      token: "super-secret-token",
      nested: { password: "hunter2", safe: "visible" },
    });
    await decide(server, session, approved.id, "approve");

    // Deny path: approval requested then denied.
    const denied = await createApproval(server, session, workspaceId, "delete", { path: "/etc" });
    await decide(server, session, denied.id, "deny");

    // Tamper path: a trace whose entry was edited after signing.
    const keys = generateEd25519Keypair();
    const tampered = buildTrace(workspaceId, keys);
    const entries = tampered.entries as Array<Record<string, unknown>>;
    (entries[0] as Record<string, unknown>).reason = "destructive shell allowed";
    const ingested = await api(server.baseUrl, "POST", "/api/v1/traces/ingest", {
      cookie: session.cookie,
      csrf: session.csrfToken,
      body: { workspaceId, source: "cli", trace: tampered, publicKeyPem: keys.publicKeyPem },
    });
    assert.equal(ingested.status, 201, JSON.stringify(ingested.body));

    const flushed = await api<{ flush: { delivered: number; pending: number; failed: boolean } }>(
      server.baseUrl,
      "POST",
      `/api/v1/workspaces/${workspaceId}/siem/flush`,
      { cookie: session.cookie, csrf: session.csrfToken },
    );
    assert.equal(flushed.status, 200, JSON.stringify(flushed.body));
    assert.equal(flushed.body.flush.failed, false);
    assert.equal(flushed.body.flush.pending, 0);
    assert.ok(flushed.body.flush.delivered >= 5, `expected at least 5 events, got ${flushed.body.flush.delivered}`);

    assert.equal(receiver.requests.length, 1);
    const request = receiver.requests[0] as ReceivedRequest;
    const expectedSignature = `sha256=${createHmac("sha256", secret).update(request.body, "utf8").digest("hex")}`;
    assert.equal(request.headers["x-dirgha-signature"], expectedSignature);
    assert.equal(request.headers["x-dirgha-workspace"], workspaceId);
    assert.equal(request.headers["x-dirgha-format"], "json");

    const batch = parseBatch(request.body);
    assert.equal(batch.schema, "dirgha.siem.batch.v1");
    assert.equal(batch.workspaceId, workspaceId);
    assert.equal(batch.count, batch.events.length);

    // The chain is intact and every event carries the v1 envelope.
    const chain = verifySiemChain(batch.events);
    assert.equal(chain.valid, true, chain.reason);
    for (const event of batch.events) {
      assert.equal(event.schema, "dirgha.siem.event.v1");
      assert.equal(event.workspaceId, workspaceId);
      assert.equal(event.redaction.policy, "dirgha.redaction.v1");
    }

    const approve = batch.events.find((event) => event.action === "approval.approve");
    assert.ok(approve, "approval.approve event missing");
    assert.equal(approve.outcome, "allow");
    assert.equal(approve.category, "approval");
    assert.equal(approve.correlation.approvalId, approved.id);
    assert.equal(approve.correlation.actorId, session.user.id);

    const deny = batch.events.find((event) => event.action === "approval.deny");
    assert.ok(deny, "approval.deny event missing");
    assert.equal(deny.outcome, "deny");
    assert.equal(deny.correlation.approvalId, denied.id);

    const tamper = batch.events.find((event) => event.action === "trace.tamper_detected");
    assert.ok(tamper, "trace.tamper_detected event missing");
    assert.equal(tamper.outcome, "deny");
    assert.equal(tamper.severity, 8);
    assert.equal(tamper.category, "evidence");

    // Secrets and raw restricted inputs never leave the control plane.
    const requested = batch.events.find((event) => event.type === "approval.requested");
    assert.ok(requested, "approval.requested event missing");
    assert.equal(requested.payload.input, "[redacted]");
    assert.ok(requested.redaction.fieldsRedacted.includes("input"));
    assert.ok(!request.body.includes("super-secret-token"), "secret token leaked into the SIEM body");
    assert.ok(!request.body.includes("hunter2"), "password leaked into the SIEM body");
    assert.ok(!request.body.includes("rm -rf"), "raw command input leaked into the SIEM body");

    // A second flush has nothing left to send: no duplicates.
    const second = await api<{ flush: { delivered: number; pending: number } }>(
      server.baseUrl,
      "POST",
      `/api/v1/workspaces/${workspaceId}/siem/flush`,
      { cookie: session.cookie, csrf: session.csrfToken },
    );
    assert.equal(second.body.flush.delivered, 0);
    assert.equal(second.body.flush.pending, 0);
    assert.equal(receiver.requests.length, 1);
  } finally {
    await receiver.close();
    await server.close();
  }
});

test("CEF over webhook and syslog TCP, JSON over syslog UDP", async () => {
  const server = await startTestServer({ siem: SIEM_CONFIG });
  const receiver = await startWebhookReceiver();
  const tcp = await startTcpSyslogReceiver();
  const udp = await startUdpSyslogReceiver();
  try {
    const { session, workspaceId } = await fixture(server, "siem-formats@example.test");
    const approval = await createApproval(server, session, workspaceId, "deploy", { path: "/srv" });
    await decide(server, session, approval.id, "approve");

    // 1. Webhook in CEF format.
    await configureWebhook(server, session, workspaceId, { url: receiver.url, format: "cef" });
    const webhookFlush = await api<{ flush: { delivered: number } }>(
      server.baseUrl,
      "POST",
      `/api/v1/workspaces/${workspaceId}/siem/flush`,
      { cookie: session.cookie, csrf: session.csrfToken },
    );
    assert.equal(webhookFlush.status, 200);
    assert.ok(webhookFlush.body.flush.delivered >= 2);
    const cefLines = (receiver.requests[0] as ReceivedRequest).body.trim().split("\n");
    assert.ok(cefLines.length >= 2);
    const approveLine = cefLines.find((line) => line.includes("|approval.approve|"));
    assert.ok(approveLine, `no approval.approve CEF line in ${cefLines.join("\n")}`);
    assert.match(approveLine, /^CEF:0\|Dirgha\|ControlPlane\|2\.2\.8\|approval\.approve\|approval\.decided\|5\|/);
    assert.ok(approveLine.includes(`cs1=${workspaceId}`));
    assert.ok(approveLine.includes("cs5=allow"));
    assert.ok(approveLine.includes("cs4="));

    // 2. Syslog TCP in CEF format.
    const tcpConfig = await api(server.baseUrl, "PUT", `/api/v1/workspaces/${workspaceId}/siem`, {
      cookie: session.cookie,
      csrf: session.csrfToken,
      body: { type: "syslog", format: "cef", host: "127.0.0.1", port: tcp.port, transport: "tcp" },
    });
    assert.equal(tcpConfig.status, 200, JSON.stringify(tcpConfig.body));
    const tcpEvent = await createApproval(server, session, workspaceId, "restart", { service: "api" });
    await decide(server, session, tcpEvent.id, "deny");
    const tcpFlush = await api<{ flush: { delivered: number } }>(
      server.baseUrl,
      "POST",
      `/api/v1/workspaces/${workspaceId}/siem/flush`,
      { cookie: session.cookie, csrf: session.csrfToken },
    );
    assert.equal(tcpFlush.status, 200);
    assert.ok(tcpFlush.body.flush.delivered >= 2);
    for (let attempt = 0; attempt < 100 && tcp.messages.length < 2; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.ok(tcp.messages.length >= 2, `expected TCP syslog frames, got ${tcp.messages.length}`);
    const syslogCef = tcp.messages.find((message) => message.includes("|approval.deny|"));
    assert.ok(syslogCef, `no approval.deny syslog message in ${tcp.messages.join("\n")}`);
    assert.match(syslogCef, /^<107>1 \d{4}-\d{2}-\d{2}T[\d:.]+Z \S+ dirgha-cp - evt_/);
    assert.ok(syslogCef.includes("[dirgha@32473 "));
    assert.ok(syslogCef.includes("CEF:0|Dirgha|ControlPlane|2.2.8|approval.deny|approval.decided|6|"));

    // 3. Syslog UDP in JSON format.
    const udpConfig = await api(server.baseUrl, "PUT", `/api/v1/workspaces/${workspaceId}/siem`, {
      cookie: session.cookie,
      csrf: session.csrfToken,
      body: { type: "syslog", format: "json", host: "127.0.0.1", port: udp.port, transport: "udp" },
    });
    assert.equal(udpConfig.status, 200, JSON.stringify(udpConfig.body));
    const udpEvent = await createApproval(server, session, workspaceId, "scale", { replicas: 2 });
    await decide(server, session, udpEvent.id, "approve");
    const udpFlush = await api<{ flush: { delivered: number } }>(
      server.baseUrl,
      "POST",
      `/api/v1/workspaces/${workspaceId}/siem/flush`,
      { cookie: session.cookie, csrf: session.csrfToken },
    );
    assert.equal(udpFlush.status, 200);
    // UDP datagrams are fire-and-forget; give the loopback socket a moment.
    for (let attempt = 0; attempt < 50 && udp.messages.length < 2; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.ok(udp.messages.length >= 2, `expected UDP datagrams, got ${udp.messages.length}`);
    const datagram = udp.messages[0] as string;
    assert.match(datagram, /^<10[78]>1 \d{4}-\d{2}-\d{2}T[\d:.]+Z \S+ dirgha-cp - evt_/);
    const jsonStart = datagram.indexOf("{");
    assert.ok(jsonStart > 0, "RFC 5424 JSON message has no JSON body");
    const parsed = JSON.parse(datagram.slice(jsonStart)) as SiemEvent;
    assert.equal(parsed.schema, "dirgha.siem.event.v1");
    assert.equal(parsed.workspaceId, workspaceId);
  } finally {
    await udp.close();
    await tcp.close();
    await receiver.close();
    await server.close();
  }
});

test("a destination outage holds the checkpoint and recovers without loss or duplicates", async () => {
  const server = await startTestServer({ siem: { ...SIEM_CONFIG, maxAttempts: 5 } });
  const receiver = await startWebhookReceiver();
  try {
    const { session, workspaceId } = await fixture(server, "siem-outage@example.test");
    await configureWebhook(server, session, workspaceId, { url: receiver.url });
    const approval = await createApproval(server, session, workspaceId, "deploy", { path: "/srv" });
    await decide(server, session, approval.id, "approve");

    receiver.mode = "fail500";
    const failed = await api<{ flush: { delivered: number; pending: number; failed: boolean; error: string } }>(
      server.baseUrl,
      "POST",
      `/api/v1/workspaces/${workspaceId}/siem/flush`,
      { cookie: session.cookie, csrf: session.csrfToken },
    );
    assert.equal(failed.status, 200);
    assert.equal(failed.body.flush.failed, true);
    assert.equal(failed.body.flush.delivered, 0);
    assert.ok(failed.body.flush.pending >= 2);
    assert.match(failed.body.flush.error, /HTTP 503/);
    const failedAttempt = parseBatch((receiver.requests[0] as ReceivedRequest).body);

    // Still down: the same batch is retried with identical ids, sequences and digests.
    const retried = await api<{ flush: { delivered: number; pending: number; failed: boolean } }>(
      server.baseUrl,
      "POST",
      `/api/v1/workspaces/${workspaceId}/siem/flush`,
      { cookie: session.cookie, csrf: session.csrfToken },
    );
    assert.equal(retried.body.flush.failed, true);
    assert.equal(retried.body.flush.delivered, 0);
    const retryAttempt = parseBatch((receiver.requests[1] as ReceivedRequest).body);
    assert.deepEqual(
      retryAttempt.events.map((event) => [event.id, event.sequence, event.integrity.digest]),
      failedAttempt.events.map((event) => [event.id, event.sequence, event.integrity.digest]),
    );

    // Destination recovers: the batch lands once, with the same ids.
    receiver.mode = "ok";
    const recovered = await api<{ flush: { delivered: number; pending: number; failed: boolean } }>(
      server.baseUrl,
      "POST",
      `/api/v1/workspaces/${workspaceId}/siem/flush`,
      { cookie: session.cookie, csrf: session.csrfToken },
    );
    assert.equal(recovered.status, 200);
    assert.equal(recovered.body.flush.failed, false);
    assert.equal(recovered.body.flush.pending, 0);
    assert.equal(recovered.body.flush.delivered, failedAttempt.events.length);
    const delivered = parseBatch((receiver.requests[2] as ReceivedRequest).body);
    assert.deepEqual(
      delivered.events.map((event) => event.id),
      failedAttempt.events.map((event) => event.id),
    );
    assert.equal(verifySiemChain(delivered.events).valid, true);

    // Nothing is sent twice.
    const after = await api<{ flush: { delivered: number } }>(
      server.baseUrl,
      "POST",
      `/api/v1/workspaces/${workspaceId}/siem/flush`,
      { cookie: session.cookie, csrf: session.csrfToken },
    );
    assert.equal(after.body.flush.delivered, 0);
    assert.equal(receiver.requests.length, 3);
  } finally {
    await receiver.close();
    await server.close();
  }
});

test("a permanently refused batch is dead-lettered and can be replayed", async () => {
  const server = await startTestServer({ siem: SIEM_CONFIG });
  const receiver = await startWebhookReceiver();
  try {
    const { session, workspaceId } = await fixture(server, "siem-deadletter@example.test");
    await configureWebhook(server, session, workspaceId, { url: receiver.url });
    const approval = await createApproval(server, session, workspaceId, "deploy", { path: "/srv" });
    await decide(server, session, approval.id, "approve");

    receiver.mode = "fail500";
    const first = await api<{ flush: { deadLettered: number; pending: number; failed: boolean } }>(
      server.baseUrl,
      "POST",
      `/api/v1/workspaces/${workspaceId}/siem/flush`,
      { cookie: session.cookie, csrf: session.csrfToken },
    );
    assert.equal(first.status, 200);
    assert.equal(first.body.flush.failed, true);
    assert.equal(first.body.flush.deadLettered, 0);

    // maxAttempts = 2: the second consecutive failure dead-letters the batch.
    const second = await api<{ flush: { deadLettered: number; pending: number; failed: boolean } }>(
      server.baseUrl,
      "POST",
      `/api/v1/workspaces/${workspaceId}/siem/flush`,
      { cookie: session.cookie, csrf: session.csrfToken },
    );
    assert.equal(second.status, 200);
    assert.equal(second.body.flush.deadLettered, 3);
    assert.equal(second.body.flush.pending, 0);

    const listed = await api<{ deadLetters: Array<{ id: string; eventIds: string[]; attempts: number }> }>(
      server.baseUrl,
      "GET",
      `/api/v1/workspaces/${workspaceId}/siem/dead-letters`,
      { cookie: session.cookie },
    );
    assert.equal(listed.status, 200);
    assert.equal(listed.body.deadLetters.length, 1);
    const deadLetter = listed.body.deadLetters[0] as { id: string; eventIds: string[]; attempts: number };
    assert.equal(deadLetter.eventIds.length, 3);
    assert.equal(deadLetter.attempts, 2);

    receiver.mode = "ok";
    const replayed = await api<{ replayed: boolean; delivered: number }>(
      server.baseUrl,
      "POST",
      `/api/v1/workspaces/${workspaceId}/siem/dead-letters/${deadLetter.id}/replay`,
      { cookie: session.cookie, csrf: session.csrfToken },
    );
    assert.equal(replayed.status, 200, JSON.stringify(replayed.body));
    assert.equal(replayed.body.replayed, true);
    assert.equal(replayed.body.delivered, 3);
    const replayedBatch = parseBatch((receiver.requests[receiver.requests.length - 1] as ReceivedRequest).body);
    assert.deepEqual(
      replayedBatch.events.map((event) => event.id),
      deadLetter.eventIds,
    );
    assert.equal(verifySiemChain(replayedBatch.events).valid, true);

    const afterReplay = await api<{ deadLetters: Array<{ replayedAt: string | null; replayCount: number }> }>(
      server.baseUrl,
      "GET",
      `/api/v1/workspaces/${workspaceId}/siem/dead-letters`,
      { cookie: session.cookie },
    );
    assert.ok(afterReplay.body.deadLetters[0]?.replayedAt);
    assert.equal(afterReplay.body.deadLetters[0]?.replayCount, 1);
  } finally {
    await receiver.close();
    await server.close();
  }
});

test("SIEM administration enforces roles, validation and the test event", async () => {
  const server = await startTestServer({ siem: SIEM_CONFIG });
  const receiver = await startWebhookReceiver();
  try {
    const { session, workspaceId } = await fixture(server, "siem-admin@example.test");
    const viewer = await registerUser(server, "siem-viewer@example.test");
    const added = await api(server.baseUrl, "POST", `/api/v1/workspaces/${workspaceId}/members`, {
      cookie: session.cookie,
      csrf: session.csrfToken,
      body: { email: "siem-viewer@example.test", role: "viewer" },
    });
    assert.equal(added.status, 201);

    // Unauthenticated and viewer mutations are refused.
    const anonymous = await api(server.baseUrl, "PUT", `/api/v1/workspaces/${workspaceId}/siem`, {
      body: { type: "webhook", url: receiver.url },
    });
    assert.equal(anonymous.status, 401);
    const viewerPut = await api(server.baseUrl, "PUT", `/api/v1/workspaces/${workspaceId}/siem`, {
      cookie: viewer.cookie,
      csrf: viewer.csrfToken,
      body: { type: "webhook", url: receiver.url },
    });
    assert.equal(viewerPut.status, 403);
    const viewerFlush = await api(server.baseUrl, "POST", `/api/v1/workspaces/${workspaceId}/siem/flush`, {
      cookie: viewer.cookie,
      csrf: viewer.csrfToken,
    });
    assert.equal(viewerFlush.status, 403);

    // Validation: bad URL, embedded credentials, bad syslog port, bad format.
    const badUrl = await api(server.baseUrl, "PUT", `/api/v1/workspaces/${workspaceId}/siem`, {
      cookie: session.cookie,
      csrf: session.csrfToken,
      body: { type: "webhook", url: "not-a-url" },
    });
    assert.equal(badUrl.status, 400);
    const credUrl = await api(server.baseUrl, "PUT", `/api/v1/workspaces/${workspaceId}/siem`, {
      cookie: session.cookie,
      csrf: session.csrfToken,
      body: { type: "webhook", url: "https://user:pass@example.test/hook" },
    });
    assert.equal(credUrl.status, 400);
    const badPort = await api(server.baseUrl, "PUT", `/api/v1/workspaces/${workspaceId}/siem`, {
      cookie: session.cookie,
      csrf: session.csrfToken,
      body: { type: "syslog", host: "127.0.0.1", port: 70000 },
    });
    assert.equal(badPort.status, 400);
    const badFormat = await api(server.baseUrl, "PUT", `/api/v1/workspaces/${workspaceId}/siem`, {
      cookie: session.cookie,
      csrf: session.csrfToken,
      body: { type: "webhook", url: receiver.url, format: "xml" },
    });
    assert.equal(badFormat.status, 400);

    // Configure with a secret: the response never echoes it.
    await configureWebhook(server, session, workspaceId, { url: receiver.url, secret: "top-secret" });
    const status = await api<{ config: { hasSecret: boolean; url: string }; status: { pending: number } }>(
      server.baseUrl,
      "GET",
      `/api/v1/workspaces/${workspaceId}/siem`,
      { cookie: session.cookie },
    );
    assert.equal(status.status, 200);
    assert.equal(status.body.config.hasSecret, true);
    assert.ok(!JSON.stringify(status.body).includes("top-secret"));

    // Test event is delivered out of band and does not move the checkpoint.
    const tested = await api<{ delivered: boolean; event: SiemEvent }>(
      server.baseUrl,
      "POST",
      `/api/v1/workspaces/${workspaceId}/siem/test`,
      { cookie: session.cookie, csrf: session.csrfToken },
    );
    assert.equal(tested.status, 200, JSON.stringify(tested.body));
    assert.equal(tested.body.delivered, true);
    assert.equal(tested.body.event.type, "siem.test");
    assert.equal(tested.body.event.action, "siem.test");
    // Test events are out of band: sequence 0 and no parent digest, so they
    // never collide with the workspace's real export chain.
    assert.equal(tested.body.event.sequence, 0);
    assert.equal(tested.body.event.integrity.prevDigest, null);
    assert.equal(receiver.requests.length, 1);

    // Remove the sink.
    const removed = await api<{ deleted: boolean }>(server.baseUrl, "DELETE", `/api/v1/workspaces/${workspaceId}/siem`, {
      cookie: session.cookie,
      csrf: session.csrfToken,
    });
    assert.equal(removed.status, 200);
    assert.equal(removed.body.deleted, true);
    const afterRemove = await api<{ config: null }>(
      server.baseUrl,
      "GET",
      `/api/v1/workspaces/${workspaceId}/siem`,
      { cookie: session.cookie },
    );
    assert.equal(afterRemove.body.config, null);
  } finally {
    await receiver.close();
    await server.close();
  }
});

test("the SIEM scheduler flushes enabled sinks and is disabled at interval 0", async () => {
  const server = await startTestServer({ siem: SIEM_CONFIG });
  const receiver = await startWebhookReceiver();
  try {
    const { session, workspaceId } = await fixture(server, "siem-scheduler@example.test");
    await configureWebhook(server, session, workspaceId, { url: receiver.url });
    await createApproval(server, session, workspaceId, "deploy", { path: "/srv" });

    assert.equal(
      startSiemScheduler({ repo: server.repo, config: server.config }),
      null,
      "intervalMs=0 is the documented off switch",
    );

    const scheduler = startSiemScheduler({
      repo: server.repo,
      config: { ...server.config, siem: { ...SIEM_CONFIG, intervalMs: 3_600_000 } },
    });
    assert.ok(scheduler);
    await scheduler?.stop();
    for (let attempt = 0; attempt < 100 && receiver.requests.length === 0; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(receiver.requests.length, 1);
    const batch = parseBatch((receiver.requests[0] as ReceivedRequest).body);
    assert.ok(batch.events.some((event) => event.type === "approval.requested"));
    assert.equal(server.repo.siemCheckpoint(workspaceId).lastSequence, batch.events.length);
  } finally {
    await receiver.close();
    await server.close();
  }
});

test("a permanent 4xx dead-letters immediately, and redactPayload redacts nested secrets", async () => {
  const server = await startTestServer({ siem: SIEM_CONFIG });
  const receiver = await startWebhookReceiver();
  try {
    const { session, workspaceId } = await fixture(server, "siem-400@example.test");
    await configureWebhook(server, session, workspaceId, { url: receiver.url });
    await createApproval(server, session, workspaceId, "deploy", { path: "/srv" });
    receiver.mode = "fail400";
    const flushed = await api<{ flush: { deadLettered: number; pending: number; failed: boolean } }>(
      server.baseUrl,
      "POST",
      `/api/v1/workspaces/${workspaceId}/siem/flush`,
      { cookie: session.cookie, csrf: session.csrfToken },
    );
    assert.equal(flushed.status, 200);
    assert.equal(flushed.body.flush.deadLettered, 2);
    assert.equal(flushed.body.flush.pending, 0);
    assert.equal(flushed.body.flush.failed, false);
  } finally {
    await receiver.close();
    await server.close();
  }

  const redacted = redactPayload({
    actor: "usr_1",
    nested: { password: "hunter2", apiKey: "sk-live-123", safe: "visible" },
    prompt: "raw prompt text",
    long: "x".repeat(600),
  });
  assert.equal(redacted.payload.prompt, "[redacted]");
  assert.deepEqual(redacted.payload.nested, { apiKey: "[redacted]", password: "[redacted]", safe: "visible" });
  assert.ok(redacted.fieldsRedacted.includes("nested.password"));
  assert.ok(redacted.fieldsRedacted.includes("nested.apiKey"));
  assert.ok(redacted.fieldsRedacted.includes("prompt"));
  assert.ok(redacted.fieldsRedacted.includes("long"));
  assert.ok((redacted.payload.long as string).endsWith("…[truncated]"));
  assert.ok(!JSON.stringify(redacted.payload).includes("hunter2"));
});

test("flushWorkspaceSiem skips a workspace with no sink configured", async () => {
  const server = await startTestServer({ siem: SIEM_CONFIG });
  try {
    const { workspaceId } = await fixture(server, "siem-unconfigured@example.test");
    const result = await flushWorkspaceSiem(server.repo, server.config, workspaceId);
    assert.equal(result.skipped, "not_configured");
    assert.equal(result.delivered, 0);
  } finally {
    await server.close();
  }
});

test("a retention purge that empties the events table never stalls the export checkpoint", async () => {
  const server = await startTestServer({ siem: SIEM_CONFIG });
  const receiver = await startWebhookReceiver();
  try {
    const { session, workspaceId } = await fixture(server, "siem-rowid@example.test");
    await configureWebhook(server, session, workspaceId, { url: receiver.url });
    await createApproval(server, session, workspaceId, "deploy", { path: "/srv" });
    const first = await api<{ flush: { delivered: number; pending: number; checkpoint: { lastSeq: number } } }>(
      server.baseUrl,
      "POST",
      `/api/v1/workspaces/${workspaceId}/siem/flush`,
      { cookie: session.cookie, csrf: session.csrfToken },
    );
    assert.equal(first.status, 200, JSON.stringify(first.body));
    assert.equal(first.body.flush.delivered, 2);
    assert.equal(first.body.flush.pending, 0);
    const checkpointBefore = first.body.flush.checkpoint.lastSeq;
    assert.ok(checkpointBefore >= 2);

    // Simulate the retention sweep emptying the table: SQLite restarts rowids
    // at 1, which used to be <= the checkpoint and silently skipped new events.
    server.repo.db.prepare("DELETE FROM events WHERE workspace_id = ?").run(workspaceId);
    await createApproval(server, session, workspaceId, "deploy", { path: "/srv-2" });
    const minRowid = (
      server.repo.db.prepare("SELECT MIN(rowid) AS r FROM events WHERE workspace_id = ?").get(workspaceId) as { r: number }
    ).r;
    assert.equal(minRowid, 1, "rowid restarted at 1 after the table was emptied");

    const second = await api<{ flush: { delivered: number; pending: number; checkpoint: { lastSeq: number } } }>(
      server.baseUrl,
      "POST",
      `/api/v1/workspaces/${workspaceId}/siem/flush`,
      { cookie: session.cookie, csrf: session.csrfToken },
    );
    assert.equal(second.status, 200, JSON.stringify(second.body));
    assert.equal(second.body.flush.delivered, 1);
    assert.equal(second.body.flush.pending, 0);
    assert.ok(second.body.flush.checkpoint.lastSeq > checkpointBefore);
    const firstBatch = parseBatch((receiver.requests[0] as ReceivedRequest).body);
    const batch = parseBatch((receiver.requests[receiver.requests.length - 1] as ReceivedRequest).body);
    assert.ok(batch.events.some((event) => event.type === "approval.requested"));
    // The chain continues from the first batch's digest even though the
    // event table was emptied and rowids restarted.
    assert.equal(batch.events[0]?.integrity.prevDigest, firstBatch.events[firstBatch.events.length - 1]?.integrity.digest);
    assert.equal(verifySiemChain(batch.events).valid, false);
    assert.equal(verifySiemChain(batch.events).reason, "prev_digest_mismatch_at_0");
  } finally {
    await receiver.close();
    await server.close();
  }
});

test("the event retention sweep never deletes events an enabled SIEM sink has not exported", async () => {
  const server = await startTestServer({ siem: SIEM_CONFIG });
  const receiver = await startWebhookReceiver();
  try {
    const { session, workspaceId } = await fixture(server, "siem-sweep@example.test");
    await configureWebhook(server, session, workspaceId, { url: receiver.url });
    await createApproval(server, session, workspaceId, "deploy", { path: "/srv" });
    const future = "9999-12-31T00:00:00.000Z";
    // The backlog is protected while the sink is enabled and the checkpoint is behind.
    assert.equal(server.repo.purgeEvents(future, 100), 0);
    assert.equal(server.repo.countEventsAfterSeq(workspaceId, 0), 2);

    const flushed = await api<{ flush: { delivered: number; pending: number } }>(
      server.baseUrl,
      "POST",
      `/api/v1/workspaces/${workspaceId}/siem/flush`,
      { cookie: session.cookie, csrf: session.csrfToken },
    );
    assert.equal(flushed.body.flush.delivered, 2);
    // Once exported, the same sweep removes them.
    assert.equal(server.repo.purgeEvents(future, 100), 2);
    assert.equal(server.repo.countEventsAfterSeq(workspaceId, 0), 0);

    // A workspace with no enabled sink is swept as before.
    const other = await fixture(server, "siem-sweep-other@example.test");
    await createApproval(server, other.session, other.workspaceId, "deploy", { path: "/srv" });
    assert.equal(server.repo.purgeEvents(future, 100), 1);
  } finally {
    await receiver.close();
    await server.close();
  }
});

test("updating a SIEM sink without a secret keeps the stored HMAC secret; null clears it", async () => {
  const server = await startTestServer({ siem: SIEM_CONFIG });
  const receiver = await startWebhookReceiver();
  try {
    const { session, workspaceId } = await fixture(server, "siem-secret@example.test");
    await configureWebhook(server, session, workspaceId, { url: receiver.url, secret: "keep-me" });
    // Update only batchSize: the secret survives and deliveries stay signed.
    await configureWebhook(server, session, workspaceId, { url: receiver.url, batchSize: 25 });
    const status = await api<{ config: { hasSecret: boolean; batchSize: number } }>(
      server.baseUrl,
      "GET",
      `/api/v1/workspaces/${workspaceId}/siem`,
      { cookie: session.cookie },
    );
    assert.equal(status.body.config.hasSecret, true);
    assert.equal(status.body.config.batchSize, 25);
    await createApproval(server, session, workspaceId, "deploy", { path: "/srv" });
    const flushed = await api<{ flush: { delivered: number } }>(
      server.baseUrl,
      "POST",
      `/api/v1/workspaces/${workspaceId}/siem/flush`,
      { cookie: session.cookie, csrf: session.csrfToken },
    );
    assert.equal(flushed.body.flush.delivered, 3);
    const signedRequest = receiver.requests[receiver.requests.length - 1] as ReceivedRequest;
    const expected = `sha256=${createHmac("sha256", "keep-me").update(signedRequest.body).digest("hex")}`;
    assert.equal(signedRequest.headers["x-dirgha-signature"], expected);

    // Explicit null clears the secret; the next delivery is unsigned.
    await configureWebhook(server, session, workspaceId, { url: receiver.url, secret: null });
    const cleared = await api<{ config: { hasSecret: boolean } }>(
      server.baseUrl,
      "GET",
      `/api/v1/workspaces/${workspaceId}/siem`,
      { cookie: session.cookie },
    );
    assert.equal(cleared.body.config.hasSecret, false);
    await createApproval(server, session, workspaceId, "deploy", { path: "/srv-2" });
    await api(server.baseUrl, "POST", `/api/v1/workspaces/${workspaceId}/siem/flush`, {
      cookie: session.cookie,
      csrf: session.csrfToken,
    });
    const unsignedRequest = receiver.requests[receiver.requests.length - 1] as ReceivedRequest;
    assert.equal(unsignedRequest.headers["x-dirgha-signature"], undefined);

    // Empty string and non-string secrets are refused; syslog refuses a secret.
    for (const bad of [{ secret: "" }, { secret: 42 }]) {
      const rejected = await api(server.baseUrl, "PUT", `/api/v1/workspaces/${workspaceId}/siem`, {
        cookie: session.cookie,
        csrf: session.csrfToken,
        body: { type: "webhook", url: receiver.url, ...bad },
      });
      assert.equal(rejected.status, 400, JSON.stringify(bad));
    }
    const syslogSecret = await api(server.baseUrl, "PUT", `/api/v1/workspaces/${workspaceId}/siem`, {
      cookie: session.cookie,
      csrf: session.csrfToken,
      body: { type: "syslog", host: "127.0.0.1", port: 514, secret: "nope" },
    });
    assert.equal(syslogSecret.status, 400);
  } finally {
    await receiver.close();
    await server.close();
  }
});

test("concurrent flushes for one workspace are serialised and never double-deliver", async () => {
  const server = await startTestServer({ siem: SIEM_CONFIG });
  const receiver = await startWebhookReceiver();
  try {
    const { session, workspaceId } = await fixture(server, "siem-concurrent@example.test");
    await configureWebhook(server, session, workspaceId, { url: receiver.url });
    await createApproval(server, session, workspaceId, "deploy", { path: "/srv" });
    const [a, b] = await Promise.all([
      flushWorkspaceSiem(server.repo, server.config, workspaceId),
      flushWorkspaceSiem(server.repo, server.config, workspaceId),
    ]);
    assert.equal(receiver.requests.length, 1, "the second flush waits and sees nothing pending");
    assert.equal(a.delivered + b.delivered, 2);
    assert.equal(a.pending + b.pending, 0);
    assert.equal(server.repo.siemCheckpoint(workspaceId).lastSequence, 2);
  } finally {
    await receiver.close();
    await server.close();
  }
});

test("the dead-letter queue is capped per workspace, dropping the oldest entries", async () => {
  const server = await startTestServer({ siem: SIEM_CONFIG });
  try {
    const { workspaceId } = await fixture(server, "siem-deadletter-cap@example.test");
    for (let i = 0; i < 505; i += 1) {
      server.repo.insertSiemDeadLetter({
        id: `sdl_${String(i).padStart(4, "0")}`,
        workspaceId,
        sinkType: "webhook",
        format: "json",
        eventIds: [`evt_${i}`],
        payloadJson: "[]",
        error: "refused",
        attempts: 1,
        createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString(),
      });
    }
    const rows = server.repo.listSiemDeadLetters(workspaceId, 500);
    assert.equal(rows.length, 500);
    const total = (
      server.repo.db.prepare("SELECT COUNT(*) AS n FROM siem_dead_letters WHERE workspace_id = ?").get(workspaceId) as { n: number }
    ).n;
    assert.equal(total, 500);
    assert.equal(rows[0]?.id, "sdl_0504");
    assert.ok(!rows.some((row) => row.id === "sdl_0000"));
  } finally {
    await server.close();
  }
});

test("out-of-band event deletion is reported as a gap, and syslog structured data is escaped", async () => {
  const server = await startTestServer({ siem: SIEM_CONFIG });
  const receiver = await startWebhookReceiver();
  try {
    const { session, workspaceId } = await fixture(server, "siem-gap@example.test");
    await configureWebhook(server, session, workspaceId, { url: receiver.url });
    await createApproval(server, session, workspaceId, "deploy", { path: "/srv" });
    // Remove one event out of band (between the checkpoint and the tail).
    const first = server.repo.listEventsAfterSeq(workspaceId, 0, 1)[0];
    assert.ok(first);
    server.repo.db.prepare("DELETE FROM events WHERE id = ?").run(first.id);
    const result = await flushWorkspaceSiem(server.repo, server.config, workspaceId);
    assert.equal(result.delivered, 1);
    assert.equal(result.gapsDetected, 1);
    assert.equal(result.pending, 0);
  } finally {
    await receiver.close();
    await server.close();
  }

  // RFC 5424 SD-PARAM values escape backslash, quote and bracket; PRI is 104-110.
  const event = buildSiemEvent({
    event: {
      id: "evt_escape",
      workspaceId: 'ws"x]y\\z',
      type: "approval.requested",
      payloadJson: "{}",
      createdAt: "2026-12-27T12:00:00.000Z",
    },
    sequence: 1,
    prevDigest: null,
  });
  const line = formatSyslogRfc5424(event, { format: "json", now: new Date("2026-12-27T12:00:00.000Z") });
  assert.match(line, /^<1(06|07|08|10)>1 /);
  assert.ok(line.includes('workspace="ws\\"x\\]y\\\\z"'), line);

  // A redacted placeholder is never used as a correlation id.
  assert.equal(correlationOf("ws", "approval.requested", { actor: "[redacted]", actorUserId: "usr_1" }).actorId, "usr_1");
  assert.equal(correlationOf("ws", "approval.requested", { actor: "[redacted]" }).actorId, undefined);
});

test("SIEM destination policy refuses internal, metadata and insecure public targets unless allowlisted", async () => {
  const server = await startTestServer({ siem: SIEM_CONFIG });
  try {
    const { session, workspaceId } = await fixture(server, "siem-ssrf@example.test");
    const put = (body: Record<string, unknown>) =>
      api<{ error?: { code: string; message: string } }>(
        server.baseUrl,
        "PUT",
        `/api/v1/workspaces/${workspaceId}/siem`,
        { cookie: session.cookie, csrf: session.csrfToken, body },
      );

    const metadata = await put({ type: "webhook", url: "http://169.254.169.254/latest/meta-data" });
    assert.equal(metadata.status, 400);
    assert.equal(metadata.body.error?.code, "siem_destination_not_allowed");
    const privateIp = await put({ type: "webhook", url: "http://10.0.0.5:8088/siem" });
    assert.equal(privateIp.status, 400);
    assert.equal(privateIp.body.error?.code, "siem_destination_not_allowed");
    const localhost = await put({ type: "webhook", url: "http://localhost:8088/siem" });
    assert.equal(localhost.status, 400);
    const ipv6Loopback = await put({ type: "webhook", url: "http://[::1]:8088/siem" });
    assert.equal(ipv6Loopback.status, 400);
    const mappedLoopback = await put({ type: "webhook", url: "http://[::ffff:127.0.0.1]:8088/siem" });
    assert.equal(mappedLoopback.status, 400);
    const publicHttp = await put({ type: "webhook", url: "http://siem.example.com/siem" });
    assert.equal(publicHttp.status, 400);
    assert.equal(publicHttp.body.error?.code, "siem_destination_insecure");
    const publicHttps = await put({ type: "webhook", url: "https://siem.example.com/siem" });
    assert.equal(publicHttps.status, 200, JSON.stringify(publicHttps.body));
    const syslogMetadata = await put({ type: "syslog", host: "169.254.169.254", port: 514, transport: "tcp" });
    assert.equal(syslogMetadata.status, 400);
    assert.equal(syslogMetadata.body.error?.code, "siem_destination_not_allowed");
    const syslogPublicTcp = await put({ type: "syslog", host: "siem.example.com", port: 6514, transport: "tcp" });
    assert.equal(syslogPublicTcp.status, 400);
    assert.equal(syslogPublicTcp.body.error?.code, "siem_destination_insecure");
    const syslogPublicTls = await put({ type: "syslog", host: "siem.example.com", port: 6514, transport: "tls" });
    assert.equal(syslogPublicTls.status, 200, JSON.stringify(syslogPublicTls.body));
    const syslogLoopback = await put({ type: "syslog", host: "127.0.0.1", port: 514, transport: "tcp" });
    assert.equal(syslogLoopback.status, 200, JSON.stringify(syslogLoopback.body));
    const badHost = await put({ type: "syslog", host: "not a host", port: 514, transport: "tcp" });
    assert.equal(badHost.status, 400);
  } finally {
    await server.close();
  }
});

test("SIEM destination allowlist accepts named CIDRs, wildcards and allowPrivateNetwork", async () => {
  const allowlisted = await startTestServer({
    siem: { ...SIEM_CONFIG, allowedHosts: ["10.0.0.0/8", "*.corp.example"], allowPrivateNetwork: false },
  });
  try {
    const { session, workspaceId } = await fixture(allowlisted, "siem-allowlist@example.test");
    const put = (body: Record<string, unknown>) =>
      api<{ error?: { code: string } }>(allowlisted.baseUrl, "PUT", `/api/v1/workspaces/${workspaceId}/siem`, {
        cookie: session.cookie,
        csrf: session.csrfToken,
        body,
      });
    const cidr = await put({ type: "webhook", url: "http://10.1.2.3:8088/siem" });
    assert.equal(cidr.status, 200, JSON.stringify(cidr.body));
    const wildcard = await put({ type: "webhook", url: "http://siem.corp.example:8088/siem" });
    assert.equal(wildcard.status, 200, JSON.stringify(wildcard.body));
    const outside = await put({ type: "webhook", url: "http://10.0.0.5:8088/siem" });
    assert.equal(outside.status, 200);
    const notListed = await put({ type: "webhook", url: "http://192.168.1.5:8088/siem" });
    assert.equal(notListed.status, 400);
    const metadata = await put({ type: "webhook", url: "http://169.254.169.254/latest/meta-data" });
    assert.equal(metadata.status, 400);
  } finally {
    await allowlisted.close();
  }

  const privateAllowed = await startTestServer({
    siem: { ...SIEM_CONFIG, allowedHosts: [], allowPrivateNetwork: true },
  });
  try {
    const { session, workspaceId } = await fixture(privateAllowed, "siem-private@example.test");
    const put = (body: Record<string, unknown>) =>
      api<{ error?: { code: string } }>(privateAllowed.baseUrl, "PUT", `/api/v1/workspaces/${workspaceId}/siem`, {
        cookie: session.cookie,
        csrf: session.csrfToken,
        body,
      });
    const privateIp = await put({ type: "webhook", url: "http://10.1.2.3:8088/siem" });
    assert.equal(privateIp.status, 200, JSON.stringify(privateIp.body));
    const localhost = await put({ type: "webhook", url: "http://localhost:8088/siem" });
    assert.equal(localhost.status, 200, JSON.stringify(localhost.body));
    const metadata = await put({ type: "webhook", url: "http://169.254.169.254/latest/meta-data" });
    assert.equal(metadata.status, 400);
    assert.equal(metadata.body.error?.code, "siem_destination_not_allowed");
  } finally {
    await privateAllowed.close();
  }
});

test("SIEM destination policy re-resolves hostnames at delivery and refuses DNS rebinding", async () => {
  const policy = { allowedHosts: [], allowPrivateNetwork: false };
  const publicLookup = async () => [{ address: "93.184.216.34", family: 4 }];
  const metadataLookup = async () => [{ address: "169.254.169.254", family: 4 }];
  const privateLookup = async () => [{ address: "10.1.2.3", family: 4 }];

  const resolved = await assertSiemDestinationAllowed(
    policy,
    { kind: "webhook", url: "https://siem.example.test/siem" },
    { lookup: publicLookup },
  );
  assert.deepEqual(resolved.addresses, ["93.184.216.34"]);
  await assert.rejects(
    assertSiemDestinationAllowed(
      policy,
      { kind: "webhook", url: "https://siem.example.test/siem" },
      { lookup: metadataLookup },
    ),
    (error: unknown) =>
      error instanceof Error && "code" in error && (error as { code: string }).code === "siem_destination_not_allowed",
  );
  // A hostname allowlist entry does not let a DNS answer point at link-local metadata.
  await assert.rejects(
    assertSiemDestinationAllowed(
      { allowedHosts: ["siem.example.test"], allowPrivateNetwork: false },
      { kind: "webhook", url: "https://siem.example.test/siem" },
      { lookup: metadataLookup },
    ),
    (error: unknown) =>
      error instanceof Error && "code" in error && (error as { code: string }).code === "siem_destination_not_allowed",
  );
  // An explicit IP/CIDR allowlist entry does allow that address.
  const explicitMetadata = await assertSiemDestinationAllowed(
    { allowedHosts: ["169.254.169.254"], allowPrivateNetwork: false },
    { kind: "webhook", url: "https://siem.example.test/siem" },
    { lookup: metadataLookup },
  );
  assert.deepEqual(explicitMetadata.addresses, ["169.254.169.254"]);
  // allowPrivateNetwork allows a private answer, but not link-local metadata.
  const privateAnswer = await assertSiemDestinationAllowed(
    { allowedHosts: [], allowPrivateNetwork: true },
    { kind: "webhook", url: "https://siem.example.test/siem" },
    { lookup: privateLookup },
  );
  assert.deepEqual(privateAnswer.addresses, ["10.1.2.3"]);
  await assert.rejects(
    assertSiemDestinationAllowed(
      { allowedHosts: [], allowPrivateNetwork: true },
      { kind: "webhook", url: "https://siem.example.test/siem" },
      { lookup: metadataLookup },
    ),
    (error: unknown) =>
      error instanceof Error && "code" in error && (error as { code: string }).code === "siem_destination_not_allowed",
  );
  // An allowlisted public-looking hostname may use plain HTTP only while it
  // resolves to a private address; a public answer is refused as insecure.
  const corp = { allowedHosts: ["*.corp.example"], allowPrivateNetwork: false };
  const corpPrivate = await assertSiemDestinationAllowed(
    corp,
    { kind: "webhook", url: "http://siem.corp.example:8088/siem" },
    { lookup: privateLookup },
  );
  assert.deepEqual(corpPrivate.addresses, ["10.1.2.3"]);
  await assert.rejects(
    assertSiemDestinationAllowed(
      corp,
      { kind: "webhook", url: "http://siem.corp.example:8088/siem" },
      { lookup: publicLookup },
    ),
    (error: unknown) =>
      error instanceof Error && "code" in error && (error as { code: string }).code === "siem_destination_insecure",
  );

  assert.equal(classifyAddress("::ffff:169.254.169.254"), "link_local");
  assert.equal(classifyAddress("fd00::1"), "private");
  assert.equal(classifyAddress("93.184.216.34"), "public");
  assert.equal(classifyHostname("localhost"), "loopback");
  assert.equal(classifyHostname("metadata.google.internal"), "private");
  assert.equal(isPrivateNetworkHost("siem.example.com"), false);
  assert.throws(() => validateSiemAllowlistEntry("bad host"));
  assert.equal(validateSiemAllowlistEntry(" 10.0.0.0/8 "), "10.0.0.0/8");
  assert.equal(validateSiemAllowlistEntry("*.corp.example"), "*.corp.example");

  const loaded = loadSiemConfig({
    DIRGHA_SIEM_ALLOWED_HOSTS: "siem.corp.example, 10.0.0.0/8, *.internal.example, 10.0.0.0/8",
    DIRGHA_SIEM_ALLOW_PRIVATE_NETWORK: "1",
  });
  assert.deepEqual(loaded.allowedHosts, ["siem.corp.example", "10.0.0.0/8", "*.internal.example"]);
  assert.equal(loaded.allowPrivateNetwork, true);
  assert.deepEqual(DEFAULT_SIEM_RUNTIME.allowedHosts, []);
  assert.equal(DEFAULT_SIEM_RUNTIME.allowPrivateNetwork, false);
  assert.throws(() => loadSiemConfig({ DIRGHA_SIEM_ALLOWED_HOSTS: "http://siem.example.com" }));
  assert.throws(() => loadSiemConfig({ DIRGHA_SIEM_ALLOW_PRIVATE_NETWORK: "maybe" }));
});

test("a flush whose destination resolves to metadata holds the checkpoint and never calls the sink", async () => {
  const server = await startTestServer({ siem: SIEM_CONFIG });
  try {
    const { session, workspaceId } = await fixture(server, "siem-rebind@example.test");
    const configured = await api(server.baseUrl, "PUT", `/api/v1/workspaces/${workspaceId}/siem`, {
      cookie: session.cookie,
      csrf: session.csrfToken,
      body: { type: "webhook", url: "https://siem.example.test/siem", format: "json" },
    });
    assert.equal(configured.status, 200, JSON.stringify(configured.body));
    await createApproval(server, session, workspaceId, "deploy", { path: "/srv" });
    const pendingBefore = server.repo.countEventsAfterSeq(workspaceId, 0);
    assert.ok(pendingBefore > 0);

    let fetched = 0;
    const fakeFetch = (async () => {
      fetched += 1;
      return new Response("ok", { status: 202 });
    }) as typeof fetch;
    const blocked = await flushWorkspaceSiem(server.repo, server.config, workspaceId, {
      lookup: async () => [{ address: "169.254.169.254", family: 4 }],
      fetchImpl: fakeFetch,
    });
    assert.equal(blocked.failed, true);
    assert.match(blocked.error ?? "", /siem_destination_not_allowed/);
    assert.equal(blocked.delivered, 0);
    assert.equal(blocked.pending, pendingBefore);
    assert.equal(blocked.checkpoint.lastSeq, 0);
    assert.equal(fetched, 0);
    assert.equal(server.repo.siemCheckpoint(workspaceId).consecutiveFailures, 1);

    await assert.rejects(
      sendSiemTestEvent(server.repo, server.config, workspaceId, "usr_test", {
        lookup: async () => [{ address: "169.254.169.254", family: 4 }],
        fetchImpl: fakeFetch,
      }),
      (error: unknown) =>
        error instanceof Error && "code" in error && (error as { code: string }).code === "siem_destination_not_allowed",
    );
    assert.equal(fetched, 0);

    const delivered = await flushWorkspaceSiem(server.repo, server.config, workspaceId, {
      lookup: async () => [{ address: "93.184.216.34", family: 4 }],
      fetchImpl: fakeFetch,
    });
    assert.equal(delivered.failed, false);
    assert.equal(delivered.delivered, pendingBefore);
    assert.equal(delivered.pending, 0);
    assert.equal(fetched, 1);
    assert.equal(server.repo.siemCheckpoint(workspaceId).consecutiveFailures, 0);
  } finally {
    await server.close();
  }
});

test("webhook redirects are never followed; the batch is dead-lettered instead", async () => {
  const server = await startTestServer({ siem: SIEM_CONFIG });
  const redirector = await startWebhookReceiver();
  const target = await startWebhookReceiver();
  try {
    const { session, workspaceId } = await fixture(server, "siem-redirect@example.test");
    redirector.mode = "redirect";
    redirector.redirectTo = target.url;
    await configureWebhook(server, session, workspaceId, { url: redirector.url, secret: "s3cret" });
    await createApproval(server, session, workspaceId, "deploy", { path: "/srv" });
    const flushed = await api<{
      flush: { delivered: number; deadLettered: number; failed: boolean; error: string | null; pending: number };
    }>(server.baseUrl, "POST", `/api/v1/workspaces/${workspaceId}/siem/flush`, {
      cookie: session.cookie,
      csrf: session.csrfToken,
    });
    assert.equal(flushed.status, 200, JSON.stringify(flushed.body));
    assert.equal(flushed.body.flush.delivered, 0);
    assert.equal(flushed.body.flush.deadLettered, 2);
    assert.equal(flushed.body.flush.failed, false);
    assert.equal(flushed.body.flush.pending, 0);
    assert.match(flushed.body.flush.error ?? "", /HTTP 307; redirects are not followed/);
    assert.equal(redirector.requests.length, 1);
    assert.equal(target.requests.length, 0, "the redirect target must never receive the signed batch");
    const deadLetters = server.repo.listSiemDeadLetters(workspaceId);
    assert.equal(deadLetters.length, 1);
    assert.match(deadLetters[0]?.error ?? "", /redirects are not followed/);
  } finally {
    await redirector.close();
    await target.close();
    await server.close();
  }
});

test("delivery connects only to the addresses the destination policy validated", async () => {
  const server = await startTestServer({ siem: { ...SIEM_CONFIG, allowedHosts: ["siem-pinned.invalid"] } });
  const webhook = await startWebhookReceiver();
  const syslog = await startTcpSyslogReceiver();
  try {
    const { session, workspaceId } = await fixture(server, "siem-pin@example.test");
    const pinned = async () => [{ address: "127.0.0.1", family: 4 }];
    const webhookPort = new URL(webhook.url).port;

    // The hostname does not exist in DNS: delivery can only succeed through
    // the address the policy check validated, never a second OS lookup.
    await configureWebhook(server, session, workspaceId, {
      url: `http://siem-pinned.invalid:${webhookPort}/siem`,
    });
    await createApproval(server, session, workspaceId, "deploy", { path: "/srv" });
    const flushedWebhook = await flushWorkspaceSiem(server.repo, server.config, workspaceId, { lookup: pinned });
    assert.equal(flushedWebhook.failed, false, flushedWebhook.error ?? "");
    assert.equal(flushedWebhook.delivered, 2);
    assert.equal(webhook.requests.length, 1);

    const put = await api(server.baseUrl, "PUT", `/api/v1/workspaces/${workspaceId}/siem`, {
      cookie: session.cookie,
      csrf: session.csrfToken,
      body: { type: "syslog", host: "siem-pinned.invalid", port: syslog.port, transport: "tcp", format: "json" },
    });
    assert.equal(put.status, 200, JSON.stringify(put.body));
    await createApproval(server, session, workspaceId, "deploy", { path: "/srv-2" });
    const flushedSyslog = await flushWorkspaceSiem(server.repo, server.config, workspaceId, { lookup: pinned });
    assert.equal(flushedSyslog.failed, false, flushedSyslog.error ?? "");
    assert.ok(flushedSyslog.delivered >= 1);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.ok(syslog.messages.length >= 1, "the pinned syslog receiver must receive the batch");
  } finally {
    await webhook.close();
    await syslog.close();
    await server.close();
  }
});

test("syslog IPv6 hosts are normalized and delivered over the matching socket family", async () => {
  const server = await startTestServer({ siem: { ...SIEM_CONFIG, allowedHosts: ["::1"] } });
  const receiver = await startUdp6SyslogReceiver();
  try {
    const { session, workspaceId } = await fixture(server, "siem-ipv6@example.test");
    const put = await api<{ config: { host: string } }>(
      server.baseUrl,
      "PUT",
      `/api/v1/workspaces/${workspaceId}/siem`,
      {
        cookie: session.cookie,
        csrf: session.csrfToken,
        body: { type: "syslog", host: "[::1]", port: receiver.port, transport: "udp", format: "json" },
      },
    );
    assert.equal(put.status, 200, JSON.stringify(put.body));
    assert.equal(put.body.config.host, "::1");
    await createApproval(server, session, workspaceId, "deploy", { path: "/srv" });
    const flushed = await flushWorkspaceSiem(server.repo, server.config, workspaceId);
    assert.equal(flushed.failed, false, flushed.error ?? "");
    assert.equal(flushed.delivered, 2);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(receiver.messages.length, 2);
    assert.ok(receiver.messages[0]?.startsWith("<"));

    // A config saved before normalization (bracketed IPv6) still delivers.
    server.repo.db.prepare("UPDATE siem_configs SET host = ? WHERE workspace_id = ?").run("[::1]", workspaceId);
    await createApproval(server, session, workspaceId, "deploy", { path: "/srv-legacy" });
    const legacy = await flushWorkspaceSiem(server.repo, server.config, workspaceId);
    assert.equal(legacy.failed, false, legacy.error ?? "");
    assert.ok(legacy.delivered >= 1);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.ok(receiver.messages.length > 2);
  } finally {
    await receiver.close();
    await server.close();
  }
});

test("deliverBatch refuses a target whose destination was not validated", async () => {
  const receiver = await startWebhookReceiver();
  try {
    const event = buildSiemEvent({
      event: {
        id: "evt_unvalidated",
        workspaceId: "ws_1",
        type: "approval.requested",
        payloadJson: "{}",
        createdAt: "2026-12-30T00:00:00.000Z",
      },
      sequence: 1,
      prevDigest: null,
    });
    const result = await deliverBatch(
      {
        sinkType: "webhook",
        format: "json",
        url: receiver.url,
        host: null,
        port: null,
        transport: null,
        secret: null,
        timeoutMs: 2_000,
      },
      [event],
      "ws_1",
    );
    assert.equal(result.ok, false);
    assert.equal(result.retryable, false);
    assert.match(result.error ?? "", /not validated/);
    assert.equal(receiver.requests.length, 0);
  } finally {
    await receiver.close();
  }
});

test("redaction covers camel-case secret keys and case-varied restricted keys; syslog SD strips control characters", () => {
  const redacted = redactPayload({
    accessKeyId: "AKIAEXAMPLE",
    signingKey: "sk-signing-example",
    bearer: "opaque-bearer",
    nested: { PROMPT: "raw prompt", ToolInput: "rm -rf /", safe: "visible" },
  });
  assert.equal(redacted.payload.accessKeyId, "[redacted]");
  assert.equal(redacted.payload.signingKey, "[redacted]");
  assert.equal(redacted.payload.bearer, "[redacted]");
  assert.deepEqual(redacted.payload.nested, { PROMPT: "[redacted]", ToolInput: "[redacted]", safe: "visible" });
  assert.ok(!JSON.stringify(redacted.payload).includes("AKIAEXAMPLE"));
  assert.ok(redacted.fieldsRedacted.includes("nested.PROMPT"));
  assert.ok(redacted.fieldsRedacted.includes("nested.ToolInput"));

  const event = buildSiemEvent({
    event: {
      id: "evt_control",
      workspaceId: "ws_bad\n<0>injected",
      type: "approval.requested",
      payloadJson: "{}",
      createdAt: "2026-12-30T00:00:00.000Z",
    },
    sequence: 1,
    prevDigest: null,
  });
  const message = formatSyslogRfc5424(event, { format: "json" });
  assert.ok(!/[\r\n]/.test(message), "RFC 5424 message must stay on one line");
  assert.match(message, /workspace="ws_bad <0>injected"/);
});
