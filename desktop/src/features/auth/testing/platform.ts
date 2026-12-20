/**
 * A platform adapter for tests: the real loopback listener, a fake browser and
 * an in-memory vault. It is also the adapter a Node sidecar would use once the
 * desktop host exposes one, so the tests exercise the same seam.
 */

import { createNodeLoopback } from "../loopbackNode";
import type { SsoPlatform } from "../ports";
import { type SessionVault, createMemoryVault } from "../session";
import type { FakeBrowser } from "./browser";

export interface TestPlatformOptions {
  browser: FakeBrowser;
  vault?: SessionVault;
  /** Short waits keep a hung scenario from stalling the suite. */
  timeoutMs?: number;
}

export interface TestPlatform extends SsoPlatform {
  readonly vault: SessionVault;
  readonly redirectUris: string[];
}

export function createTestPlatform(options: TestPlatformOptions): TestPlatform {
  const vault = options.vault ?? createMemoryVault();
  const redirectUris: string[] = [];
  return {
    name: "test-node",
    vault,
    redirectUris,
    openExternal: (url) => options.browser.openExternal(url),
    async listen() {
      const listener = await createNodeLoopback({
        timeoutMs: options.timeoutMs ?? 5_000,
      });
      redirectUris.push(listener.redirectUri);
      return listener;
    },
  };
}
