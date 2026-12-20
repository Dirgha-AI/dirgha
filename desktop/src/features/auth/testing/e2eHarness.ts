/**
 * The harness both end-to-end suites drive.
 *
 * One provider on a real socket, the real loopback listener, a browser adapter
 * that follows the redirect and an in-memory vault: the client is configured
 * the way the shell configures it, with only the clock, the platform and the
 * transport injected. Nothing on the protocol path is a stub, so a passing run
 * is evidence about the shipped code.
 */

import { createServer } from "node:http";
import { discoverEndpoints, type SsoEndpoints } from "../discovery";
import { type HttpClient, createFetchHttpClient } from "../httpClient";
import { type SsoClient, createSsoClient } from "../oidcClient";
import {
  SSO_SESSION_KEY,
  type SessionVault,
  type SsoSession,
  createMemoryVault,
} from "../session";
import type { SsoStatus } from "../snapshot";
import { type FakeBrowser, createFakeBrowser } from "./browser";
import type { FakeIdp } from "./fakeIdp";
import { type TestPlatform, createTestPlatform } from "./platform";

export const CLIENT_ID = "dirgha-desktop-test";

export interface HarnessOptions {
  browser?: FakeBrowser;
  http?: HttpClient;
  vault?: SessionVault;
  endpoints?: SsoEndpoints;
}

export interface Harness {
  client: SsoClient;
  vault: SessionVault;
  browser: FakeBrowser;
  platform: TestPlatform;
  endpoints: SsoEndpoints;
  advance(ms: number): void;
}

export async function endpointsOf(
  idp: FakeIdp,
  http: HttpClient = createFetchHttpClient(),
): Promise<SsoEndpoints> {
  return discoverEndpoints(http, { issuer: idp.issuer });
}

export async function harnessFor(
  idp: FakeIdp,
  options: HarnessOptions = {},
): Promise<Harness> {
  const http = options.http ?? createFetchHttpClient();
  const endpoints = options.endpoints ?? (await endpointsOf(idp, http));
  const browser = options.browser ?? createFakeBrowser();
  const vault = options.vault ?? createMemoryVault();
  const platform = createTestPlatform({ browser, vault });
  let now = Date.now();
  const client = createSsoClient({
    endpoints,
    clientId: CLIENT_ID,
    platform,
    http,
    clock: () => now,
  });
  return {
    client,
    vault,
    browser,
    platform,
    endpoints,
    advance(ms) {
      now += ms;
    },
  };
}

export async function storedSession(
  vault: SessionVault,
): Promise<SsoSession | null> {
  const raw = await vault.read(SSO_SESSION_KEY);
  return raw ? (JSON.parse(raw) as SsoSession) : null;
}

export async function waitForStatus(
  client: SsoClient,
  status: SsoStatus,
  timeoutMs = 3_000,
): Promise<void> {
  const started = Date.now();
  while (client.snapshot().status !== status) {
    if (Date.now() - started > timeoutMs) {
      throw new Error(`status stayed ${client.snapshot().status}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/** A port nothing is listening on, for the transport-failure scenarios. */
export function deadPort(): Promise<number> {
  return new Promise((resolve) => {
    const server = createServer();
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}
