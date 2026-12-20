/**
 * The discovery document an enterprise provider serves.
 *
 * It advertises the endpoints the client must use, and the capabilities it
 * supports — which is also where a stricter provider says `S256` is the only
 * challenge method. The client reads this, so the fixture has to describe
 * itself the way a real one would rather than hand the endpoints over directly.
 */

export function discoveryDocument(issuer: string): Record<string, unknown> {
  return {
    issuer,
    authorization_endpoint: `${issuer}/authorize`,
    token_endpoint: `${issuer}/token`,
    userinfo_endpoint: `${issuer}/userinfo`,
    end_session_endpoint: `${issuer}/logout`,
    jwks_uri: `${issuer}/jwks`,
    scopes_supported: ["openid", "profile", "email"],
    response_types_supported: ["code"],
    response_modes_supported: ["query"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["client_secret_post", "none"],
    id_token_signing_alg_values_supported: ["RS256"],
    subject_types_supported: ["public"],
    claims_supported: [
      "iss",
      "aud",
      "sub",
      "exp",
      "iat",
      "nonce",
      "email",
      "email_verified",
      "name",
    ],
  };
}
