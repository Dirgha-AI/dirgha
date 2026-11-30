/**
 * Lead capture: validation, idempotency, rate limiting and the optional Resend
 * confirmation. The provider is a local HTTP server, so the send path is a real
 * request — never a stubbed module and never the live network.
 */

import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { api, startTestServer } from "./support.ts";

interface MailSink {
  baseUrl: string;
  requests: Array<{ authorization: string | undefined; body: Record<string, unknown> }>;
  status: number;
  close(): Promise<void>;
}

async function startMailSink(status = 200): Promise<MailSink> {
  const sink: MailSink = { baseUrl: "", requests: [], status, async close() {} };
  const server: Server = createServer((req, res) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      const text = Buffer.concat(chunks).toString("utf8");
      sink.requests.push({
        authorization: typeof req.headers.authorization === "string" ? req.headers.authorization : undefined,
        body: text.length > 0 ? (JSON.parse(text) as Record<string, unknown>) : {},
      });
      res.writeHead(sink.status, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "re_stub_1" }));
    })();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  sink.baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  sink.close = async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  };
  return sink;
}

interface LeadDto {
  id: string;
  email: string;
  source: string;
  createdAt: string;
  confirmation: "sent" | "skipped" | "failed";
  confirmationReason: string | null;
}

describe("leads", () => {
  it("stores a valid lead and records that no confirmation was sent without a key", async () => {
    const server = await startTestServer({ resend: { apiKey: null, apiBase: "http://127.0.0.1:9", from: "Dirgha <hello@dirgha.ai>" } });
    const result = await api<{ lead: LeadDto; duplicate: boolean }>(server.baseUrl, "POST", "/api/v1/leads", {
      body: { email: "  Ada@Example.COM ", source: "console" },
    });

    assert.equal(result.status, 201, JSON.stringify(result.body));
    assert.equal(result.body.lead.email, "ada@example.com", "the address is normalised");
    assert.equal(result.body.lead.source, "console");
    assert.equal(result.body.duplicate, false);
    assert.equal(result.body.lead.confirmation, "skipped");
    assert.equal(result.body.lead.confirmationReason, "resend_not_configured");
    assert.ok(Date.parse(result.body.lead.createdAt) > 0);
    assert.equal(server.repo.countLeads(), 1);

    await server.close();
  });

  it("is idempotent per (email, source): a double submit returns the original row", async () => {
    const server = await startTestServer({ resend: { apiKey: null, apiBase: "http://127.0.0.1:9", from: "x" } });
    const first = await api<{ lead: LeadDto; duplicate: boolean }>(server.baseUrl, "POST", "/api/v1/leads", {
      body: { email: "ada@example.com", source: "console" },
    });
    const second = await api<{ lead: LeadDto; duplicate: boolean }>(server.baseUrl, "POST", "/api/v1/leads", {
      body: { email: "ADA@example.com", source: "console" },
    });

    assert.equal(first.status, 201);
    assert.equal(second.status, 200, JSON.stringify(second.body));
    assert.equal(second.body.duplicate, true);
    assert.equal(second.body.lead.id, first.body.lead.id);
    assert.equal(server.repo.countLeads(), 1, "no second row was written");

    // A different source is a different lead.
    const otherSource = await api<{ duplicate: boolean }>(server.baseUrl, "POST", "/api/v1/leads", {
      body: { email: "ada@example.com", source: "docs" },
    });
    assert.equal(otherSource.status, 201);
    assert.equal(otherSource.body.duplicate, false);
    assert.equal(server.repo.countLeads(), 2);

    await server.close();
  });

  // Validation cases use a fresh app instance per group: the submit limiter is
  // owned by each app and allows five attempts per client window, and even a
  // rejected attempt spends that budget. Splitting the cases keeps validation
  // assertions at 400 without weakening or bypassing production rate limiting.
  it("rejects invalid email addresses", async () => {
    const server = await startTestServer({ resend: { apiKey: null, apiBase: "http://127.0.0.1:9", from: "x" } });

    for (const email of ["not-an-email", "a@b", "@example.com", "ada@example", ""]) {
      const result = await api(server.baseUrl, "POST", "/api/v1/leads", { body: { email, source: "console" } });
      assert.equal(result.status, 400, `expected 400 for "${email}"`);
    }

    assert.equal(server.repo.countLeads(), 0);

    await server.close();
  });

  it("rejects an invalid or missing source", async () => {
    const server = await startTestServer({ resend: { apiKey: null, apiBase: "http://127.0.0.1:9", from: "x" } });

    const badSource = await api(server.baseUrl, "POST", "/api/v1/leads", {
      body: { email: "ada@example.com", source: "Not A Source!" },
    });
    assert.equal(badSource.status, 400);

    const missingSource = await api(server.baseUrl, "POST", "/api/v1/leads", {
      body: { email: "ada@example.com" },
    });
    assert.equal(missingSource.status, 400);
    assert.equal(server.repo.countLeads(), 0);

    await server.close();
  });

  it("sends the confirmation through Resend when a key is configured", async () => {
    const sink = await startMailSink(200);
    const server = await startTestServer({
      resend: { apiKey: "re_test_key", apiBase: sink.baseUrl, from: "Dirgha <hello@dirgha.ai>" },
    });

    const result = await api<{ lead: LeadDto }>(server.baseUrl, "POST", "/api/v1/leads", {
      body: { email: "ada@example.com", source: "console" },
    });
    assert.equal(result.status, 201, JSON.stringify(result.body));
    assert.equal(result.body.lead.confirmation, "sent");
    assert.equal(result.body.lead.confirmationReason, null);

    assert.equal(sink.requests.length, 1, "exactly one send was attempted");
    const request = sink.requests[0] as { authorization: string | undefined; body: Record<string, unknown> };
    assert.equal(request.authorization, "Bearer re_test_key");
    assert.deepEqual(request.body.to, ["ada@example.com"]);
    assert.equal(request.body.from, "Dirgha <hello@dirgha.ai>");
    assert.equal(typeof request.body.subject, "string");

    await server.close();
    await sink.close();
  });

  it("keeps the lead and reports the failure when delivery fails", async () => {
    const sink = await startMailSink(500);
    const server = await startTestServer({
      resend: { apiKey: "re_test_key", apiBase: sink.baseUrl, from: "x" },
    });

    const result = await api<{ lead: LeadDto }>(server.baseUrl, "POST", "/api/v1/leads", {
      body: { email: "ada@example.com", source: "console" },
    });
    assert.equal(result.status, 201, "a mail failure never fails the request");
    assert.equal(result.body.lead.confirmation, "failed");
    assert.equal(result.body.lead.confirmationReason, "http_500");
    assert.equal(server.repo.countLeads(), 1);

    await server.close();
    await sink.close();
  });

  it("rate-limits repeated submissions from one client", async () => {
    const server = await startTestServer({ resend: { apiKey: null, apiBase: "http://127.0.0.1:9", from: "x" } });
    const statuses: number[] = [];
    for (let index = 0; index < 6; index += 1) {
      const result = await api(server.baseUrl, "POST", "/api/v1/leads", {
        body: { email: `ada${index}@example.com`, source: "console" },
      });
      statuses.push(result.status);
    }
    assert.deepEqual(statuses.slice(0, 5), [201, 201, 201, 201, 201]);
    assert.equal(statuses[5], 429, `expected the sixth submit to be limited, got ${statuses[5]}`);

    await server.close();
  });
});
