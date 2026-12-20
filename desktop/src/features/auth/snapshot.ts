/**
 * What the sign-in view may know.
 *
 * The snapshot is deliberately identity-shaped: no access token, refresh
 * token or raw provider response ever reaches it, so a component cannot render
 * a secret by accident and a bug report cannot paste one.
 */

import type { SsoError, SsoErrorCode } from "./errors";
import type { SsoIdentity } from "./session";

export interface SsoErrorView {
  code: SsoErrorCode;
  detail?: string;
}

export type SsoStatus =
  | "signed-out"
  | "authorizing"
  | "exchanging"
  | "signed-in"
  | "error";

export interface SsoSnapshot {
  status: SsoStatus;
  /** False when the vault keeps the session only for this process. */
  ephemeral: boolean;
  identity?: SsoIdentity;
  /** Host of the authorization endpoint; the full URL carries state. */
  authorizationHost?: string;
  error?: SsoErrorView;
  /** A recoverable problem that did not change the signed-in state. */
  notice?: SsoErrorView;
}

export function viewOf(error: SsoError): SsoErrorView {
  return error.detail
    ? { code: error.code, detail: error.detail }
    : { code: error.code };
}
