/**
 * Contact form intake: validation, rate limiting, spam protection, webhook
 * delivery, storage for retry/audit and the secret boundary.
 *
 * The webhook is a local HTTP server, so delivery is a real request — never a
 * stubbed module and never the live network.
 */

import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { retryPendingContactDeliveries, signWebhookBody } from "../src/contact/webhook.ts";
import { loadConfig, type ContactConfig } from "../src/config.ts";
import { api, startTestServer } from "./support.ts";

const WEBHOOK_SECRET = "whsec_contact_test_secret";
const HOOK_PATH = "/hooks/contact";

interface HookRequest {
  url: string;
  raw: string;
  body: Record<string, unknown>;
  headers: Record<string, string | undefined>;
}

interface HookSink {
  baseUrl: string;
  requests: HookRequest[];
  /** Mutable so a test can make a failing endpoint recover before a retry. */
  status: number;
  close(): Promise<void>;
}

async function startHookSink(status = 200): Promise<HookSink> {
  const sink: HookSink = { baseUrl: "", requests: [], status, async close() {} };
  const server: Server = createServer((req, res) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      const raw = Buffer.concat(chunks).toString("utf8");
      sink.requests.push({
        url: req.url ?? "",
        raw,
        body: raw.length > 0 ? (JSON.parse(raw) as Record<string, unknown>) : {},
        headers: {
          "content-type": typeof req.headers["content-type"] === "string" ? req.headers["content-type"] : undefined,
          "x-dirgha-event": typeof req.headers["x-dirgha-event"] === "string" ? req.headers["x-dirgha-event"] : undefined,
          "x-dirgha-delivery":
            typeof req.headers["x-dirgha-delivery"] === "string" ? req.headers["x-dirgha-delivery"] : undefined,
          "x-dirgha-signature":
            typeof req.headers["x-dirgha-signature"] === "string" ? req.headers["x-dirgha-signature"] : undefined,
        },
      });
      // The body can echo the submission; the code under test must never need it.
      res.writeHead(sink.status, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: sink.status < 400, echo: raw }));
    })();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  sink.baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  sink.close = async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  };
  return sink;
}

function contactConfig(baseUrl: string, secret: string | null = WEBHOOK_SECRET): ContactConfig {
  return { webhookUrl: `${baseUrl}${HOOK_PATH}`, webhookSecret: secret, timeoutMs: 2_000 };
}

const VALID_BODY = {
  name: "Ada Lovelace",
  email: "  Ada@Example.COM ",
  company: "Analytical Engines",
  message: "We would like to run Dirgha against our agent fleet.",
  source: "docs",
};

interface SubmissionDto {
  id: string;
  status: string;
  delivery: "sent" | "queued";
  createdAt: string;
}

describe("contact", () => {
  it("stores a valid submission and delivers it through the webhook", async () => {
    const sink = await startHookSink(200);
    const server = await startTestServer({ contact: contactConfig(sink.baseUrl) });

    const result = await api<{ submission: SubmissionDto }>(server.baseUrl, "POST", "/api/contact", {
      body: VALID_BODY,
    });
    assert.equal(result.status, 202, JSON.stringify(result.body));
    assert.equal(result.body.submission.status, "received");
    assert.equal(result.body.submission.delivery, "sent");
    assert.ok(Date.parse(result.body.submission.createdAt) > 0);

    assert.equal(sink.requests.length, 1, "exactly one delivery was attempted");
    const request = sink.requests[0] as HookRequest;
    assert.equal(request.url, HOOK_PATH);
    assert.equal(request.headers["content-type"], "application/json");
    assert.equal(request.headers["x-dirgha-event"], "contact.submitted");
    assert.equal(request.headers["x-dirgha-delivery"], result.body.submission.id);
    assert.equal(request.body.id, result.body.submission.id);
    assert.equal(request.body.name, "Ada Lovelace");
    assert.equal(request.body.email, "ada@example.com", "the address is normalised");
    assert.equal(request.body.company, "Analytical Engines");
    assert.equal(request.body.source, "docs");
    assert.equal(request.body.message, VALID_BODY.message);
    assert.equal(request.body.createdAt, result.body.submission.createdAt);

    const signature = signWebhookBody(WEBHOOK_SECRET, request.raw);
    assert.equal(request.headers["x-dirgha-signature"], signature, "the exact body is signed");
    assert.ok(!request.raw.includes(WEBHOOK_SECRET), "the signing key is not in the payload");
    assert.ok(!request.url.includes(WEBHOOK_SECRET), "the signing key is not in the URL");

    const stored = server.repo.contactSubmissionById(result.body.submission.id);
    assert.ok(stored, "the submission is stored");
    assert.equal(stored.status, "sent");
    assert.equal(stored.attempts, 1);
    assert.equal(stored.deliveryReason, null);
    assert.equal(stored.email, "ada@example.com");
    assert.equal(server.repo.countContactSubmissions(), 1);
    assert.equal(server.repo.pendingContactSubmissions().length, 0);

    await server.close();
    await sink.close();
  });

  it("stores the submission even when no webhook is configured", async () => {
    const server = await startTestServer({
      contact: { webhookUrl: null, webhookSecret: null, timeoutMs: 1_000 },
    });
    const result = await api<{ submission: SubmissionDto }>(server.baseUrl, "POST", "/api/contact", {
      body: { ...VALID_BODY, email: "ada@example.com" },
    });
    assert.equal(result.status, 202, JSON.stringify(result.body));
    assert.equal(result.body.submission.delivery, "queued");
    const stored = server.repo.contactSubmissionById(result.body.submission.id);
    assert.ok(stored);
    assert.equal(stored.status, "skipped");
    assert.equal(stored.deliveryReason, "webhook_not_configured");
    assert.equal(stored.attempts, 1);
    assert.equal(server.repo.pendingContactSubmissions().length, 0, "an unconfigured webhook is not retried");
    await server.close();
  });

  it("rejects invalid contact bodies with the shared error envelope", async () => {
    const server = await startTestServer({
      contact: { webhookUrl: null, webhookSecret: null, timeoutMs: 1_000 },
    });
    const tooLongMessage = "x".repeat(4001);

    const cases: Array<[Record<string, unknown>, string]> = [
      [{ ...VALID_BODY, name: "" }, "missing name"],
      [{ ...VALID_BODY, name: "Ada\nLovelace" }, "multi-line name"],
      [{ ...VALID_BODY, email: "not-an-email" }, "invalid email"],
      [{ ...VALID_BODY, email: "a@b" }, "invalid email domain"],
      [{ ...VALID_BODY, message: "hi" }, "message too short"],
      [{ ...VALID_BODY, message: tooLongMessage }, "message too long"],
      [{ ...VALID_BODY, message: "hello\u0000world" }, "control characters"],
      [{ ...VALID_BODY, source: "Not A Source!" }, "invalid source"],
      [{ ...VALID_BODY, company: "x".repeat(121) }, "company too long"],
    ];

    for (const [body, label] of cases) {
      const result = await api<{ error: { code: string; message: string } }>(
        server.baseUrl,
        "POST",
        "/api/contact",
        { body },
      );
      assert.equal(result.status, 400, `expected 400 for ${label}`);
      assert.equal(result.body.error.code, "invalid_request", `${label} uses the standard envelope`);
      assert.ok(result.body.error.message.length > 0);
    }

    assert.equal(server.repo.countContactSubmissions(), 0, "nothing invalid was stored");

    // Validation happens before the limiter, so a typo spends no budget: the
    // same client can still submit a real message afterwards.
    const ok = await api(server.baseUrl, "POST", "/api/contact", {
      body: { ...VALID_BODY, email: "ada@example.com" },
    });
    assert.equal(ok.status, 202, JSON.stringify(ok.body));

    await server.close();
  });

  it("rate-limits repeated submissions from one client", async () => {
    const server = await startTestServer({
      contact: { webhookUrl: null, webhookSecret: null, timeoutMs: 1_000 },
    });
    const statuses: number[] = [];
    for (let index = 0; index < 4; index += 1) {
      const result = await api(server.baseUrl, "POST", "/api/contact", {
        body: { ...VALID_BODY, email: `ada${index}@example.com` },
      });
      statuses.push(result.status);
    }
    assert.deepEqual(statuses.slice(0, 3), [202, 202, 202]);
    assert.equal(statuses[3], 429, `expected the fourth message to be limited, got ${statuses[3]}`);
    assert.equal(server.repo.countContactSubmissions(), 3, "a limited request stores nothing");

    const limited = await api<{ error: { code: string } }>(server.baseUrl, "POST", "/api/contact", {
      body: { ...VALID_BODY, email: "eve@example.com" },
    });
    assert.equal(limited.body.error.code, "rate_limited", "the envelope names the limit");

    await server.close();
  });

  it("stores spam as a verdict and never delivers it", async () => {
    const sink = await startHookSink(200);
    const server = await startTestServer({ contact: contactConfig(sink.baseUrl) });

    const honeypot = await api<{ submission: SubmissionDto }>(server.baseUrl, "POST", "/api/contact", {
      body: { ...VALID_BODY, email: "bot@example.com", website: "https://spam.example" },
    });
    assert.equal(honeypot.status, 202, "a bot gets no signal that it was rejected");
    assert.equal(honeypot.body.submission.delivery, "queued");

    const flood = await api<{ submission: SubmissionDto }>(server.baseUrl, "POST", "/api/contact", {
      body: {
        ...VALID_BODY,
        email: "bot2@example.com",
        message: "link1 https://a.example link2 https://b.example link3 https://c.example link4 https://d.example",
      },
    });
    assert.equal(flood.status, 202);

    assert.equal(sink.requests.length, 0, "spam is never delivered");
    assert.equal(server.repo.countContactSubmissions("spam"), 2, "spam is stored for audit");
    assert.equal(server.repo.pendingContactSubmissions().length, 0, "spam never enters the retry queue");

    const stored = server.repo.contactSubmissionById(honeypot.body.submission.id);
    assert.equal(stored?.status, "spam");
    assert.equal(stored?.deliveryReason, "spam_honeypot");
    assert.equal(stored?.attempts, 0);

    await server.close();
    await sink.close();
  });

  it("keeps a failed delivery for retry and never leaks the destination or key", async () => {
    const sink = await startHookSink(500);
    const config = contactConfig(sink.baseUrl);
    const server = await startTestServer({ contact: config });

    const result = await api<{ submission: SubmissionDto }>(server.baseUrl, "POST", "/api/contact", {
      body: { ...VALID_BODY, email: "ada@example.com" },
    });
    assert.equal(result.status, 202, "a webhook outage never fails the request");
    assert.equal(result.body.submission.delivery, "queued");

    const stored = server.repo.contactSubmissionById(result.body.submission.id);
    assert.ok(stored);
    assert.equal(stored.status, "failed");
    assert.equal(stored.deliveryReason, "http_500");
    assert.equal(stored.attempts, 1);
    assert.deepEqual(
      server.repo.pendingContactSubmissions().map((row) => row.id),
      [stored.id],
      "the failed row is the retry queue",
    );

    const publicBody = JSON.stringify(result.body);
    for (const secret of [String(config.webhookUrl), WEBHOOK_SECRET, "http_500"]) {
      assert.ok(!publicBody.includes(secret), `the response must not contain ${secret}`);
    }
    assert.deepEqual(
      Object.keys(result.body.submission).sort(),
      ["createdAt", "delivery", "id", "status"],
      "the public view exposes no delivery internals",
    );

    // The operator fixes the endpoint; the same stored row is delivered on retry.
    sink.status = 200;
    const summary = await retryPendingContactDeliveries({
      config,
      repo: server.repo,
      now: () => new Date(),
    });
    assert.deepEqual(summary, { attempted: 1, sent: 1, failed: 0, skipped: 0 });
    assert.equal(sink.requests.length, 2, "the retry was a second real attempt");

    const retried = server.repo.contactSubmissionById(stored.id);
    assert.equal(retried?.status, "sent");
    assert.equal(retried?.attempts, 2);
    assert.equal(retried?.deliveryReason, null);
    assert.equal(server.repo.pendingContactSubmissions().length, 0);

    await server.close();
    await sink.close();
  });

  it("reads the webhook destination from the environment", () => {
    const unset = loadConfig({} as NodeJS.ProcessEnv).contact;
    assert.equal(unset.webhookUrl, null, "delivery is opt-in");
    assert.equal(unset.webhookSecret, null);
    assert.equal(unset.timeoutMs, 8_000);

    const configured = loadConfig({
      CONTACT_WEBHOOK_URL: " https://hooks.example/contact ",
      CONTACT_WEBHOOK_SECRET: "whsec_env",
      CONTACT_WEBHOOK_TIMEOUT_MS: "1500",
    } as NodeJS.ProcessEnv).contact;
    assert.equal(configured.webhookUrl, "https://hooks.example/contact");
    assert.equal(configured.webhookSecret, "whsec_env");
    assert.equal(configured.timeoutMs, 1500);
  });
});
