/**
 * Avatars Wave 5: connector event-triggered routines.
 *
 * Fixture-driven (no network): create a webhook routine bound to an Avatar,
 * subscribe it to a connector provider, deliver signed provider webhook
 * payloads, and verify normalization, signature checks, subscription filter,
 * idempotent dedupe, run journal evidence, secret encryption at rest and RBAC.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { api, startTestServer, type TestServer } from "./support.ts";
import { addMemberOrFail, createWorkspace, registerUser, type AuthSession } from "./auth-helpers.ts";
import { PROVIDER_EVENT_ADAPTERS } from "../../integrations/src/events.mjs";
import { sha256Hex } from "../src/lib/crypto.ts";

const WEBHOOKS = JSON.parse(
  readFileSync(
    join(import.meta.dirname, "..", "..", "integrations", "test", "fixtures", "connectors", "webhooks.json"),
    "utf8",
  ),
) as Record<string, Record<string, WebhookFixture>>;

interface WebhookFixture {
  secret: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
  expected: { type: string; dedupeKey: string; resourceId: string };
}

interface AvatarDto {
  id: string;
  name: string;
  workspaceId: string;
}

interface AutomationDto {
  id: string;
  workspaceId: string;
  triggerType: string;
  avatarId: string | null;
}

interface EventTriggerDto {
  id: string;
  automationId: string;
  workspaceId: string;
  provider: string;
  eventTypes: string[];
  enabled: boolean;
  signingSecret?: string;
  signingSecretCiphertext?: string;
  signingSecretHash?: string;
}

interface RunDto {
  id: string;
  automationId: string;
  status: string;
  trigger: string;
}

interface Fixture {
  server: TestServer;
  owner: AuthSession;
  workspaceId: string;
}

async function fixture(): Promise<Fixture> {
  const server = await startTestServer();
  const owner = await registerUser(server, "owner@example.com");
  const workspace = await createWorkspace(server, owner, "Connector Routines");
  return { server, owner, workspaceId: workspace.id };
}

async function createAvatar(fx: Fixture): Promise<AvatarDto> {
  const created = await api<{ avatar: AvatarDto }>(
    fx.server.baseUrl,
    "POST",
    `/api/v1/workspaces/${fx.workspaceId}/avatars`,
    {
      body: {
        name: "On-call Engineer",
        role: "engineer",
        instructions: "Triage connector events.",
        model: "stub-model",
      },
      cookie: fx.owner.cookie,
      csrf: fx.owner.csrfToken,
    },
  );
  assert.equal(created.status, 201, JSON.stringify(created.body));
  return created.body.avatar;
}

async function createWebhookRoutine(fx: Fixture, avatarId: string | null, name = "Event routine"): Promise<AutomationDto> {
  const created = await api<{ automation: AutomationDto; hookToken: string }>(
    fx.server.baseUrl,
    "POST",
    `/api/v1/workspaces/${fx.workspaceId}/automations`,
    {
      body: {
        name,
        prompt: "Handle the connector event",
        triggerType: "webhook",
        ...(avatarId ? { avatarId } : {}),
      },
      cookie: fx.owner.cookie,
      csrf: fx.owner.csrfToken,
    },
  );
  assert.equal(created.status, 201, JSON.stringify(created.body));
  return created.body.automation;
}

async function createEventTrigger(
  fx: Fixture,
  automationId: string,
  provider: string,
  eventTypes: string[] = [],
): Promise<{ trigger: EventTriggerDto; signingSecret: string; webhookPath: string }> {
  const created = await api<{ trigger: EventTriggerDto; signingSecret: string; webhookPath: string }>(
    fx.server.baseUrl,
    "POST",
    `/api/v1/workspaces/${fx.workspaceId}/automations/${automationId}/event-triggers`,
    {
      body: { provider, eventTypes },
      cookie: fx.owner.cookie,
      csrf: fx.owner.csrfToken,
    },
  );
  assert.equal(created.status, 201, JSON.stringify(created.body));
  return created.body;
}

function authHeaders(
  providerId: string,
  fixtureData: WebhookFixture,
  rawBody: string,
  signingSecret: string,
): Record<string, string> {
  const headers: Record<string, string> = { ...fixtureData.headers };
  const spec = PROVIDER_EVENT_ADAPTERS[providerId]?.signature;
  assert.ok(spec, `no adapter for ${providerId}`);
  if (spec.kind === "hmac_sha256") {
    const digest = createHmac("sha256", signingSecret).update(rawBody, "utf8").digest("hex");
    headers[spec.header] = `${spec.prefix ?? ""}${digest}`;
  } else {
    headers[spec.header] = `${spec.prefix ?? ""}${signingSecret}`;
  }
  return headers;
}

async function deliver(
  fx: Fixture,
  providerId: string,
  triggerId: string,
  fixtureData: WebhookFixture,
  signingSecret: string,
  opts: { headersOverride?: Record<string, string> } = {},
) {
  const rawBody = JSON.stringify(fixtureData.body);
  const headers = opts.headersOverride ?? authHeaders(providerId, fixtureData, rawBody, signingSecret);
  return api<{
    ok?: boolean;
    status?: string;
    reason?: string;
    eventType?: string;
    event?: { type: string; dedupeKey: string; resource: { id: string } };
    run?: RunDto | null;
    error?: { code: string; message: string };
  }>(
    fx.server.baseUrl,
    "POST",
    `/api/v1/connectors/${providerId}/events/${triggerId}`,
    { body: fixtureData.body, headers },
  );
}

describe("connector event-triggered Avatar routines", () => {
  it("creates, lists, rotates and deletes event triggers without leaking the signing secret", async () => {
    const fx = await fixture();
    try {
      const avatar = await createAvatar(fx);
      const routine = await createWebhookRoutine(fx, avatar.id, "MR reviewer");
      const viewer = await registerUser(fx.server, "viewer@example.com");
      await addMemberOrFail(fx.server, fx.owner, fx.workspaceId, viewer.user.email, "viewer");

      const viewerCreate = await api(
        fx.server.baseUrl,
        "POST",
        `/api/v1/workspaces/${fx.workspaceId}/automations/${routine.id}/event-triggers`,
        { body: { provider: "gitlab" }, cookie: viewer.cookie, csrf: viewer.csrfToken },
      );
      assert.equal(viewerCreate.status, 403);

      const noCsrf = await api(
        fx.server.baseUrl,
        "POST",
        `/api/v1/workspaces/${fx.workspaceId}/automations/${routine.id}/event-triggers`,
        { body: { provider: "gitlab" }, cookie: fx.owner.cookie },
      );
      assert.equal(noCsrf.status, 403);

      const badProvider = await api(
        fx.server.baseUrl,
        "POST",
        `/api/v1/workspaces/${fx.workspaceId}/automations/${routine.id}/event-triggers`,
        { body: { provider: "not-a-provider" }, cookie: fx.owner.cookie, csrf: fx.owner.csrfToken },
      );
      assert.equal(badProvider.status, 400);

      const badEventType = await api(
        fx.server.baseUrl,
        "POST",
        `/api/v1/workspaces/${fx.workspaceId}/automations/${routine.id}/event-triggers`,
        { body: { provider: "gitlab", eventTypes: ["nope"] }, cookie: fx.owner.cookie, csrf: fx.owner.csrfToken },
      );
      assert.equal(badEventType.status, 400);

      const created = await createEventTrigger(fx, routine.id, "gitlab", ["merge_request.opened"]);
      assert.match(created.signingSecret, /^[A-Za-z0-9_-]{20,}$/);
      assert.equal(created.webhookPath, `/api/v1/connectors/gitlab/events/${created.trigger.id}`);
      assert.equal(JSON.stringify(created.trigger).includes(created.signingSecret), false);
      assert.equal("signingSecret" in created.trigger, false);

      const stored = fx.server.repo.db
        .prepare("SELECT * FROM automation_event_triggers WHERE id = ?")
        .get(created.trigger.id) as { signing_secret_ciphertext: string; signing_secret_hash: string };
      assert.equal(stored.signing_secret_ciphertext.includes(created.signingSecret), false);
      assert.match(stored.signing_secret_ciphertext, /^v1\./);
      assert.equal(stored.signing_secret_hash, sha256Hex(created.signingSecret));

      const listed = await api<{ triggers: EventTriggerDto[] }>(
        fx.server.baseUrl,
        "GET",
        `/api/v1/workspaces/${fx.workspaceId}/automations/${routine.id}/event-triggers`,
        { cookie: fx.owner.cookie },
      );
      assert.equal(listed.status, 200);
      assert.equal(listed.body.triggers.length, 1);
      assert.deepEqual(listed.body.triggers[0]?.eventTypes, ["merge_request.opened"]);
      assert.equal(JSON.stringify(listed.body).includes(created.signingSecret), false);

      const duplicate = await api(
        fx.server.baseUrl,
        "POST",
        `/api/v1/workspaces/${fx.workspaceId}/automations/${routine.id}/event-triggers`,
        { body: { provider: "gitlab" }, cookie: fx.owner.cookie, csrf: fx.owner.csrfToken },
      );
      assert.equal(duplicate.status, 409);

      const rotated = await api<{ trigger: EventTriggerDto; signingSecret: string }>(
        fx.server.baseUrl,
        "POST",
        `/api/v1/workspaces/${fx.workspaceId}/automations/${routine.id}/event-triggers/${created.trigger.id}/rotate-secret`,
        { cookie: fx.owner.cookie, csrf: fx.owner.csrfToken },
      );
      assert.equal(rotated.status, 200);
      assert.notEqual(rotated.body.signingSecret, created.signingSecret);
      assert.equal(JSON.stringify(rotated.body.trigger).includes(rotated.body.signingSecret), false);

      const mrFixture = WEBHOOKS.gitlab?.merge_request_opened as WebhookFixture;
      const stale = await deliver(fx, "gitlab", created.trigger.id, mrFixture, created.signingSecret);
      assert.equal(stale.status, 401);

      const freshHeaders = { ...mrFixture.headers, "x-gitlab-token": rotated.body.signingSecret };
      const fresh = await deliver(fx, "gitlab", created.trigger.id, mrFixture, rotated.body.signingSecret, { headersOverride: freshHeaders });
      assert.equal(fresh.status, 202, JSON.stringify(fresh.body));

      const deleted = await api(
        fx.server.baseUrl,
        "DELETE",
        `/api/v1/workspaces/${fx.workspaceId}/automations/${routine.id}/event-triggers/${created.trigger.id}`,
        { cookie: fx.owner.cookie, csrf: fx.owner.csrfToken },
      );
      assert.equal(deleted.status, 204);
      const gone = await api(
        fx.server.baseUrl,
        "POST",
        `/api/v1/connectors/gitlab/events/${created.trigger.id}`,
        { body: mrFixture.body, headers: freshHeaders },
      );
      assert.equal(gone.status, 404);
    } finally {
      await fx.server.close();
    }
  });

  it("maps a GitLab MR-opened event to one bound Avatar routine run, journals it, and dedupes redelivery", async () => {
    const fx = await fixture();
    try {
      const avatar = await createAvatar(fx);
      const routine = await createWebhookRoutine(fx, avatar.id, "MR reviewer");
      const { trigger, signingSecret } = await createEventTrigger(fx, routine.id, "gitlab", ["merge_request.opened"]);
      const mrFixture = WEBHOOKS.gitlab?.merge_request_opened as WebhookFixture;
      const rawBody = JSON.stringify(mrFixture.body);

      const busEvents: Array<{ type: string; payload: unknown }> = [];
      const unsubscribe = fx.server.events.subscribe(fx.workspaceId, (event) => {
        busEvents.push({ type: event.type, payload: event.payload });
      });

      const accepted = await deliver(fx, "gitlab", trigger.id, mrFixture, signingSecret);
      assert.equal(accepted.status, 202, JSON.stringify(accepted.body));
      assert.equal(accepted.body.status, "accepted");
      assert.equal(accepted.body.event?.type, "merge_request.opened");
      assert.equal(accepted.body.event?.dedupeKey, mrFixture.expected.dedupeKey);
      assert.equal(accepted.body.event?.resource.id, mrFixture.expected.resourceId);
      assert.equal(accepted.body.run?.trigger, "webhook");
      assert.equal(accepted.body.run?.automationId, routine.id);
      assert.equal(accepted.body.run?.status, "queued");

      const runId = accepted.body.run?.id as string;
      const events = await api<{ run: RunDto; events: Array<{ kind: string; data: Record<string, unknown> }> }>(
        fx.server.baseUrl,
        "GET",
        `/api/v1/workspaces/${fx.workspaceId}/automation-runs/${runId}/events`,
        { cookie: fx.owner.cookie },
      );
      assert.equal(events.status, 200);
      const received = events.body.events.find((e) => e.kind === "event.received");
      assert.ok(received, "run journal carries the normalized event");
      assert.equal(received?.data.type, "merge_request.opened");
      assert.equal(received?.data.provider, "gitlab");
      assert.equal((received?.data.resource as { id: string }).id, mrFixture.expected.resourceId);
      assert.equal(JSON.stringify(events.body).includes(rawBody), false, "raw webhook body is not stored");
      assert.equal(JSON.stringify(events.body).includes(mrFixture.secret), false);

      const delivery = fx.server.repo.db
        .prepare("SELECT provider_event_id, internal_event_type, automation_run_id FROM automation_event_deliveries WHERE trigger_id = ?")
        .get(trigger.id) as { provider_event_id: string; internal_event_type: string; automation_run_id: string };
      assert.equal(delivery.provider_event_id, mrFixture.expected.dedupeKey);
      assert.equal(delivery.internal_event_type, "merge_request.opened");
      assert.equal(delivery.automation_run_id, runId);

      const busTriggered = busEvents.find((e) => e.type === "automation.event.triggered");
      assert.ok(busTriggered, "event bus notified");
      assert.equal((busTriggered?.payload as { avatarId: string }).avatarId, avatar.id);

      const duplicate = await deliver(fx, "gitlab", trigger.id, mrFixture, signingSecret);
      assert.equal(duplicate.status, 200);
      assert.equal(duplicate.body.status, "duplicate");
      assert.equal(duplicate.body.run, null);
      const runs = await api<{ runs: RunDto[] }>(
        fx.server.baseUrl,
        "GET",
        `/api/v1/workspaces/${fx.workspaceId}/automations/${routine.id}/runs`,
        { cookie: fx.owner.cookie },
      );
      assert.equal(runs.body.runs.length, 1, "redelivery must not queue a second run");

      // Unsubscribed event type is acknowledged but ignored.
      const issueFixture = WEBHOOKS.gitlab?.issue_assigned as WebhookFixture;
      const ignored = await deliver(fx, "gitlab", trigger.id, issueFixture, signingSecret);
      assert.equal(ignored.status, 202);
      assert.equal(ignored.body.status, "ignored");
      assert.equal(ignored.body.reason, "event_not_subscribed");
      const after = await api<{ runs: RunDto[] }>(
        fx.server.baseUrl,
        "GET",
        `/api/v1/workspaces/${fx.workspaceId}/automations/${routine.id}/runs`,
        { cookie: fx.owner.cookie },
      );
      assert.equal(after.body.runs.length, 1);

      const wrongToken = await deliver(fx, "gitlab", trigger.id, mrFixture, signingSecret, { headersOverride: { ...mrFixture.headers, "x-gitlab-token": "wrong" } });
      assert.equal(wrongToken.status, 401);
      const missingToken = await deliver(fx, "gitlab", trigger.id, mrFixture, signingSecret, { headersOverride: {} });
      assert.equal(missingToken.status, 401);
      const wrongProvider = await deliver(fx, "linear", trigger.id, mrFixture, signingSecret);
      assert.equal(wrongProvider.status, 404);
      const unknownTrigger = await deliver(fx, "gitlab", "aevt_missing", mrFixture, signingSecret);
      assert.equal(unknownTrigger.status, 404);
      unsubscribe();
    } finally {
      await fx.server.close();
    }
  });

  it("verifies HMAC signatures and maps every provider fixture to a routine run", async () => {
    const fx = await fixture();
    try {
      const avatar = await createAvatar(fx);
      for (const [providerId, fixtures] of Object.entries(WEBHOOKS)) {
        for (const [name, fixtureData] of Object.entries(fixtures)) {
          const routine = await createWebhookRoutine(fx, avatar.id, `${providerId} ${name}`);
          const { trigger, signingSecret } = await createEventTrigger(fx, routine.id, providerId, [fixtureData.expected.type]);
          const rawBody = JSON.stringify(fixtureData.body);
          const headers = authHeaders(providerId, fixtureData, rawBody, signingSecret);
          const spec = PROVIDER_EVENT_ADAPTERS[providerId]?.signature;

          const bad = await api(
            fx.server.baseUrl,
            "POST",
            `/api/v1/connectors/${providerId}/events/${trigger.id}`,
            {
              body: fixtureData.body,
              headers: spec.kind === "hmac_sha256"
                ? { ...headers, [spec.header]: "sha256=" + "0".repeat(64) }
                : { ...headers, [spec.header]: "wrong-secret" },
            },
          );
          assert.equal(bad.status, 401, `${providerId}.${name} bad signature`);

          const accepted = await api<{
            status: string;
            event: { type: string; dedupeKey: string; resource: { id: string } };
            run: RunDto;
          }>(
            fx.server.baseUrl,
            "POST",
            `/api/v1/connectors/${providerId}/events/${trigger.id}`,
            { body: fixtureData.body, headers },
          );
          assert.equal(accepted.status, 202, `${providerId}.${name}: ${JSON.stringify(accepted.body)}`);
          assert.equal(accepted.body.status, "accepted");
          assert.equal(accepted.body.event.type, fixtureData.expected.type);
          assert.equal(accepted.body.event.dedupeKey, fixtureData.expected.dedupeKey);
          assert.equal(accepted.body.event.resource.id, fixtureData.expected.resourceId);
          assert.equal(accepted.body.run.automationId, routine.id);
        }
      }
    } finally {
      await fx.server.close();
    }
  });

  it("requires a webhook routine, isolates workspaces and ignores disabled routines", async () => {
    const fx = await fixture();
    try {
      const avatar = await createAvatar(fx);
      const interval = await api<{ automation: AutomationDto }>(
        fx.server.baseUrl,
        "POST",
        `/api/v1/workspaces/${fx.workspaceId}/automations`,
        {
          body: { name: "Scheduled", prompt: "x", triggerType: "interval", schedule: "60" },
          cookie: fx.owner.cookie,
          csrf: fx.owner.csrfToken,
        },
      );
      const notWebhook = await api(
        fx.server.baseUrl,
        "POST",
        `/api/v1/workspaces/${fx.workspaceId}/automations/${interval.body.automation.id}/event-triggers`,
        { body: { provider: "gitlab" }, cookie: fx.owner.cookie, csrf: fx.owner.csrfToken },
      );
      assert.equal(notWebhook.status, 400);

      const routine = await createWebhookRoutine(fx, avatar.id, "Disable me");
      const { trigger, signingSecret } = await createEventTrigger(fx, routine.id, "gitlab");
      const outsider = await registerUser(fx.server, "outsider@example.com");
      const other = await createWorkspace(fx.server, outsider, "Other");
      const crossList = await api(
        fx.server.baseUrl,
        "GET",
        `/api/v1/workspaces/${other.id}/automations/${routine.id}/event-triggers`,
        { cookie: outsider.cookie },
      );
      assert.equal(crossList.status, 404);
      const crossDelete = await api(
        fx.server.baseUrl,
        "DELETE",
        `/api/v1/workspaces/${other.id}/automations/${routine.id}/event-triggers/${trigger.id}`,
        { cookie: outsider.cookie, csrf: outsider.csrfToken },
      );
      assert.equal(crossDelete.status, 404);

      await api(
        fx.server.baseUrl,
        "PATCH",
        `/api/v1/workspaces/${fx.workspaceId}/automations/${routine.id}`,
        { body: { enabled: false }, cookie: fx.owner.cookie, csrf: fx.owner.csrfToken },
      );
      const mrFixture = WEBHOOKS.gitlab?.merge_request_opened as WebhookFixture;
      const ignored = await deliver(fx, "gitlab", trigger.id, mrFixture, signingSecret);
      assert.equal(ignored.status, 202);
      assert.equal(ignored.body.status, "ignored");
      assert.equal(ignored.body.reason, "disabled");
      const runs = fx.server.repo.db
        .prepare("SELECT COUNT(*) AS total FROM automation_runs WHERE automation_id = ?")
        .get(routine.id) as { total: number };
      assert.equal(runs.total, 0);
    } finally {
      await fx.server.close();
    }
  });
});
