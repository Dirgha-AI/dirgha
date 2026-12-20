/**
 * Device push-token registry over the real HTTP app with a fake store.
 *
 * Covers registration, idempotent re-register, token refresh, listing,
 * deregistration, validation, workspace authorization and CSRF. Tokens never
 * appear in API responses or in the fake store's public projection.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { createApp } from "../src/app.ts";
import { loadConfig, type AppConfig } from "../src/config.ts";
import { Repository } from "../src/db/repository.ts";
import { EventBus } from "../src/events/bus.ts";
import {
  InMemoryPushTokenStore,
  type PushDeviceRecord,
  type PushTokenStore,
  type RefreshPushTokenInput,
  type RegisterPushDeviceInput,
} from "../src/push/store.ts";
import { createWorkspace, mintTokenOrFail, registerUser, type AuthSession } from "./auth-helpers.ts";
import { api, type TestServer } from "./support.ts";

const TOKEN_A = "fcm_token_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const TOKEN_B = "fcm_token_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

interface FakeStore extends PushTokenStore {
  calls: string[];
  records: Map<string, PushDeviceRecord>;
}

function createFakeStore(): FakeStore {
  const inner = new InMemoryPushTokenStore();
  const calls: string[] = [];
  const records = new Map<string, PushDeviceRecord>();
  const store: FakeStore = {
    calls,
    records,
    register(input: RegisterPushDeviceInput) {
      calls.push("register");
      const result = inner.register(input);
      records.set(`${input.workspaceId}:${input.deviceId}`, result.device);
      return result;
    },
    refresh(input: RefreshPushTokenInput) {
      calls.push("refresh");
      const result = inner.refresh(input);
      if (result) records.set(`${input.workspaceId}:${input.deviceId}`, result);
      return result;
    },
    revoke(workspaceId, userId, deviceId, now) {
      calls.push("revoke");
      return inner.revoke(workspaceId, userId, deviceId, now);
    },
    listForUser(workspaceId, userId) {
      calls.push("listForUser");
      return inner.listForUser(workspaceId, userId);
    },
    findActive(workspaceId, userId, deviceId) {
      return inner.findActive(workspaceId, userId, deviceId);
    },
    listActiveForWorkspace(workspaceId) {
      return inner.listActiveForWorkspace(workspaceId);
    },
  };
  return store;
}

async function startServerWithStore(store: PushTokenStore): Promise<TestServer> {
  const dir = mkdtempSync(join(tmpdir(), "dirgha-push-test-"));
  const config: AppConfig = {
    ...loadConfig({
      DIRGHA_MASTER_KEY: "test-master-key-not-a-secret-0123456789abcdef",
    } as NodeJS.ProcessEnv),
    dbPath: join(dir, "test.sqlite"),
    secureCookies: false,
  };
  const repo = new Repository(config.dbPath);
  const events = new EventBus();
  const app = createApp({ config, repo, events, pushTokens: store });
  const server: Server = createServer((req, res) => {
    void app.handle(req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    repo,
    config,
    events,
    async close() {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      repo.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

interface Fixture {
  owner: AuthSession;
  token: string;
  workspaceId: string;
}

let server: TestServer;
let store: FakeStore;

before(async () => {
  store = createFakeStore();
  server = await startServerWithStore(store);
});

after(async () => {
  await server.close();
});

async function fixture(label: string): Promise<Fixture> {
  const owner = await registerUser(server, `${label}@example.com`);
  const workspace = await createWorkspace(server, owner, `Push ${label}`);
  const { token } = await mintTokenOrFail(server, owner, workspace.id, `${label}-cli`, "viewer");
  return { owner, token, workspaceId: workspace.id };
}

function refreshPath(deviceId: string): string {
  return `/api/v1/push/devices/${deviceId}/refresh`;
}

function deletePath(deviceId: string, workspaceId: string): string {
  return `/api/v1/push/devices/${deviceId}?workspaceId=${workspaceId}`;
}

test("register, list, refresh, deregister lifecycle with fake store and no token leakage", async () => {
  const fx = await fixture("lifecycle");
  store.calls.length = 0;

  const registered = await api<{ device: Record<string, unknown> }>(
    server.baseUrl,
    "POST",
    "/api/v1/push/devices",
    {
      token: fx.token,
      body: {
        workspaceId: fx.workspaceId,
        deviceId: "pixel-8",
        platform: "android",
        token: TOKEN_A,
        appVersion: "2.0.4",
      },
    },
  );
  assert.equal(registered.status, 201, JSON.stringify(registered.body));
  assert.equal(registered.body.device.deviceId, "pixel-8");
  assert.equal(registered.body.device.platform, "android");
  assert.equal("token" in registered.body.device, false);
  assert.equal(JSON.stringify(registered.body).includes(TOKEN_A), false);
  assert.equal(store.calls.includes("register"), true);
  assert.equal(store.records.get(`${fx.workspaceId}:pixel-8`)?.token, TOKEN_A);

  const listed = await api<{ devices: Array<Record<string, unknown>> }>(
    server.baseUrl,
    "GET",
    `/api/v1/push/devices?workspaceId=${fx.workspaceId}`,
    { token: fx.token },
  );
  assert.equal(listed.status, 200, JSON.stringify(listed.body));
  assert.equal(listed.body.devices.length, 1);
  assert.equal(JSON.stringify(listed.body).includes(TOKEN_A), false);

  const reregistered = await api<{ device: Record<string, unknown> }>(
    server.baseUrl,
    "POST",
    "/api/v1/push/devices",
    {
      token: fx.token,
      body: {
        workspaceId: fx.workspaceId,
        deviceId: "pixel-8",
        platform: "android",
        token: TOKEN_B,
        appVersion: "2.0.5",
      },
    },
  );
  assert.equal(reregistered.status, 200, JSON.stringify(reregistered.body));
  assert.equal(store.records.get(`${fx.workspaceId}:pixel-8`)?.token, TOKEN_B);
  assert.equal(reregistered.body.device.appVersion, "2.0.5");

  const refreshed = await api<{ device: Record<string, unknown> }>(
    server.baseUrl,
    "POST",
    refreshPath("pixel-8"),
    {
      token: fx.token,
      body: { workspaceId: fx.workspaceId, token: TOKEN_A },
    },
  );
  assert.equal(refreshed.status, 200, JSON.stringify(refreshed.body));
  assert.equal(store.calls.includes("refresh"), true);
  assert.equal(store.records.get(`${fx.workspaceId}:pixel-8`)?.token, TOKEN_A);
  assert.equal(JSON.stringify(refreshed.body).includes(TOKEN_A), false);

  const removed = await api(server.baseUrl, "DELETE", deletePath("pixel-8", fx.workspaceId), {
    token: fx.token,
  });
  assert.equal(removed.status, 204);
  assert.equal(store.calls.includes("revoke"), true);

  const afterRemove = await api<{ devices: unknown[] }>(
    server.baseUrl,
    "GET",
    `/api/v1/push/devices?workspaceId=${fx.workspaceId}`,
    { token: fx.token },
  );
  assert.equal(afterRemove.status, 200);
  assert.deepEqual(afterRemove.body.devices, []);

  const refreshGone = await api(server.baseUrl, "POST", refreshPath("pixel-8"), {
    token: fx.token,
    body: { workspaceId: fx.workspaceId, token: TOKEN_B },
  });
  assert.equal(refreshGone.status, 404);
  const removeAgain = await api(server.baseUrl, "DELETE", deletePath("pixel-8", fx.workspaceId), {
    token: fx.token,
  });
  assert.equal(removeAgain.status, 404);
});

test("validation rejects bad tokens, platforms, device ids, missing workspace and unknown refresh", async () => {
  const fx = await fixture("validation");

  const badToken = await api(server.baseUrl, "POST", "/api/v1/push/devices", {
    token: fx.token,
    body: {
      workspaceId: fx.workspaceId,
      deviceId: "dev-1",
      platform: "android",
      token: "too-short",
    },
  });
  assert.equal(badToken.status, 400);

  const badPlatform = await api(server.baseUrl, "POST", "/api/v1/push/devices", {
    token: fx.token,
    body: {
      workspaceId: fx.workspaceId,
      deviceId: "dev-1",
      platform: "web",
      token: TOKEN_A,
    },
  });
  assert.equal(badPlatform.status, 400);

  const badDevice = await api(server.baseUrl, "POST", "/api/v1/push/devices", {
    token: fx.token,
    body: {
      workspaceId: fx.workspaceId,
      deviceId: "../escape",
      platform: "android",
      token: TOKEN_A,
    },
  });
  assert.equal(badDevice.status, 400);

  const badRefresh = await api(server.baseUrl, "POST", refreshPath("dev-unknown"), {
    token: fx.token,
    body: { workspaceId: fx.workspaceId, token: TOKEN_A },
  });
  assert.equal(badRefresh.status, 404);

  const badRefreshToken = await api(server.baseUrl, "POST", refreshPath("dev-unknown"), {
    token: fx.token,
    body: { workspaceId: fx.workspaceId, token: "x" },
  });
  assert.equal(badRefreshToken.status, 400);

  const missingAuth = await api(server.baseUrl, "GET", `/api/v1/push/devices?workspaceId=${fx.workspaceId}`);
  assert.equal(missingAuth.status, 401);

  const missingWorkspace = await api(server.baseUrl, "GET", "/api/v1/push/devices", {
    token: fx.token,
  });
  assert.equal(missingWorkspace.status, 400);
});

test("workspace authorization and CSRF guard mutations", async () => {
  const fx = await fixture("auth");
  const other = await fixture("other");

  const wrongWorkspace = await api(server.baseUrl, "POST", "/api/v1/push/devices", {
    token: other.token,
    body: {
      workspaceId: fx.workspaceId,
      deviceId: "dev-1",
      platform: "android",
      token: TOKEN_A,
    },
  });
  assert.equal(wrongWorkspace.status, 403);

  const noCsrf = await api(server.baseUrl, "POST", "/api/v1/push/devices", {
    cookie: fx.owner.cookie,
    body: {
      workspaceId: fx.workspaceId,
      deviceId: "dev-2",
      platform: "android",
      token: TOKEN_A,
    },
  });
  assert.equal(noCsrf.status, 403);

  const withCsrf = await api<{ device: Record<string, unknown> }>(
    server.baseUrl,
    "POST",
    "/api/v1/push/devices",
    {
      cookie: fx.owner.cookie,
      csrf: fx.owner.csrfToken,
      body: {
        workspaceId: fx.workspaceId,
        deviceId: "dev-2",
        platform: "ios",
        token: TOKEN_B,
      },
    },
  );
  assert.equal(withCsrf.status, 201, JSON.stringify(withCsrf.body));
  assert.equal(withCsrf.body.device.platform, "ios");
});
