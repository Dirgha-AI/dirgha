/**
 * The platform seam: what the SSO flow needs from its host.
 *
 * The loopback listener, the browser hand-off and the secret store are all
 * host capabilities — a Tauri webview cannot bind a port, a browser tab can,
 * and a test wants both on real sockets. Everything the flow does is written
 * against this interface, and `createUnconfiguredPlatform` is the default:
 * it fails closed with a clear code instead of pretending a sign-in is
 * possible in a build where the native adapters have not been wired.
 */

import { SsoError } from "./errors";
import type { SessionVault } from "./session";
import { createMemoryVault } from "./session";

/** The path the provider redirects back to on the loopback listener. */
export const LOOPBACK_CALLBACK_PATH = "/callback";

/** How long a sign-in may wait for the browser before it is abandoned. */
export const DEFAULT_LOOPBACK_TIMEOUT_MS = 180_000;

export interface LoopbackRequest {
  /** Absolute URL of the callback, query string included. */
  url: string;
}

export interface LoopbackListener {
  /** The `redirect_uri` sent to the provider. */
  readonly redirectUri: string;
  /** Resolves with the first callback; never with a second one. */
  next(): Promise<LoopbackRequest>;
  /** Abandon the wait (user pressed Cancel). */
  cancel(reason?: SsoError): void;
  /** Stop listening. Safe to call more than once. */
  close(): Promise<void>;
}

export interface SsoPlatform {
  readonly name: string;
  /** Hand the authorization URL to the system browser. */
  openExternal(url: string): Promise<void>;
  /** Start a single-use loopback listener on this host. */
  listen(): Promise<LoopbackListener>;
  /** Where the session is kept; never `localStorage`. */
  readonly vault: SessionVault;
}

/**
 * A platform with no adapters. `listen` and `openExternal` fail with
 * `loopback_unavailable` / `platform_unavailable` so the panel can say the
 * build has no SSO wiring rather than hanging on a callback that cannot come.
 */
export function createUnconfiguredPlatform(
  vault: SessionVault = createMemoryVault(),
): SsoPlatform {
  const unavailable = (code: "loopback_unavailable" | "platform_unavailable", what: string): never => {
    throw new SsoError(code, `${what} is not available in this build`);
  };
  return {
    name: "unconfigured",
    vault,
    async openExternal() {
      unavailable("platform_unavailable", "opening the sign-in page");
    },
    async listen() {
      return unavailable("loopback_unavailable", "the loopback listener");
    },
  };
}
