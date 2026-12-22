/**
 * Slice-local test support for pairing: the shared `startTestServer` helper
 * cannot inject a clock or a push adapter, and support.ts must not be edited
 * by slices. This boots the same real HTTP app on an ephemeral port against a
 * throwaway SQLite file, with those two seams.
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
import type { PairingDeps } from "../src/pairing/service.ts";

export interface PairingClock {
  nowMs: number;
  now(): Date;
  advance(ms: number): void;
}

export interface PairingTestServer {
  baseUrl: string;
  repo: Repository;
  config: AppConfig;
  events: EventBus;
  clock: PairingClock;
  close(): Promise<void>;
}

export async function startPairingServer(
  options: { pairing?: PairingDeps; startAt?: string; dbPath?: string } = {},
): Promise<PairingTestServer> {
  // A caller that supplies `dbPath` owns the directory: the file survives
  // `close()` so a second server can reopen it (restart-persistence tests).
  const ownsDir = options.dbPath === undefined;
  const dir = ownsDir ? mkdtempSync(join(tmpdir(), "dirgha-pairing-test-")) : undefined;
  const dbPath = options.dbPath ?? join(dir as string, "test.sqlite");
  const config: AppConfig = {
    ...loadConfig({
      DIRGHA_MASTER_KEY: "test-master-key-not-a-secret-0123456789abcdef",
    } as NodeJS.ProcessEnv),
    dbPath,
    secureCookies: false,
  };
  const repo = new Repository(config.dbPath);
  const events = new EventBus();
  const clock: PairingClock = {
    nowMs: Date.parse(options.startAt ?? "2026-12-19T00:00:00.000Z"),
    now() {
      return new Date(this.nowMs);
    },
    advance(ms: number) {
      this.nowMs += ms;
    },
  };
  const app = createApp({
    config,
    repo,
    events,
    now: () => clock.now(),
    pairing: options.pairing,
  });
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
    clock,
    async close() {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      repo.close();
      if (ownsDir) rmSync(dir as string, { recursive: true, force: true });
    },
  };
}
