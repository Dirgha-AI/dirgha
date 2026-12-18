/**
 * Email signup consent loop: double opt-in, interests, preference management
 * and one-link unsubscribe. The provider is a local HTTP server, so sends are
 * real requests and never touch the live network.
 */

import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { loadConfig } from "../src/config.ts";
import { MIGRATIONS } from "../src/db/schema.ts";
import { Repository } from "../src/db/repository.ts";
import { DEFAULT_INTERESTS } from "../src/leads/routes.ts";
import { api, startTestServer, type TestServer } from "./support.ts";

const WEB_BASE = "https://web.example.test";

interface MailRequest {
  raw: string;
  body: Record<string, unknown>;
}

interface MailSink {
  baseUrl: string;
  requests: MailRequest[];
  close(): Promise<void>;
}

async function startMailSink(): Promise<MailSink> {
  const sink: MailSink = { baseUrl: "", requests: [], async close() {} };
  const server: Server = createServer((req, res) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      const text = Buffer.concat(chunks).toString("utf8");
      const body = text.length > 0 ? (JSON.parse(text) as Record<string, unknown>) : {};
      sink.requests.push({ raw: text, body });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "re_stub_consent" }));
    })();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  sink.baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  sink.close = async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  };
  return sink;
}

async function startConsentServer(sink: MailSink | null): Promise<TestServer> {
  return startTestServer({
    resend: {
      apiKey: sink ? "re_test_key" : null,
      apiBase: sink ? sink.baseUrl : "http://127.0.0.1:9",
      from: "Dirgha <hello@dirgha.ai>",
      notifyTo: null,
    },
    leads: { webBaseUrl: WEB_BASE },
  });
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

interface PreferencesDto {
  email: string;
  source: string;
  interests: string[];
  status: "pending" | "confirmed" | "unsubscribed";
  confirmedAt: string | null;
  unsubscribedAt: string | null;
}

interface ApiErrorBody {
  error: { code: string; message: string };
}

async function submit(
  server: TestServer,
  email: string,
  source: string,
  interests?: unknown,
): Promise<{ status: number; body: { lead: LeadDto; duplicate: boolean } }> {
  const body: Record<string, unknown> = { email, source };
  if (interests !== undefined) body.interests = interests;
  return api<{ lead: LeadDto; duplicate: boolean }>(server.baseUrl, "POST", "/api/v1/leads", { body });
}

function tokenFromLastRequest(sink: MailSink): string {
  const last = sink.requests[sink.requests.length - 1];
  assert.ok(last, "a mail request was sent");
  const match = /\/subscribe\/confirm\?token=([0-9a-f]{64})/.exec(String(last.body.text));
  assert.ok(match, "the confirmation email carries a confirm link");
  return match[1] as string;
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

describe("lead consent loop", () => {
  it("defaults new leads to pending with the default interests and stores custom interests", async () => {
    const server = await startConsentServer(null);
    try {
      const first = await submit(server, "ada@example.com", "console");
      assert.equal(first.status, 201, JSON.stringify(first.body));
      assert.equal(first.body.lead.status, "pending");
      assert.deepEqual(first.body.lead.interests, DEFAULT_INTERESTS);
      assert.equal(first.body.lead.confirmedAt, null);

      const second = await submit(server, "grace@example.com", "docs", ["partnerships", "security"]);
      assert.equal(second.status, 201, JSON.stringify(second.body));
      assert.deepEqual(second.body.lead.interests, ["security", "partnerships"], "stored in stable order");
    } finally {
      await server.close();
    }
  });

  it("rejects invalid interests: unknown, empty, duplicate, non-array and bad types", async () => {
    const server = await startConsentServer(null);
    try {
      const invalid: unknown[] = [
        ["bogus"],
        [],
        ["security", "security"],
        "security",
        null,
        [42],
        ["security", "releases", "contributing", "roadmap", "partnerships", "security"],
      ];
      for (const interests of invalid) {
        const result = await submit(server, "ada@example.com", "console", interests);
        assert.equal(result.status, 400, `expected 400 for ${JSON.stringify(interests)}`);
      }
      assert.equal(server.repo.countLeads(), 0);
    } finally {
      await server.close();
    }
  });

  it("sends both links with the token, List-Unsubscribe, and never leaks the token or hash", async () => {
    const sink = await startMailSink();
    const server = await startConsentServer(sink);
    try {
      const result = await submit(server, "ada@example.com", "console", ["releases", "roadmap"]);
      assert.equal(result.status, 201, JSON.stringify(result.body));
      assert.equal(result.body.lead.confirmation, "sent");
      assert.equal(sink.requests.length, 1);

      const mail = sink.requests[0] as MailRequest;
      assert.equal(mail.body.subject, "Confirm your Dirgha updates");
      assert.deepEqual(mail.body.to, ["ada@example.com"]);
      assert.equal(mail.body.from, "Dirgha <hello@dirgha.ai>");
      const text = String(mail.body.text);
      const confirmMatch = new RegExp(`${WEB_BASE}/subscribe/confirm\\?token=([0-9a-f]{64})`).exec(text);
      const manageMatch = new RegExp(`${WEB_BASE}/subscribe/manage\\?token=([0-9a-f]{64})`).exec(text);
      assert.ok(confirmMatch, "confirm link present");
      assert.ok(manageMatch, "manage link present");
      const token = confirmMatch[1] as string;
      assert.equal(manageMatch[1], token);
      assert.match(text, /Major releases/);
      assert.match(text, /Roadmap and pilots/);
      assert.match(text, /Nothing else is sent unless you confirm/);
      assert.match(text, /If you did not request this, ignore this email\./);
      assert.deepEqual(mail.body.headers, {
        "List-Unsubscribe": `<${WEB_BASE}/subscribe/manage?token=${token}>`,
      });

      const responseText = JSON.stringify(result.body);
      assert.ok(!responseText.includes(token), "the plaintext token is not in the API response");
      assert.ok(!responseText.includes(sha256Hex(token)), "the token hash is not in the API response");

      const prefs = await api<{ preferences: PreferencesDto }>(
        server.baseUrl,
        "GET",
        `/api/v1/leads/preferences?token=${token}`,
      );
      assert.equal(prefs.status, 200, JSON.stringify(prefs.body));
      const prefsText = JSON.stringify(prefs.body);
      assert.ok(!prefsText.includes(token), "the token is not in the preferences response");
      assert.ok(!prefsText.includes(sha256Hex(token)), "the hash is not in the preferences response");
    } finally {
      await server.close();
      await sink.close();
    }
  });

  it("confirms a valid token idempotently and rejects malformed, unknown and expired tokens", async () => {
    const sink = await startMailSink();
    const server = await startConsentServer(sink);
    try {
      const created = await submit(server, "ada@example.com", "console");
      const token = tokenFromLastRequest(sink);

      const malformed = await api<ApiErrorBody>(server.baseUrl, "POST", "/api/v1/leads/confirm", {
        body: { token: "not-a-token" },
      });
      assert.equal(malformed.status, 400);
      assert.equal(malformed.body.error.code, "invalid_token");
      assert.equal(malformed.body.error.message, "This link is invalid or has expired");

      const unknown = await api<ApiErrorBody>(server.baseUrl, "POST", "/api/v1/leads/confirm", {
        body: { token: "a".repeat(64) },
      });
      assert.equal(unknown.status, 400);
      assert.equal(unknown.body.error.code, "invalid_token");

      const confirmed = await api<{ lead: Record<string, unknown> }>(
        server.baseUrl,
        "POST",
        "/api/v1/leads/confirm",
        { body: { token } },
      );
      assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body));
      assert.equal(confirmed.body.lead.email, "ada@example.com");
      assert.equal(confirmed.body.lead.source, "console");
      assert.deepEqual(confirmed.body.lead.interests, ["security", "releases"]);
      assert.equal(confirmed.body.lead.status, "confirmed");
      assert.ok(Date.parse(String(confirmed.body.lead.confirmedAt)) > 0);
      assert.ok(!("confirmTokenHash" in confirmed.body.lead));

      const again = await api<{ lead: Record<string, unknown> }>(
        server.baseUrl,
        "POST",
        "/api/v1/leads/confirm",
        { body: { token } },
      );
      assert.equal(again.status, 200);
      assert.equal(again.body.lead.confirmedAt, confirmed.body.lead.confirmedAt, "idempotent confirm");
      assert.equal(server.repo.leadByEmailAndSource("ada@example.com", "console")?.status, "confirmed");

      // A second lead whose pending token has expired cannot confirm.
      const other = await submit(server, "grace@example.com", "docs");
      assert.equal(other.status, 201);
      const expiredToken = tokenFromLastRequest(sink);
      server.repo.db
        .prepare("UPDATE leads SET token_expires_at = ? WHERE email = ?")
        .run(new Date(Date.now() - 1_000).toISOString(), "grace@example.com");
      const expired = await api<ApiErrorBody>(server.baseUrl, "POST", "/api/v1/leads/confirm", {
        body: { token: expiredToken },
      });
      assert.equal(expired.status, 400);
      assert.equal(expired.body.error.code, "invalid_token");
      assert.equal(server.repo.leadByEmailAndSource("grace@example.com", "docs")?.status, "pending");
    } finally {
      await server.close();
      await sink.close();
    }
  });

  it("duplicate pending submit rotates the token and resends; duplicate confirmed updates interests without sending", async () => {
    const sink = await startMailSink();
    const server = await startConsentServer(sink);
    try {
      const first = await submit(server, "ada@example.com", "console");
      assert.equal(first.status, 201);
      const tokenOne = tokenFromLastRequest(sink);
      assert.equal(sink.requests.length, 1);

      const duplicate = await submit(server, "ada@example.com", "console", ["contributing"]);
      assert.equal(duplicate.status, 200);
      assert.equal(duplicate.body.duplicate, true);
      assert.deepEqual(duplicate.body.lead.interests, ["contributing"]);
      assert.equal(duplicate.body.lead.status, "pending");
      assert.equal(sink.requests.length, 2, "the confirmation was re-sent");
      const tokenTwo = tokenFromLastRequest(sink);
      assert.notEqual(tokenTwo, tokenOne, "the token was rotated");
      const stored = server.repo.leadByEmailAndSource("ada@example.com", "console");
      assert.notEqual(stored?.confirmTokenHash, sha256Hex(tokenOne));

      const oldToken = await api<ApiErrorBody>(server.baseUrl, "POST", "/api/v1/leads/confirm", {
        body: { token: tokenOne },
      });
      assert.equal(oldToken.status, 400);
      assert.equal(oldToken.body.error.code, "invalid_token");

      const confirmed = await api(server.baseUrl, "POST", "/api/v1/leads/confirm", {
        body: { token: tokenTwo },
      });
      assert.equal(confirmed.status, 200);
      assert.equal(sink.requests.length, 2);

      const afterConfirm = await submit(server, "ada@example.com", "console", ["partnerships", "releases"]);
      assert.equal(afterConfirm.status, 200);
      assert.equal(afterConfirm.body.duplicate, true);
      assert.equal(afterConfirm.body.lead.status, "confirmed");
      assert.deepEqual(afterConfirm.body.lead.interests, ["releases", "partnerships"]);
      assert.equal(sink.requests.length, 2, "a confirmed duplicate sends no email");
    } finally {
      await server.close();
      await sink.close();
    }
  });

  it("reads masked preferences, updates interests, and refuses PATCH after unsubscribe", async () => {
    const sink = await startMailSink();
    const server = await startConsentServer(sink);
    try {
      await submit(server, "ada@example.com", "console", ["security"]);
      const token = tokenFromLastRequest(sink);

      const read = await api<{ preferences: PreferencesDto }>(
        server.baseUrl,
        "GET",
        `/api/v1/leads/preferences?token=${token}`,
      );
      assert.equal(read.status, 200, JSON.stringify(read.body));
      assert.equal(read.body.preferences.email, "a***@example.com");
      assert.equal(read.body.preferences.source, "console");
      assert.deepEqual(read.body.preferences.interests, ["security"]);
      assert.equal(read.body.preferences.status, "pending");
      assert.equal(read.body.preferences.confirmedAt, null);
      assert.equal(read.body.preferences.unsubscribedAt, null);

      const patched = await api<{ preferences: PreferencesDto }>(
        server.baseUrl,
        "PATCH",
        "/api/v1/leads/preferences",
        { body: { token, interests: ["roadmap", "security"] } },
      );
      assert.equal(patched.status, 200, JSON.stringify(patched.body));
      assert.deepEqual(patched.body.preferences.interests, ["security", "roadmap"]);
      assert.equal(patched.body.preferences.email, "a***@example.com");

      const invalidPatch = await api<ApiErrorBody>(server.baseUrl, "PATCH", "/api/v1/leads/preferences", {
        body: { token, interests: [] },
      });
      assert.equal(invalidPatch.status, 400);

      const unknown = await api<ApiErrorBody>(server.baseUrl, "GET", "/api/v1/leads/preferences?token=zzzz");
      assert.equal(unknown.status, 400);
      assert.equal(unknown.body.error.code, "invalid_token");

      const unsub = await api<{ lead: Record<string, unknown> }>(
        server.baseUrl,
        "POST",
        "/api/v1/leads/unsubscribe",
        { body: { token } },
      );
      assert.equal(unsub.status, 200);
      assert.equal(unsub.body.lead.status, "unsubscribed");
      assert.equal(unsub.body.lead.email, "a***@example.com");

      const blocked = await api<ApiErrorBody>(server.baseUrl, "PATCH", "/api/v1/leads/preferences", {
        body: { token, interests: ["partnerships"] },
      });
      assert.equal(blocked.status, 409);
      assert.equal(blocked.body.error.code, "unsubscribed");
      assert.equal(blocked.body.error.message, "This subscription is unsubscribed. Sign up again to resubscribe.");
    } finally {
      await server.close();
      await sink.close();
    }
  });

  it("unsubscribes idempotently, works after pending expiry, and keeps the row", async () => {
    const sink = await startMailSink();
    const server = await startConsentServer(sink);
    try {
      await submit(server, "ada@example.com", "console");
      const token = tokenFromLastRequest(sink);
      server.repo.db
        .prepare("UPDATE leads SET token_expires_at = ? WHERE email = ?")
        .run(new Date(Date.now() - 1_000).toISOString(), "ada@example.com");

      const first = await api<{ lead: Record<string, unknown> }>(
        server.baseUrl,
        "POST",
        "/api/v1/leads/unsubscribe",
        { body: { token } },
      );
      assert.equal(first.status, 200, JSON.stringify(first.body));
      assert.equal(first.body.lead.status, "unsubscribed");
      assert.equal(first.body.lead.email, "a***@example.com");
      assert.equal(first.body.lead.source, "console");
      assert.deepEqual(first.body.lead.interests, ["security", "releases"]);
      const firstAt = first.body.lead.unsubscribedAt;
      assert.ok(typeof firstAt === "string" && firstAt.length > 0);

      const second = await api<{ lead: Record<string, unknown> }>(
        server.baseUrl,
        "POST",
        "/api/v1/leads/unsubscribe",
        { body: { token } },
      );
      assert.equal(second.status, 200);
      assert.equal(second.body.lead.status, "unsubscribed");
      assert.equal(second.body.lead.unsubscribedAt, firstAt, "the original timestamp is kept");

      assert.equal(server.repo.countLeads(), 1, "unsubscribe keeps the row as suppression evidence");
      assert.equal(server.repo.leadByEmailAndSource("ada@example.com", "console")?.status, "unsubscribed");

      const unknown = await api<ApiErrorBody>(server.baseUrl, "POST", "/api/v1/leads/unsubscribe", {
        body: { token: "b".repeat(64) },
      });
      assert.equal(unknown.status, 400);
      assert.equal(unknown.body.error.code, "invalid_token");

      // Unsubscribed rows cannot be confirmed again; they must sign up anew.
      const confirmUnsub = await api<ApiErrorBody>(server.baseUrl, "POST", "/api/v1/leads/confirm", {
        body: { token },
      });
      assert.equal(confirmUnsub.status, 400);
      assert.equal(confirmUnsub.body.error.code, "invalid_token");
    } finally {
      await server.close();
      await sink.close();
    }
  });

  it("isolates tokens per row and rate-limits the shared token endpoints", async () => {
    const sink = await startMailSink();
    const server = await startConsentServer(sink);
    try {
      await submit(server, "ada@example.com", "console");
      const adaToken = tokenFromLastRequest(sink);
      await submit(server, "grace@example.com", "docs");
      const graceToken = tokenFromLastRequest(sink);

      const wrong = await api<ApiErrorBody>(server.baseUrl, "POST", "/api/v1/leads/confirm", {
        body: { token: "c".repeat(64) },
      });
      assert.equal(wrong.status, 400);
      assert.equal(server.repo.leadByEmailAndSource("grace@example.com", "docs")?.status, "pending");

      const confirmed = await api<{ lead: Record<string, unknown> }>(
        server.baseUrl,
        "POST",
        "/api/v1/leads/confirm",
        { body: { token: adaToken } },
      );
      assert.equal(confirmed.status, 200);
      assert.equal(confirmed.body.lead.email, "ada@example.com");
      assert.equal(server.repo.leadByEmailAndSource("grace@example.com", "docs")?.status, "pending");
      assert.notEqual(adaToken, graceToken);
    } finally {
      await server.close();
      await sink.close();
    }

    const limited = await startConsentServer(null);
    try {
      const statuses: number[] = [];
      for (let index = 0; index < 31; index += 1) {
        const result = await api(limited.baseUrl, "POST", "/api/v1/leads/confirm", {
          body: { token: "not-a-token" },
        });
        statuses.push(result.status);
      }
      assert.deepEqual(statuses.slice(0, 30), Array.from({ length: 30 }, () => 400));
      assert.equal(statuses[30], 429, `expected the 31st token attempt to be limited, got ${statuses[30]}`);
    } finally {
      await limited.close();
    }
  });

  it("migrates existing rows to pending with the default interests", () => {
    const dir = mkdtempSync(join(tmpdir(), "leads-consent-migration-"));
    const dbPath = join(dir, "legacy.sqlite");
    try {
      const legacy = new DatabaseSync(dbPath);
      try {
        legacy.exec("BEGIN");
        for (const migration of MIGRATIONS.slice(0, -1)) legacy.exec(migration);
        legacy.exec(`PRAGMA user_version = ${MIGRATIONS.length - 1}`);
        legacy
          .prepare(
            `INSERT INTO leads (id, email, source, created_at, confirmation, confirmation_reason)
             VALUES ('lead_legacy', 'ada@example.com', 'console', '2026-01-01T00:00:00.000Z', 'sent', NULL)`,
          )
          .run();
        legacy.exec("COMMIT");
      } finally {
        legacy.close();
      }

      const repo = new Repository(dbPath);
      try {
        const lead = repo.leadByEmailAndSource("ada@example.com", "console");
        assert.ok(lead);
        assert.equal(lead.status, "pending");
        assert.deepEqual(lead.interests, ["security", "releases"]);
        assert.equal(lead.confirmTokenHash, null);
        assert.equal(lead.tokenExpiresAt, null);
        assert.equal(lead.confirmedAt, null);
        assert.equal(lead.unsubscribedAt, null);
      } finally {
        repo.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reads DIRGHA_WEB_BASE_URL from config with a default and strips trailing slashes", () => {
    assert.equal(loadConfig({} as NodeJS.ProcessEnv).leads.webBaseUrl, "https://dirgha.ai");
    assert.equal(
      loadConfig({ DIRGHA_WEB_BASE_URL: "https://staging.dirgha.ai///" } as NodeJS.ProcessEnv).leads.webBaseUrl,
      "https://staging.dirgha.ai",
    );
  });
});
