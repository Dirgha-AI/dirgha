/**
 * Public deployment discovery (`/.well-known/dirgha.json`, `/api/v1/discovery`).
 *
 * A fixed, cloneable contract for integrators: the same deterministic body with
 * or without a session, capability booleans derived from the live config and
 * route table, and never a secret, tenant value or absolute host. The third
 * case runs against a repository that throws on any database read, proving the
 * handler is database-free like the OpenAPI route.
 */

import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { loadConfig } from "../src/config.ts";
import type { Repository } from "../src/db/repository.ts";
import { createApp } from "../src/app.ts";
import { API_INFO_VERSION } from "../src/http/openapi.ts";
import { SERVICE } from "../src/health/routes.ts";
import { scimConfig } from "../src/auth/scim.ts";
import { api, startTestServer } from "./support.ts";

const DISCOVERY_KEYS = ["api", "auth", "features", "links", "product", "schema", "version"];

interface DiscoveryBody {
  schema: string;
  product: string;
  version: string;
  api: { base: string; openapi: string };
  auth: { oidc: boolean; scim: boolean; device: boolean; token: boolean };
  features: { billing: boolean; evidence: boolean; desktopEvidence: boolean };
  links: { health: string; docs: string };
}

describe("discovery", () => {
  it("serves the fixed shape at the well-known path and the namespaced alias, without a session", async () => {
    const server = await startTestServer({
      masterKey: "master-key-value-that-must-not-leak",
      resend: { apiKey: "re_secret_key", apiBase: "http://127.0.0.1:9", from: "x", notifyTo: null },
      contact: {
        webhookUrl: "http://127.0.0.1:9/hooks/secret-hook-token",
        webhookSecret: "whsec_secret_value",
        timeoutMs: 1000,
      },
    });

    const result = await api<DiscoveryBody>(server.baseUrl, "GET", "/.well-known/dirgha.json");
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.equal(result.body.schema, "dirgha.discovery.v1");
    assert.equal(result.body.product, "dirgha-control-plane");
    assert.equal(result.body.product, SERVICE);
    assert.equal(result.body.version, API_INFO_VERSION);
    assert.equal(result.body.version, "2.1.15");
    assert.deepEqual(result.body.api, { base: "/api/v1", openapi: "/api/v1/openapi.json" });
    assert.deepEqual(result.body.links, { health: "/api/v1/health", docs: "/docs" });
    assert.deepEqual(Object.keys(result.body).sort(), DISCOVERY_KEYS);

    // Default deployment: no OIDC credentials, no billing credentials, no SCIM
    // env, so those three are honestly false while the always-registered
    // capabilities are true.
    assert.deepEqual(result.body.auth, {
      oidc: false,
      scim: scimConfig() !== null,
      device: false,
      token: true,
    });
    assert.deepEqual(result.body.features, { billing: false, evidence: true, desktopEvidence: true });

    // The alias serves the same document, byte for byte.
    const alias = await api<DiscoveryBody>(server.baseUrl, "GET", "/api/v1/discovery");
    assert.equal(alias.status, 200, JSON.stringify(alias.body));
    assert.deepEqual(alias.body, result.body);
    assert.equal(JSON.stringify(alias.body), JSON.stringify(result.body));

    // Determinism: a second fetch reproduces the same serialised bytes.
    const again = await api<DiscoveryBody>(server.baseUrl, "GET", "/.well-known/dirgha.json");
    assert.equal(JSON.stringify(again.body), JSON.stringify(result.body));

    // No secret or tenant data: configured values and the database path must
    // not appear anywhere in the body.
    const serialized = JSON.stringify(result.body);
    for (const secret of [
      "master-key-value-that-must-not-leak",
      "re_secret_key",
      "secret-hook-token",
      "whsec_secret_value",
      server.config.dbPath,
      server.config.masterKey ?? "missing-master-key",
    ]) {
      assert.ok(!serialized.includes(secret), `discovery must not echo ${secret}`);
    }

    await server.close();
  });

  it("derives oidc and billing flags from the deployment config", async () => {
    const defaults = loadConfig({} as NodeJS.ProcessEnv);
    const server = await startTestServer({
      oidc: {
        ...defaults.oidc,
        issuerUrl: "https://idp.example.test",
        clientId: "discovery-test-client",
        clientSecret: "discovery-test-secret",
      },
      billing: { ...defaults.billing, stripeSecretKey: "sk_test_discovery_fake" },
    });

    const result = await api<DiscoveryBody>(server.baseUrl, "GET", "/.well-known/dirgha.json");
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.equal(result.body.auth.oidc, true);
    assert.equal(result.body.features.billing, true);
    // Untouched capabilities stay honest.
    assert.equal(result.body.auth.token, true);
    assert.equal(result.body.features.evidence, true);
    assert.equal(result.body.features.desktopEvidence, true);

    const serialized = JSON.stringify(result.body);
    assert.ok(!serialized.includes("discovery-test-secret"), "the client secret must not leak");
    assert.ok(!serialized.includes("sk_test_discovery_fake"), "the billing key must not leak");
    assert.ok(!serialized.includes("idp.example.test"), "the issuer host must not leak");

    await server.close();
  });

  it("derives the scim flag from the SCIM environment gate", async () => {
    const savedWorkspace = process.env.DIRGHA_SCIM_WORKSPACE_ID;
    const savedToken = process.env.DIRGHA_SCIM_BEARER_TOKEN;
    process.env.DIRGHA_SCIM_WORKSPACE_ID = "wsp_scim_discovery";
    process.env.DIRGHA_SCIM_BEARER_TOKEN = "scim-bearer-token-0123456789";
    try {
      assert.notEqual(scimConfig(), null);
      const server = await startTestServer();
      const result = await api<DiscoveryBody>(server.baseUrl, "GET", "/.well-known/dirgha.json");
      assert.equal(result.status, 200, JSON.stringify(result.body));
      assert.equal(result.body.auth.scim, true);
      assert.ok(
        !JSON.stringify(result.body).includes("scim-bearer-token-0123456789"),
        "the SCIM bearer must not leak",
      );
      await server.close();
    } finally {
      if (savedWorkspace === undefined) delete process.env.DIRGHA_SCIM_WORKSPACE_ID;
      else process.env.DIRGHA_SCIM_WORKSPACE_ID = savedWorkspace;
      if (savedToken === undefined) delete process.env.DIRGHA_SCIM_BEARER_TOKEN;
      else process.env.DIRGHA_SCIM_BEARER_TOKEN = savedToken;
    }
  });

  it("answers without touching the database", async () => {
    const config = { ...loadConfig({} as NodeJS.ProcessEnv), staticDir: null };
    const hostile = {
      db: {
        prepare() {
          throw new Error("the discovery test must not touch the database");
        },
      },
    } as unknown as Repository;
    const app = createApp({ config, repo: hostile });
    const http: Server = createServer((req, res) => {
      void app.handle(req, res);
    });
    await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", () => resolve()));
    const baseUrl = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;

    const result = await api<DiscoveryBody>(baseUrl, "GET", "/api/v1/discovery");
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.equal(result.body.schema, "dirgha.discovery.v1");
    assert.equal(result.body.version, API_INFO_VERSION);
    assert.deepEqual(Object.keys(result.body).sort(), DISCOVERY_KEYS);

    await new Promise<void>((resolve) => http.close(() => resolve()));
  });
});
