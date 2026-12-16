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
