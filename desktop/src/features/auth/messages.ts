/**
 * The sentence a user reads for each failure code.
 *
 * Codes are the contract with the flow; this table is the only place the
 * desktop turns one into prose. It is deliberately exhaustive, so adding a
 * code without a sentence is a type error rather than a blank alert.
 */

import type { SsoErrorCode } from "./errors";

export const SSO_ERROR_TEXT: Record<SsoErrorCode, string> = {
  invalid_state:
    "The provider's reply could not be matched to this sign-in. Start again.",
  state_mismatch:
    "The reply did not match this sign-in request, so it was discarded.",
  nonce_mismatch:
    "The identity token was not issued for this sign-in request.",
  expired_code:
    "The authorization code expired before it could be redeemed. Start again.",
  access_denied: "The provider declined the sign-in.",
  idp_error: "The provider returned an error.",
  issuer_mismatch:
    "The provider's document names a different issuer, so the reply was refused.",
  audience_mismatch: "The identity token was issued for another application.",
  token_expired: "The identity token has expired.",
  signature_invalid: "The identity token's signature did not verify.",
  malformed_response: "The provider's response was not in the expected format.",
  insecure_endpoint: "The provider's endpoints are not HTTPS, so sign-in is refused.",
  network:
    "Could not reach the identity provider. Check the connection and try again.",
  loopback_unavailable: "This build cannot listen for the browser callback.",
  platform_unavailable: "This build cannot open the system browser.",
  loopback_timeout:
    "The browser did not return in time. Start again or paste the code.",
  cancelled: "Sign-in was cancelled.",
  storage_unavailable: "The session could not be stored securely.",
  not_signed_in: "No one is signed in.",
  session_expired: "The session has expired. Sign in again.",
  unsupported: "This provider configuration is not supported.",
};

export function ssoErrorKey(code: SsoErrorCode): string {
  return `sso.error.${code}`;
}

export function ssoErrorText(code: SsoErrorCode): string {
  return SSO_ERROR_TEXT[code] ?? SSO_ERROR_TEXT.unsupported;
}
