/**
 * Default-deny auth middleware.
 *
 * Every routed request passes through `enforceDefaultDeny` before its handler
 * runs. A route is reachable without a credential only when it is explicitly
 * declared `public` (or HMAC `webhook`) in the typed contract, or it lives
 * under a self-authenticated prefix (SCIM verifies its own bearer token). Every
 * other route — including any new route that forgets a declaration — requires a
 * resolved session or API-token identity and gets `401 unauthenticated`
 * otherwise. Handlers keep their own role and CSRF checks; this is the floor,
 * not the ceiling.
 */

import type { RequestContext } from "./context.ts";
import { ROUTE_DECLARATIONS } from "./contract.ts";
import { unauthorized } from "./errors.ts";
import { resolveIdentity } from "./guards.ts";

const EXEMPT_EXACT = new Set(
  Object.entries(ROUTE_DECLARATIONS)
    .filter(([, declaration]) => declaration.auth === "public" || declaration.auth === "webhook")
    .map(([key]) => key),
);

/** Prefixes whose handlers authenticate the caller by their own mechanism. */
export const SELF_AUTHENTICATED_PREFIXES: readonly string[] = ["/scim/v2/"];

export type RouteAuthMode = "exempt" | "identity-required";

/** Whether a route pattern skips the default identity requirement. */
export function routeAuthMode(method: string, pattern: string): RouteAuthMode {
  if (EXEMPT_EXACT.has(`${method} ${pattern}`)) return "exempt";
  if (SELF_AUTHENTICATED_PREFIXES.some((prefix) => pattern.startsWith(prefix))) return "exempt";
  return "identity-required";
}

/** Throws 401 unless the route is exempt or the request resolves to an identity. */
export function enforceDefaultDeny(ctx: RequestContext, method: string, pattern: string): void {
  if (routeAuthMode(method, pattern) === "exempt") return;
  if (!resolveIdentity(ctx)) throw unauthorized();
}
