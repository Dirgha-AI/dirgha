/**
 * Test support: boots the real HTTP app on an ephemeral port against a
 * throwaway SQLite file, and gives tests a small fetch wrapper. Slices import
 * this and must not edit it; add slice-specific helpers beside your own tests.
 */

import { createServer, type Server } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { loadConfig, type AppConfig } from "../src/config.ts";
import { Repository } from "../src/db/repository.ts";
import { EventBus } from "../src/events/bus.ts";
import { createApp } from "../src/app.ts";
import type { StepUpVerifier } from "../src/approvals/service.ts";

export interface TestServer {
  baseUrl: string;
  repo: Repository;
  config: AppConfig;
  events: EventBus;
  close(): Promise<void>;
}

export async function startTestServer(
  overrides: Partial<AppConfig> = {},
  deps: { stepUpVerifier?: StepUpVerifier } = {},
): Promise<TestServer> {
  const dir = mkdtempSync(join(tmpdir(), "dirgha-cp-test-"));
  const config: AppConfig = {
    ...loadConfig({
      DIRGHA_MASTER_KEY: "test-master-key-not-a-secret-0123456789abcdef",
    } as NodeJS.ProcessEnv),
    dbPath: join(dir, "test.sqlite"),
    secureCookies: false,
    ...overrides,
  };
  const repo = new Repository(config.dbPath);
  const events = new EventBus();
  const app = createApp({ config, repo, events, stepUpVerifier: deps.stepUpVerifier });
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

export interface ApiCallOptions {
  body?: unknown;
  token?: string;
  csrf?: string;
  cookie?: string;
  headers?: Record<string, string>;
}

export interface ApiCallResult<T = unknown> {
  status: number;
  body: T;
  headers: Headers;
  /** Raw `set-cookie` headers in order. */
  setCookie: string[];
}

export async function api<T = unknown>(
  baseUrl: string,
  method: string,
  path: string,
  options: ApiCallOptions = {},
): Promise<ApiCallResult<T>> {
  const headers: Record<string, string> = { accept: "application/json", ...options.headers };
  if (options.body !== undefined) headers["content-type"] = "application/json";
  if (options.token) headers.authorization = `Bearer ${options.token}`;
  if (options.csrf) headers["x-dirgha-csrf"] = options.csrf;
  if (options.cookie) headers.cookie = options.cookie;
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
  const text = await response.text();
  let body: unknown = undefined;
  if (text.length > 0) {
    try {
      body = JSON.parse(text);
    } catch {
      body = text;
    }
  }
  return {
    status: response.status,
    body: body as T,
    headers: response.headers,
    setCookie: response.headers.getSetCookie?.() ?? [],
  };
}

/** Extract one cookie value from a response's `set-cookie` headers. */
export function cookieValue(setCookie: string[], name: string): string | undefined {
  for (const header of setCookie) {
    const first = header.split(";")[0] ?? "";
    const index = first.indexOf("=");
    if (index > 0 && first.slice(0, index) === name) return first.slice(index + 1);
  }
  return undefined;
}

/** Build a `cookie` header string from a set-cookie list (name=value pairs only). */
export function cookieHeader(setCookie: string[]): string {
  return setCookie.map((header) => header.split(";")[0]).filter(Boolean).join("; ");
}
