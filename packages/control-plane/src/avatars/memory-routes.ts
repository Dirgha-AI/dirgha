/**
 * Avatar-scoped durable memory routes. Registered from `routes.ts`; owned by
 * the Avatar memory worker.
 */

import type { Router } from "../http/router.ts";
import type { AppContext } from "../http/context.ts";

export function registerAvatarMemoryRoutes(_router: Router, _ctx: AppContext): void {
  // Filled in by avatars/w1-memory.
}
