# Desktop enterprise surfaces

<!-- evidence: desktop/src/features/enterprise/EnterpriseSurfacesPage.test.tsx -->

The desktop **Enterprise** page (`desktop/src/features/enterprise/`) is the
workspace-administration surface: six read-only views over the Dirgha control
plane, reached from the sidebar (`Enterprise`) or the command palette.

## The six views

| View | Reads | Shows |
|---|---|---|
| Identity | `GET /api/v1/auth/me`, `/auth/providers`, `/auth/mfa/status` | account, MFA status, offered SSO providers, workspace memberships and roles |
| Policy | `GET /api/v1/policies?workspaceId=` | signed/draft policy manifests, tool-rule counts, frameworks, sign time |
| Members | `GET /api/v1/workspaces/:id/members`, `/invites` | member emails and roles, pending invitations, seat usage |
| Billing | `GET /api/v1/billing/status?workspaceId=`, `/chat/quota` | plan, status, paid access, provider, expiry, usage, invoice orders |
| Activity | `GET /api/v1/runs?workspaceId=&limit=25` | recent runs with outcome, actor and trace |
| Audit log | `GET /api/v1/traces?workspaceId=` | trace ledger with validity verdicts, reasons and chain heads; searchable and exportable |

## The client interface

Every view renders from `EnterpriseClient` (`enterpriseClient.ts`), a
six-method interface. `HttpEnterpriseClient` is the real implementation and
talks to the control plane with the same connection settings (address, token
or session cookie) the rest of the desktop uses. Tests inject a fixture
implementation, so views have no knowledge of HTTP.

## Data honesty

- Parsers are strict: a response that does not match the contract throws
  `EnterpriseError("invalid_response")`. Fields are never defaulted to
  plausible values, so malformed data cannot become a fabricated row.
- A first read that fails renders an explicit offline notice with **Retry**
  and no table at all.
- A later read that fails keeps the last successful answer, marked stale
  under a warning that quotes the error, with **Retry**.
- Pending invitations require an admin role. A viewer still sees the member
  roster; the invite section says why it is empty instead of showing nothing.

## Export

Audit log and Activity export to **JSON** (`dirgha.export.v1` envelope) or
**CSV** (RFC 4180 quoting; formula-leading text is neutralized). The filename
is `dirgha-<kind>-<workspace>-<UTC timestamp>.<ext>` and the workspace part
goes through `sanitizeFilename`: path separators, control characters, reserved
device names and trailing dots never survive. Audit exports contain exactly
the rows the search currently shows.

## Layout

The page renders a `data-layout` tier from the window width: `compact`
(< 600 px), `medium` (< 1100 px) and `wide`. CSS wraps and stacks the
tables; the tier decides which secondary columns exist in the DOM at all.
Tabs are a roving-tabindex tablist (arrow keys, Home, End).
