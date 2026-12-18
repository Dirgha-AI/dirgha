/**
 * Lead capture: validation, idempotency, rate limiting, the optional Resend
 * confirmation and the optional owner notification. The provider is a local
 * HTTP server, so both send paths are real requests — never a stubbed module
 * and never the live network.
 */

import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { loadConfig } from "../src/config.ts";
import { notifyRecipients } from "../src/leads/routes.ts";
import { api, startTestServer } from "./support.ts";

const OWNER_ADDRESS = "owner@dirgha.ai";

interface MailRequest {
  authorization: string | undefined;
  url: string;
  raw: string;
  body: Record<string, unknown>;
  /** The status this sink answered with, so a test can tell the two sends apart. */
  responseStatus: number;
}

interface MailSink {
  baseUrl: string;
  requests: MailRequest[];
  status: number;
  close(): Promise<void>;
}

interface MailSinkOptions {
  /** Status returned for mail addressed to the owner notification list. */
  ownerStatus?: number;
}

async function startMailSink(status = 200, options: MailSinkOptions = {}): Promise<MailSink> {
  const sink: MailSink = { baseUrl: "", requests: [], status, async close() {} };
  const server: Server = createServer((req, res) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      const text = Buffer.concat(chunks).toString("utf8");
      const body = text.length > 0 ? (JSON.parse(text) as Record<string, unknown>) : {};
      const recipients = Array.isArray(body.to) ? body.to.map(String) : [];
      const responseStatus = recipients.includes(OWNER_ADDRESS) ? options.ownerStatus ?? status : status;
      sink.requests.push({
        authorization: typeof req.headers.authorization === "string" ? req.headers.authorization : undefined,
        url: req.url ?? "",
        raw: text,
        body,
        responseStatus,
      });
      res.writeHead(responseStatus, { "content-type": "application/json" });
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
  interests: string[];
  status: "pending" | "confirmed" | "unsubscribed";
  createdAt: string;
  confirmedAt: string | null;
  unsubscribedAt: string | null;
  confirmation: "sent" | "skipped" | "failed";
  confirmationReason: string | null;
}

describe("leads", () => {
  it("stores a valid lead and records that no confirmation was sent without a key", async () => {
    const server = await startTestServer({
      resend: { apiKey: null, apiBase: "http://127.0.0.1:9", from: "Dirgha <hello@dirgha.ai>", notifyTo: null },
    });
    const result = await api<{ lead: LeadDto; duplicate: boolean }>(server.baseUrl, "POST", "/api/v1/leads", {
      body: { email: "  Ada@Example.COM ", source: "console" },
    });

    assert.equal(result.status, 201, JSON.stringify(result.body));
    assert.equal(result.body.lead.email, "ada@example.com", "the address is normalised");
    assert.equal(result.body.lead.source, "console");
    assert.equal(result.body.duplicate, false);
    assert.equal(result.body.lead.confirmation, "skipped");
    assert.equal(result.body.lead.confirmationReason, "resend_not_configured");
    assert.equal(result.body.lead.status, "pending");
    assert.deepEqual(result.body.lead.interests, ["security", "releases"]);
    assert.equal(result.body.lead.confirmedAt, null);
    assert.equal(result.body.lead.unsubscribedAt, null);
    assert.ok(Date.parse(result.body.lead.createdAt) > 0);
    assert.equal(server.repo.countLeads(), 1);

    await server.close();
  });

  it("is idempotent per (email, source): a double submit returns the original row", async () => {
    const server = await startTestServer({
      resend: { apiKey: null, apiBase: "http://127.0.0.1:9", from: "x", notifyTo: null },
    });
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
    const server = await startTestServer({
      resend: { apiKey: null, apiBase: "http://127.0.0.1:9", from: "x", notifyTo: null },
    });

    for (const email of ["not-an-email", "a@b", "@example.com", "ada@example", ""]) {
      const result = await api(server.baseUrl, "POST", "/api/v1/leads", { body: { email, source: "console" } });
      assert.equal(result.status, 400, `expected 400 for "${email}"`);
    }

    assert.equal(server.repo.countLeads(), 0);

    await server.close();
  });

  it("rejects an invalid or missing source", async () => {
    const server = await startTestServer({
      resend: { apiKey: null, apiBase: "http://127.0.0.1:9", from: "x", notifyTo: null },
    });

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
      resend: { apiKey: "re_test_key", apiBase: sink.baseUrl, from: "Dirgha <hello@dirgha.ai>", notifyTo: null },
    });

    const result = await api<{ lead: LeadDto }>(server.baseUrl, "POST", "/api/v1/leads", {
      body: { email: "ada@example.com", source: "console" },
    });
    assert.equal(result.status, 201, JSON.stringify(result.body));
    assert.equal(result.body.lead.confirmation, "sent");
    assert.equal(result.body.lead.confirmationReason, null);

    assert.equal(sink.requests.length, 1, "exactly one send was attempted");
    const request = sink.requests[0];
    assert.equal(request.authorization, "Bearer re_test_key");
    assert.deepEqual(request.body.to, ["ada@example.com"]);
    assert.equal(request.body.from, "Dirgha <hello@dirgha.ai>");
    assert.equal(request.body.subject, "Confirm your Dirgha updates");
    const text = String(request.body.text);
    const confirmMatch = /https:\/\/dirgha\.ai\/subscribe\/confirm\?token=([0-9a-f]{64})/.exec(text);
    const manageMatch = /https:\/\/dirgha\.ai\/subscribe\/manage\?token=([0-9a-f]{64})/.exec(text);
    assert.ok(confirmMatch, "the confirmation link carries the token");
    assert.ok(manageMatch, "the manage link carries the token");
    assert.equal(confirmMatch[1], manageMatch[1], "both links carry the same token");
    assert.match(text, /Security advisories/);
    assert.match(text, /Major releases/);
    assert.match(text, /Nothing else is sent unless you confirm/);
    assert.match(text, /If you did not request this, ignore this email\./);
    assert.deepEqual(request.body.headers, {
      "List-Unsubscribe": `<https://dirgha.ai/subscribe/manage?token=${confirmMatch[1]}>`,
    });
    assert.ok(!JSON.stringify(result.body).includes(confirmMatch[1] as string), "the token is not in the response");

    await server.close();
    await sink.close();
  });

  it("keeps the lead and reports the failure when delivery fails", async () => {
    const sink = await startMailSink(500);
    const server = await startTestServer({
      resend: { apiKey: "re_test_key", apiBase: sink.baseUrl, from: "x", notifyTo: null },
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
    const server = await startTestServer({
      resend: { apiKey: null, apiBase: "http://127.0.0.1:9", from: "x", notifyTo: null },
    });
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

  it("reads the owner notification destination from LEADS_NOTIFY_TO", () => {
    assert.equal(loadConfig({} as NodeJS.ProcessEnv).resend.notifyTo, null, "unset disables the notification");
    assert.equal(
      loadConfig({ LEADS_NOTIFY_TO: " owner@dirgha.ai " } as NodeJS.ProcessEnv).resend.notifyTo,
      "owner@dirgha.ai",
    );
  });

  it("parses a comma-separated notify list and drops invalid entries", () => {
    assert.deepEqual(notifyRecipients(null), []);
    assert.deepEqual(notifyRecipients(""), []);
    assert.deepEqual(notifyRecipients("not-an-address"), [], "a typo never becomes a recipient");
    assert.deepEqual(
      notifyRecipients(" Owner@Example.com , ,owner@dirgha.ai,Owner@example.com "),
      ["owner@example.com", "owner@dirgha.ai"],
      "addresses are normalised, deduplicated and trimmed",
    );
    const many = Array.from({ length: 8 }, (_, index) => `ops${index}@dirgha.ai`).join(",");
    assert.equal(notifyRecipients(many).length, 5, "the list is capped");
  });

  it("notifies the owner through Resend when LEADS_NOTIFY_TO is configured", async () => {
    const sink = await startMailSink(200);
    const server = await startTestServer({
      resend: { apiKey: "re_test_key", apiBase: sink.baseUrl, from: "x", notifyTo: OWNER_ADDRESS },
    });

    const result = await api<{ lead: LeadDto }>(server.baseUrl, "POST", "/api/v1/leads", {
      body: { email: "ada@example.com", source: "console" },
    });
    assert.equal(result.status, 201, JSON.stringify(result.body));
    assert.equal(result.body.lead.confirmation, "sent", "the requester confirmation still goes out");
    assert.equal(result.body.lead.confirmationReason, null);

    assert.equal(sink.requests.length, 2, "one confirmation and one owner notification");
    const toRequester = sink.requests.find((request) => (request.body.to as string[]).includes("ada@example.com"));
    const toOwner = sink.requests.find((request) => (request.body.to as string[]).includes(OWNER_ADDRESS));
    assert.ok(toRequester, "the requester was confirmed");
    assert.ok(toOwner, "the owner was notified");
    assert.equal(toOwner.responseStatus, 200);

    assert.equal(toOwner.authorization, "Bearer re_test_key");
    assert.deepEqual(toOwner.body.to, [OWNER_ADDRESS]);
    assert.deepEqual(toOwner.body.reply_to, ["ada@example.com"], "a reply reaches the lead");
    assert.equal(toOwner.body.subject, "New lead: console");
    assert.match(String(toOwner.body.text), /ada@example\.com/);
    assert.match(String(toOwner.body.text), new RegExp(result.body.lead.id));
    assert.match(String(toOwner.body.text), /Status:\s+pending/);
    assert.match(String(toOwner.body.text), /Interests:\s+security, releases/);
    assert.ok(!/subscribe\/(confirm|manage)\?token=/.test(toOwner.raw), "no token in the owner mail");

    // The key stays in the authorization header: not in the payload, the URL,
    // the stored view or the response the visitor receives.
    assert.ok(!toOwner.raw.includes("re_test_key"), "the API key is not in the mail body");
    assert.ok(!toOwner.url.includes("re_test_key"), "the API key is not in the request URL");
    assert.ok(!JSON.stringify(result.body).includes("re_test_key"), "the API key is not in the response");

    assert.deepEqual(
      Object.keys(result.body.lead).sort(),
      [
        "confirmation",
        "confirmationReason",
        "confirmedAt",
        "createdAt",
        "email",
        "id",
        "interests",
        "source",
        "status",
        "unsubscribedAt",
      ],
      "the public lead view gains consent fields but never a token",
    );

    // A double submit of a pending lead rotates the token and re-sends the
    // confirmation, but never notifies the owner a second time.
    const duplicate = await api<{ duplicate: boolean }>(server.baseUrl, "POST", "/api/v1/leads", {
      body: { email: "ada@example.com", source: "console" },
    });
    assert.equal(duplicate.status, 200);
    assert.equal(duplicate.body.duplicate, true);
    assert.equal(sink.requests.length, 3, "the duplicate re-sends the requester confirmation only");
    assert.equal(
      sink.requests.filter((request) => (request.body.to as string[]).includes(OWNER_ADDRESS)).length,
      1,
      "the owner is notified once per new lead",
    );

    await server.close();
    await sink.close();
  });

  it("sends only the requester confirmation when LEADS_NOTIFY_TO is unset", async () => {
    const sink = await startMailSink(200);
    const server = await startTestServer({
      resend: { apiKey: "re_test_key", apiBase: sink.baseUrl, from: "x", notifyTo: null },
    });

    const result = await api<{ lead: LeadDto }>(server.baseUrl, "POST", "/api/v1/leads", {
      body: { email: "ada@example.com", source: "console" },
    });
    assert.equal(result.status, 201, JSON.stringify(result.body));
    assert.equal(result.body.lead.confirmation, "sent");

    assert.equal(sink.requests.length, 1, "nothing is sent when no owner is configured");
    assert.deepEqual(sink.requests[0].body.to, ["ada@example.com"]);

    await server.close();
    await sink.close();
  });

  it("isolates an owner notification failure from the requester confirmation", async () => {
    const sink = await startMailSink(200, { ownerStatus: 500 });
    const server = await startTestServer({
      resend: { apiKey: "re_test_key", apiBase: sink.baseUrl, from: "x", notifyTo: OWNER_ADDRESS },
    });

    const result = await api<{ lead: LeadDto }>(server.baseUrl, "POST", "/api/v1/leads", {
      body: { email: "ada@example.com", source: "console" },
    });
    assert.equal(result.status, 201, "an owner mail failure never fails the request");
    assert.equal(result.body.lead.confirmation, "sent", "the requester's confirmation is unaffected");
    assert.equal(result.body.lead.confirmationReason, null);
    assert.equal(server.repo.countLeads(), 1, "the lead is stored");

    assert.equal(sink.requests.length, 2, "the notification was still attempted");
    const toOwner = sink.requests.find((request) => (request.body.to as string[]).includes(OWNER_ADDRESS));
    assert.ok(toOwner);
    assert.equal(toOwner.responseStatus, 500);
    assert.ok(!JSON.stringify(result.body).includes("http_500"), "an owner failure is not exposed publicly");

    await server.close();
    await sink.close();
  });

  it("still notifies the owner when the requester confirmation fails", async () => {
    const sink = await startMailSink(500, { ownerStatus: 200 });
    const server = await startTestServer({
      resend: { apiKey: "re_test_key", apiBase: sink.baseUrl, from: "x", notifyTo: OWNER_ADDRESS },
    });

    const result = await api<{ lead: LeadDto }>(server.baseUrl, "POST", "/api/v1/leads", {
      body: { email: "ada@example.com", source: "console" },
    });
    assert.equal(result.status, 201, "a confirmation failure never fails the request");
    assert.equal(result.body.lead.confirmation, "failed");
    assert.equal(result.body.lead.confirmationReason, "http_500");
    assert.equal(server.repo.countLeads(), 1);

    const toOwner = sink.requests.find((request) => (request.body.to as string[]).includes(OWNER_ADDRESS));
    assert.ok(toOwner, "the owner is still told about the lead");
    assert.equal(toOwner.responseStatus, 200);

    await server.close();
    await sink.close();
  });
});
