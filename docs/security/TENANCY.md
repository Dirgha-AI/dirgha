# Control-plane tenancy behavior

This document describes the authorization invariants enforced by the control
plane. It is not a claim of complete tenant isolation or a substitute for a
deployment-level review.

## Workspace API tokens

- A bearer token is scoped to the workspace recorded on the token.
- Authentication also requires its creator to remain a member of that
  workspace with a role at least as high as the token's role.
- Removing a member revokes every live workspace token created by that member
  in that workspace. Demoting a member through the repository membership path
  does the same.
- SCIM user deprovisioning revokes the member's workspace tokens and sessions.
  SCIM role demotion follows the same token-revocation rule as other membership
  changes.
- A token that is already stale when this check is introduced fails closed and
  is revoked on its next authentication attempt.
- Tokens belonging to other active members, including members of other
  workspaces, are not revoked by these operations.

## Chat quota

`GET /api/v1/chat/quota` requires an authenticated viewer or higher in the
requested workspace. Authorization happens before quota or plan lookup, so a
caller cannot create a community plan row for another workspace by reading its
quota. The response reports the caller's hosted-message usage together with the
authorized workspace's plan.

## Plan enforcement quotas

Two families of quota exist, and they refuse differently on purpose.

- **Capacity** (`members`, `apiTokens`, `TENANCY`'s trace and approval caps)
  bounds stored rows. Crossing it is `403 quota_exceeded`; waiting does not help.
- **Enforcement** (`requestsPerDay`, `runsPerDay`, `concurrentJobs`,
  `storageBytes`) bounds work the workspace asks the control plane to do.
  Crossing it is `429 plan_quota_exceeded` and the response carries a
  `Retry-After` header plus `details.resetsAt`, the instant the daily window
  rolls. Concurrency and storage are levels rather than rates; their refusals
  carry `resetsAt: null` and no `Retry-After`, because waiting is not what frees
  them.

Limits are stated per plan in `packages/control-plane/src/workspaces/quotas.ts`
and every one is finite, including enterprise. An unknown plan name falls back
to the community numbers, never to an unlimited tier.

Usage is counted from rows at the moment of the check, never cached: runs from
`automation_runs`, jobs in flight from `automation_runs.status = 'running'`,
stored bytes from the payload columns of `published_artifacts`,
`evidence_bundles`, `desktop_evidence` and `run_records`, and requests from the
durable per-day counter in `workspace_request_usage`. A restart does not hand a
runaway client a fresh window. The trace ledger is not counted twice: the
`tracesPerDay` cap already bounds what a workspace may add, so trace bundles are
excluded from the storage figure.

Enforcement points, all of them existing paths rather than new endpoints:

- The authenticated request path: `attributeRequestWorkspace` spends one unit of
  `requestsPerDay` after the workspace's authority is proven and before the
  route handler runs, so an over-limit workspace is refused before any read or
  write. A request context is counted once even when two guards attribute it.
- `GET /api/v1/billing/status`, `GET /api/v1/chat/quota` and the health routes
  are exempt: a customer being refused must be able to read why, and an operator
  probe must not spend the allowance it measures.
- Automation run admission: the manual trigger, the webhook hook and connector
  event triggers refuse with `429` before queueing anything. The scheduler skips a due occurrence whose
  workspace is over its allowance, advances the schedule so it does not retry
  the same occurrence every tick, and counts the skip. Relay legs and timers are
  continuations of already-admitted work and are not refused mid-flight.
- Artifact publish refuses when the incoming bytes would cross `storageBytes`.

`GET /api/v1/billing/status` reports the current window, limits, usage,
remaining amounts and any dimension already at its limit, so the console's Usage
view can report the server's own numbers instead of computing them.

## Published artifacts

- Publishing and deleting artifacts require the `admin` or `owner` role.
  Viewers and approvers can list artifacts but cannot publish or delete them.
- `DELETE /api/v1/artifacts/:slug?workspaceId=...` requires both workspace admin
  authorization and a matching workspace/slug row.
- Deletion is a hard delete of the standalone artifact row. The public URL
  returns 404 afterward and the artifact disappears from the workspace list.
- The GitHub export endpoint uses the caller's GitHub credential and does not
  create a control-plane artifact row.

## Boundaries

These checks cover the control-plane HTTP and repository paths described here.
They do not provide network isolation, encryption-at-rest guarantees, complete
protection for every future resource type, or high availability.
