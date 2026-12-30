/**
 * Public deployment discovery for enterprise integrators.
 *
 *   GET /.well-known/dirgha.json   well-known alias (same document)
 *   GET /api/v1/discovery          namespaced alias (same document)
 *
 * The document is a fixed, deterministic description of what this deployment
 * offers: product, API version, capability booleans and path links only. It
 * carries no configuration value, no credential, no tenant or user data and no
 * absolute host, and it never touches the database, so it answers the same
 * bytes with or without a session and even when the repository stub throws.
 *
 * Every boolean is derived from the live server — the OIDC predicate, the SCIM
 * environment gate, the billing checkout helpers and the route table itself —
 * never from a hand-written answer. Adding a capability (for example a
 * device-code route) starts advertising it with no edit here.
 */

import type { AppContext } from "../http/context.ts";
import type { Router } from "../http/router.ts";
import { SERVICE } from "../health/routes.ts";
import { API_INFO_VERSION } from "../http/openapi.ts";
import { oidcEnabled } from "../auth/oidc-config.ts";
import { samlEnabled } from "../auth/saml-config.ts";
import { scimConfig } from "../auth/scim.ts";
import { billingCheckoutEnabled, billingMockEnabled } from "../config.ts";

/** Schema identifier every consumer switches on. */
export const DISCOVERY_SCHEMA = "dirgha.discovery.v1";

/** The well-known alias an integrator probes first. */
export const DISCOVERY_WELL_KNOWN_PATH = "/.well-known/dirgha.json";

/** The namespaced alias mirroring the other public probes. */
export const DISCOVERY_API_PATH = "/api/v1/discovery";

function hasRoute(router: Router, method: string, pattern: string): boolean {
  return router.describe().some((route) => route.method === method && route.pattern === pattern);
}

/**
 * Build the discovery document from config, environment and the live route
 * table. Pure in those inputs: the same deployment always serialises to the
 * same bytes, with no time, request id or host in the body.
 */
export function buildDiscoveryDocument(ctx: AppContext): Record<string, unknown> {
  return {
    schema: DISCOVERY_SCHEMA,
    product: SERVICE,
    version: API_INFO_VERSION,
    api: { base: "/api/v1", openapi: "/api/v1/openapi.json" },
    auth: {
      oidc: oidcEnabled(ctx.config.oidc),
      saml: samlEnabled(ctx.config.saml),
      // SCIM is env-gated (`DIRGHA_SCIM_WORKSPACE_ID` plus a bearer token of
      // at least 16 characters); the flag mirrors the first gate `requireScim`
      // applies, without revealing whether the configured workspace exists.
      scim: scimConfig() !== null,
      // Device-code login (`/api/auth/device/*`) is the gateway flow, not a
      // control-plane capability. There is no `DIRGHA_DEVICE_*` config in
      // `AppConfig` (the `/api/v1/devices/*` routes are paired-device
      // management on normal session/token credentials, not device-code auth),
      // so the conservative answer is derived from the route table itself:
      // the day a deployment registers a device-code route it starts
      // advertising it. Today none is registered, so this is false.
      device: hasRoute(ctx.router, "POST", "/api/auth/device/request"),
      // API tokens (`drg_*`) are minted unconditionally by the deployment.
      token: hasRoute(ctx.router, "POST", "/api/v1/tokens"),
    },
    features: {
      // No credential on the deployment means no checkout can run, so the
      // billing label tracks the same checkout helpers the billing routes use.
      billing:
        billingCheckoutEnabled(ctx.config, "stripe") ||
        billingCheckoutEnabled(ctx.config, "razorpay") ||
        billingMockEnabled(ctx.config),
      evidence: hasRoute(ctx.router, "GET", "/api/v1/evidence/bundles"),
      desktopEvidence: hasRoute(ctx.router, "GET", "/api/v1/desktop/evidence"),
    },
    links: { health: "/api/v1/health", docs: "/docs" },
  };
}

export function registerDiscoveryRoutes(router: Router, ctx: AppContext): void {
  const handler = async () => ({
    status: 200,
    body: buildDiscoveryDocument(ctx),
    headers: { "cache-control": "public, max-age=300" },
  });
  router.get(DISCOVERY_WELL_KNOWN_PATH, handler);
  router.get(DISCOVERY_API_PATH, handler);
}
