# Dirgha Control Plane — Team Layer Contract

The wire contract for the team slice: shareable run records, workspace invites
and seats, approval routing, and comments on a run or a trace entry.

Two rules govern this file, the same two that govern `CHAT_CONTRACT.md`:

1. **Existing shapes are additive only.** Every `/api/v1/chat/*` shape is
   untouched by this slice. `approvals` gains optional request fields and new
   response fields; nothing is removed or reinterpreted.
2. **Every sample below is a real response**, produced by the running server
   against a throwaway SQLite database. No token in any sample is live.

Every sample in this file was captured from an actual run of
`node scripts/team-demo.ts` and its sibling capture script against
`node packages/control-plane` on 30 Nov 2026, then trimmed only by shortening
opaque ids where a longer one added nothing. Ids, tokens and timestamps differ
on every run; the shapes do not.

Everything here is implemented in this package. A client can build against it
without reading `src/`.

---

## 1. Authentication, roles and the error envelope

Credentials are unchanged from `CHAT_CONTRACT.md`:

| Credential | Sent as | CSRF |
| --- | --- | --- |
| Session cookie | `Cookie: dirgha_session=<opaque>; dirgha_csrf=<token>` | **Required** on every mutation: `x-dirgha-csrf` must equal the `dirgha_csrf` cookie and hash to the session's stored `csrfHash`. |
| API token | `Authorization: Bearer drg_live_...` | Not required (no ambient credential). An API token is bound to one workspace and carries one role. |

Roles rank `viewer < approver < admin < owner` (`ROLE_RANK` in
`src/types.ts`). Every authenticated endpoint below states the minimum role.

Errors are JSON, exactly as before:

```json
{"error":{"code":"forbidden","message":"Requires role admin or higher"}}
```

New codes this slice adds:

| HTTP | `code` | Meaning |
| --- | --- | --- |
| 400 | `invalid_request` | Missing/invalid field, unknown enum value, unparseable trace |
| 400 | `password_required` | `accept-invite` for a new email with no `password` |
| 403 | `forbidden` | Role too low, CSRF mismatch, or deciding an approval routed elsewhere |
| 404 | `not_found` | Unknown run, invite, comment, or share id |
| 404 | `share_unavailable` | Share token unknown, expired or revoked — deliberately indistinguishable |
| 404 | `invite_unavailable` | Invite token unknown or already used |
| 409 | `conflict` | Duplicate pending invite, email already a member |
| 409 | `seat_limit_reached` | The workspace has no free seat; `details` carries `{limit, used, pending}` |
| 410 | `invite_expired` | Invite token matched but its window closed |
| 429 | `rate_limited` | Share-token reads and invite acceptance are rate limited per client IP |

`seat_limit_reached` is the only new typed error a client must branch on; it is
an `ApiError` with `status: 409` and a `details` object:

```json
{"error":{"code":"seat_limit_reached","message":"This workspace has 5 of 5 seats in use","details":{"limit":5,"used":4,"pending":1}}}
```

---

## 2. The run record

A **run record** is one agent's piece of work, made addressable: what it was
trying to do, the PASS/FAIL table, the signed trace bundle, the transcript and
the artifacts it produced. It is the human-readable thing and the
machine-verifiable thing at the same time.

```ts
interface RunRecord {
  id: string;                      // "run_<hex>"
  workspaceId: string;
  title: string;
  verdicts: Array<{ id: string; status: "pass"|"fail"|"skip"|"blocked"; detail: string | null }>;
  counts: { total: number; pass: number; fail: number; skip: number; blocked: number };
  /** "fail" when any verdict is fail or blocked; "pass" only when nothing did. */
  outcome: "pass" | "fail";
  artifacts: Array<{ name: string; path: string }>;
  transcript: string | null;
  createdBy: string;               // user id
  createdAt: string;               // ISO 8601 UTC
  /** Present on single reads and exports, absent from list responses. */
  trace?: {
    document: Record<string, unknown> | null;  // the signed bundle, exactly as stored
    publicKeyPem: string | null;               // signer key needed to verify it
    verification: TraceVerification | null;    // recomputed on every read
  };
  comments?: RunComment[];         // present on single reads and exports
}
```

`TraceVerification` is the object `POST /api/v1/traces/verify` already returns,
from the same verifier (`src/traces/verify.ts`):

```ts
interface TraceVerification {
  valid: boolean; chainValid: boolean; signatureValid: boolean;
  checkedCount: number; failedIndex?: number; reason?: string;
}
```

### 2.1 `POST /api/v1/runs`

Auth: session + CSRF, or Bearer. Minimum role **approver**. `201 Created`.

| Field | Type | Required | Notes |
| --- | --- | --- | --- |
| `workspaceId` | string | yes | Caller must be a member. |
| `title` | string | yes | 1–200 characters. |
| `verdicts` | array | yes | 0–200 entries. Each `{ id, status, detail? }`; `id` 1–200 chars, `status` one of `pass`, `fail`, `skip`, `blocked`, `detail` ≤ 2000 chars. |
| `trace` | object | no | A `dirgha.lokahi-trace.v1` bundle. Verified on ingest; an invalid bundle is stored with its true verdict, never rejected. |
| `publicKeyPem` | string | no | Signer key for `trace`. Falls back to the workspace signing key. Required when the workspace has no key and a trace is sent. |
| `transcript` | string | no | ≤ 200 000 chars, stored verbatim. |
| `artifacts` | array | no | ≤ 50 entries of `{ name, path }`, both 1–500 chars. Paths are references, never file contents. |

Request:

```json
{
  "workspaceId": "wsp_3a1c9f6e",
  "title": "Ship the token drawer",
  "verdicts": [
    { "id": "typecheck", "status": "pass", "detail": "tsc --noEmit exited 0" },
    { "id": "trace-verify", "status": "fail", "detail": "chain broken at index 2" }
  ],
  "artifacts": [{ "name": "trace.json", "path": "/tmp/e2e/trace.json" }],
  "transcript": "author: fix the drawer\nagent: done, 2 files"
}
```

Response `201`:

```json
{
  "run": {
    "id": "run_9b2f4c1a7d3e",
    "workspaceId": "wsp_3a1c9f6e",
    "title": "Ship the token drawer",
    "verdicts": [
      { "id": "typecheck", "status": "pass", "detail": "tsc --noEmit exited 0" },
      { "id": "trace-verify", "status": "fail", "detail": "chain broken at index 2" }
    ],
    "counts": { "total": 2, "pass": 1, "fail": 1, "skip": 0, "blocked": 0 },
    "outcome": "fail",
    "artifacts": [{ "name": "trace.json", "path": "/tmp/e2e/trace.json" }],
    "transcript": "author: fix the drawer\nagent: done, 2 files",
    "createdBy": "usr_71c0d2aa",
    "createdAt": "2026-11-30T09:12:44.031Z",
    "trace": {
      "document": { "schemaVersion": "dirgha.lokahi-trace.v1", "entries": [], "entryCount": 2, "chainHead": "…", "signature": "ed25519:…" },
      "publicKeyPem": "-----BEGIN PUBLIC KEY-----\n…\n-----END PUBLIC KEY-----\n",
      "verification": { "valid": true, "chainValid": true, "signatureValid": true, "checkedCount": 2 }
    },
    "comments": []
  }
}
```

### 2.2 `GET /api/v1/runs?workspaceId=&limit=`

Auth: session or Bearer. Minimum role **viewer**. `200 OK`. `limit` defaults 50,
maximum 200. List entries carry the same fields as the single read **without**
`trace.document` and without `comments`; `trace.verification` and
`trace.publicKeyPem` stay so a list can show a validity badge honestly.

```json
{
  "runs": [
    { "id": "run_9b2f4c1a7d3e", "title": "Ship the token drawer", "outcome": "fail",
      "counts": { "total": 2, "pass": 1, "fail": 1, "skip": 0, "blocked": 0 },
      "artifactCount": 1, "commentCount": 0, "shareCount": 0, "createdBy": "usr_71c0d2aa",
      "createdAt": "2026-11-30T09:12:44.031Z",
      "trace": { "document": null, "publicKeyPem": "-----BEGIN PUBLIC KEY-----\n…", "verification": { "valid": true, "chainValid": true, "signatureValid": true, "checkedCount": 2 } } }
  ],
  "counts": { "total": 1, "passing": 0, "failing": 1, "shared": 0 }
}
```

`commentCount` and `shareCount` are live counts, so a list can show that a run
has review activity or a live link without a second request.

### 2.3 `GET /api/v1/runs/:id`

Auth: session or Bearer. Minimum role **viewer**. `200 OK`. Body is
`{ run }` with `trace` and `comments` included; the trace is re-verified on
every read, so the verdict in the response is the verifier's current answer,
not a stored claim.

### 2.4 `DELETE /api/v1/runs/:id`

Auth: session + CSRF, or Bearer. Minimum role **admin**. `204 No Content`.
Deleting a run deletes its share tokens and its comments with it (foreign keys
`ON DELETE CASCADE`); a revoked share URL then answers `404 share_unavailable`.

---

## 3. Sharing a run

A share is a **revocable, scoped, optionally expiring token** that grants
read-only access to exactly one run, without any credential. Only the SHA-256 of
the token is stored, the same way API tokens are; the plaintext is returned once,
by the mint call.

Scope is `run:read`. There is no listing endpoint behind a share token and no
way to widen it.

### 3.1 `POST /api/v1/runs/:id/share`

Auth: session + CSRF, or Bearer. Minimum role **admin**. `201 Created`.

| Field | Type | Required | Notes |
| --- | --- | --- | --- |
| `expiresInSeconds` | integer | no | 60–2 592 000 (30 days). Omitted ⇒ the link does not expire on its own and must be revoked. |
| `redact` | boolean | no | Default `false`. See 3.3. |

```json
{ "expiresInSeconds": 604800, "redact": true }
```

Response `201`:

```json
{
  "share": {
    "id": "shr_5e0d9b1c",
    "runId": "run_9b2f4c1a7d3e",
    "tokenPrefix": "drs_A1b2C3d4",
    "scope": "run:read",
    "redact": true,
    "expiresAt": "2026-12-07T09:12:44.031Z",
    "createdAt": "2026-11-30T09:12:44.031Z",
    "revokedAt": null,
    "lastUsedAt": null
  },
  "token": "drs_A1b2C3d4E5f6…",
  "url": "http://127.0.0.1:4100/api/v1/share/drs_A1b2C3d4E5f6…"
}
```

`url` uses the request's own `Host` and `X-Forwarded-Proto` (default `http`), so
a deployment behind TLS gets an `https` link. `token` is shown exactly once.

### 3.2 `GET /api/v1/runs/:id/shares`

Auth: session or Bearer. Minimum role **admin**. `200 OK`. Live and revoked
tokens alike, newest first, never the token itself:

```json
{ "shares": [ { "id": "shr_5e0d9b1c", "tokenPrefix": "drs_A1b2C3d4", "redact": true,
  "expiresAt": "2026-12-07T09:12:44.031Z", "createdAt": "2026-11-30T09:12:44.031Z",
  "revokedAt": null, "lastUsedAt": null } ] }
```

### 3.3 `DELETE /api/v1/runs/:id/share/:shareId`

Auth: session + CSRF, or Bearer. Minimum role **admin**. `204 No Content`, or
`404 not_found` for an unknown id or one already revoked. The URL stops working
on the next request — there is no grace window.

### 3.4 `GET /api/v1/share/:token`

**Unauthenticated.** Read-only. Rate limited to 60 reads per minute per client
IP (`429 rate_limited`). Read the token from the path; it accepts no cookie and
returns no workspace metadata: no workspace id, name, slug, member list or
author email.

`200 OK`:

```json
{
  "shared": { "redact": true, "expiresAt": "2026-12-07T09:12:44.031Z", "scope": "run:read" },
  "record": {
    "id": "run_9b2f4c1a7d3e",
    "title": "Ship the token drawer",
    "createdAt": "2026-11-30T09:12:44.031Z",
    "outcome": "fail",
    "counts": { "total": 2, "pass": 1, "fail": 1, "skip": 0, "blocked": 0 },
    "verdicts": [ { "id": "typecheck", "status": "pass", "detail": "tsc --noEmit exited 0" } ],
    "artifacts": [ { "name": "trace.json", "path": null } ],
    "transcript": null,
    "trace": {
      "document": { "schemaVersion": "dirgha.lokahi-trace.v1", "entries": [], "entryCount": 2, "chainHead": "…", "signature": "ed25519:…" },
      "publicKeyPem": "-----BEGIN PUBLIC KEY-----\n…",
      "verification": { "valid": true, "chainValid": true, "signatureValid": true, "checkedCount": 2 }
    }
  }
}
```

Unknown, expired, revoked and deleted-run tokens all answer `404
share_unavailable` with the same body, so the endpoint is not an oracle for
which tokens ever existed:

```json
{"error":{"code":"share_unavailable","message":"This share link is not available"}}
```

**Redaction.** `redact: true` removes the `transcript` (`null`) and every
artifact's `path` (`null`, the `name` stays), and omits comments. It keeps the
verdict table, the counts, the IDs and the whole signed trace. The trace is
kept byte-for-byte because each entry's hash covers its `detail`: rewriting an
entry would break the chain and destroy the evidence. Anything an author puts
inside a trace entry's `detail` is therefore shared publicly — publish advice,
not secrets. `redact: false` shares the transcript and artifact paths too.

A share link never outlives its expiry: after `expiresAt` the token answers
`404 share_unavailable` and the stored hash is useless.

---

## 4. Export

### 4.1 `GET /api/v1/runs/:id/export?format=html|json`

Auth: session or Bearer. Minimum role **viewer**. `200 OK`.
`format` defaults to `json`; anything other than `html` or `json` is `400
invalid_request`.

**`format=html`** — `content-type: text/html; charset=utf-8`. One
self-contained document: no external CSS, fonts, scripts or images, so it opens
offline from disk. It carries the title, creation time, the outcome in words
("FAILED — 1 of 2 checks failed") alongside its colour, a verdict table whose
status column reads `PASS`/`FAIL`/`SKIP`/`BLOCKED`, the trace verification
result with `checkedCount`, `failedIndex` and reason, every trace entry, the
artifact list, the transcript and the comments.

**`format=json`** — `application/json`. The record plus everything a second
agent needs to re-verify it offline:

```json
{
  "schemaVersion": "dirgha.run-record.v1",
  "exportedAt": "2026-11-30T09:20:00.000Z",
  "run": { "id": "run_9b2f4c1a7d3e", "title": "…", "workspaceId": "wsp_3a1c9f6e",
    "createdAt": "…", "createdBy": "usr_71c0d2aa", "verdicts": [], "counts": {},
    "outcome": "fail", "artifacts": [], "transcript": null, "comments": [] },
  "trace": { "document": {}, "publicKeyPem": "…", "verification": {} },
  "verify": {
    "method": "POST /api/v1/traces/verify",
    "body": { "trace": "<trace.document>", "publicKeyPem": "<trace.publicKeyPem>" },
    "equivalentLocal": "verifyTraceBundle(trace.document, trace.publicKeyPem)"
  }
}
```

The exported trace verifies through `POST /api/v1/traces/verify` with the
export's own `document` and `publicKeyPem` — the export is the evidence, not a
picture of it.

---

## 5. Invitations and seats

A workspace has `.seats` (its seat limit) and it has members. Both numbers are
real rows, not constants in code: the limit is `workspace_plans.seats`, set
from the plan's entitlement when the plan row is created or upgraded, and
enforced against `COUNT(workspace_members) + COUNT(pending invites)`.

| Plan | Seats |
| --- | --- |
| `community` | 5 |
| `pilot` | 10 |
| `team` | 25 |

Those figures are the entitlement table (`src/workspaces/seats.ts`); the check
itself reads `workspace_plans.seats`, so a row changed by a plan upgrade changes
the answer without a deploy.

An **invite** is a single-use token for one email address and one role. Only its
SHA-256 is stored; the plaintext is returned once. Default lifetime 7 days.

### 5.1 `POST /api/v1/workspaces/:id/invites`

Auth: session + CSRF, or Bearer. Minimum role **admin**. `201 Created`.

| Field | Type | Required | Notes |
| --- | --- | --- | --- |
| `email` | string | yes | Valid address, ≤ 254 chars, normalised to lower case. |
| `role` | `owner\|admin\|approver\|viewer` | no | Defaults `viewer`. Cannot exceed the caller's own role. |
| `expiresInSeconds` | integer | no | 3600–2 592 000. Defaults 604800. |

Refusals:

- `409 conflict` — that email is already a member, or already has a pending invite.
- `409 seat_limit_reached` — `used + pending >= limit`, with `details`.
- `403 forbidden` — role above the caller's, or caller below `admin`.

```json
{ "email": "dev@example.test", "role": "approver", "expiresInSeconds": 86400 }
```

Response `201`:

```json
{
  "invite": {
    "id": "inv_4c8a1e90",
    "workspaceId": "wsp_3a1c9f6e",
    "email": "dev@example.test",
    "role": "approver",
    "tokenPrefix": "dri_9F8e7D6c",
    "createdBy": "usr_71c0d2aa",
    "createdAt": "2026-11-30T09:12:44.031Z",
    "expiresAt": "2026-12-01T09:12:44.031Z",
    "acceptedAt": null,
    "revokedAt": null
  },
  "token": "dri_9F8e7D6c5B4a…",
  "acceptUrl": "http://127.0.0.1:4100/api/v1/auth/accept-invite"
}
```

`acceptUrl` is where the client POSTs the token; it is not a link that consumes
the invite by being opened.

### 5.2 `GET /api/v1/workspaces/:id/invites`

Auth: session or Bearer. Minimum role **admin**. `200 OK`. Pending invites only
(not accepted, not revoked, not expired), plus the seat arithmetic:

```json
{
  "invites": [ { "id": "inv_4c8a1e90", "email": "dev@example.test", "role": "approver",
    "tokenPrefix": "dri_9F8e7D6c", "createdAt": "2026-11-30T09:12:44.031Z",
    "expiresAt": "2026-12-01T09:12:44.031Z" } ],
  "seats": { "limit": 5, "used": 1, "pending": 1, "available": 3, "plan": "community" }
}
```

`used` counts current members (the owner holds a seat). `pending` counts live
invites. `available = limit - used - pending`, never below zero.

### 5.3 `DELETE /api/v1/workspaces/:id/invites/:inviteId`

Auth: session + CSRF, or Bearer. Minimum role **admin**. `204 No Content`, or
`404 not_found` for an unknown or already-revoked invite. Revoking frees the
pending seat immediately.

### 5.4 `POST /api/v1/auth/accept-invite`

**Unauthenticated** (the invite token *is* the credential). `200 OK`. Rate
limited to 20 attempts per minute per client IP (`429 rate_limited`).

| Field | Type | Required | Notes |
| --- | --- | --- | --- |
| `token` | string | yes | The plaintext invite token. |
| `password` | string | for a new email | The existing password policy applies. Ignored when the email already has an account. |
| `name` | string | no | Display name for a newly created account; defaults to the local part of the email. |

Behaviour:

- An email that already has an account is **attached**, not duplicated: the
  existing user is looked up by the invite's email and gets the role. No
  password is asked for and no second user row is created. The caller must then
  log in as usual to get a session — except that acceptance itself also issues a
  session for that user, so the flow is one step.
- A new email creates the user with the supplied password and grants the role.
- The invite is consumed once. A second acceptance answers `404
  invite_unavailable`.
- The role granted never exceeds the invite's role, and a member who already
  holds a higher role keeps it.

```json
{ "token": "dri_9F8e7D6c5B4a…", "password": "correct-horse-battery-staple", "name": "Dev" }
```

Response `200` (with `Set-Cookie` for `dirgha_session` and `dirgha_csrf`, as
register and login do):

```json
{
  "user": { "id": "usr_2f6b0a11", "email": "dev@example.test", "name": "Dev",
    "createdAt": "2026-11-30T09:13:02.771Z", "lastLoginAt": "2026-11-30T09:13:02.771Z" },
  "workspace": { "id": "wsp_3a1c9f6e", "role": "approver", "created": true },
  "csrfToken": "…",
  "expiresAt": "2026-12-07T09:13:02.771Z"
}
```

`workspace.created` is `true` when acceptance created the account and `false`
when it attached an existing one — the honest answer to "was this a new user?".

---

## 6. Approval routing

`POST /api/v1/approvals` gains three optional fields and answers with five more.
Everything else about S2 approvals — TTL, signature over
`{approvalId, decision, decidedAt, decidedBy, tool, action, target, actionHash}`,
`410` on a closed window, `409` on a second decision — is unchanged.

### 6.1 New request fields

| Field | Type | Notes |
| --- | --- | --- |
| `assigneeUserId` | string | Must be a member of the workspace (`400` otherwise). The person asked to decide. |
| `assigneeRole` | `owner\|admin\|approver` | Who may decide when no person is named. |
| `notify` | `"none" \| "email"` | Default `"none"`. `"email"` sends the request through Resend when `RESEND_API_KEY` is set, and records `skipped` when it is not. |

Routing rules:

- Neither field set (the existing behaviour): **any** `approver` or above may decide.
- `assigneeRole` set: the decider must hold at least that role.
- `assigneeUserId` set: only that user may decide — a workspace `owner` or
  `admin` may also decide, so a routed approval can never become undecidable
  when the assignee leaves. Anyone else gets `403 forbidden`.
- Sending both is allowed; the person wins for authorisation and the role adds
  no second gate.

### 6.2 New response fields on the approval object

| Field | Type | Notes |
| --- | --- | --- |
| `assigneeUserId` | string \| null | |
| `assigneeRole` | string \| null | |
| `notify` | `"none" \| "email"` | What was asked for. |
| `notifyStatus` | `"sent" \| "skipped" \| "failed"` | What happened. `skipped` with `resend_not_configured` when there is no API key. |
| `notifyReason` | string \| null | `resend_not_configured`, `timeout`, `network_error`, `http_<status>`, or `no_recipients`. |

A mail failure never fails the approval: the row is created, `notifyStatus` is
`failed`, and the response is still `201`.

Recipients for `notify: "email"`: the `assigneeUserId`'s address; else every
member holding `assigneeRole`; else every member with `approver` or higher. No
recipient at all is `notifyStatus: "skipped"`, `notifyReason: "no_recipients"`.

### 6.3 `expired_unowned`

`ApprovalStatus` gains a fifth value. An approval whose window closes is
recorded as:

- `expired_unowned` when it carried **no** `assigneeUserId` and **no**
  `assigneeRole` — nobody was ever asked, and the audit must say so;
- `expired` when it was routed to a person or a role that did not answer.

`GET /api/v1/approvals?status=expired_unowned` filters for the first kind.
Approval events keep their existing names; an expiry event's payload carries the
row's `status`, so a subscriber can tell the two apart without a new event type.

---

## 7. Comments on a run or a trace entry

Review threads, on the run as a whole or on one trace entry, resolvable like a
GitHub review thread.

```ts
interface RunComment {
  id: string;                 // "cmt_<hex>"
  runId: string;
  targetKind: "run" | "entry";
  /** For `entry`, the trace entry's `seq` as a string; null for `run`. */
  targetId: string | null;
  replyTo: string | null;     // parent comment id, same run
  body: string;               // ≤ 4000 chars
  authorUserId: string;
  authorEmail: string;
  createdAt: string;
  resolvedAt: string | null;
  resolvedBy: string | null;
}
```

### 7.1 `POST /api/v1/runs/:id/comments`

Auth: session + CSRF, or Bearer. Minimum role **viewer** — review is a reader's
job. `201 Created`.

| Field | Type | Required | Notes |
| --- | --- | --- | --- |
| `targetKind` | `"run" \| "entry"` | yes | |
| `targetId` | string | when `entry` | Must be the `seq` of an entry in this run's trace (`400` otherwise). Ignored for `run`, where it is stored `null`. |
| `body` | string | yes | 1–4000 chars, stored verbatim, no markup processing. |
| `replyTo` | string | no | Must be a comment on the same run (`400` otherwise). |

```json
{ "targetKind": "entry", "targetId": "2", "body": "This REFUSE is the real finding.",
  "replyTo": "cmt_55aa10c3" }
```

Response `201`:

```json
{ "comment": { "id": "cmt_1d7e40ab", "runId": "run_9b2f4c1a7d3e", "targetKind": "entry",
  "targetId": "2", "replyTo": "cmt_55aa10c3", "body": "This REFUSE is the real finding.",
  "authorUserId": "usr_71c0d2aa", "authorEmail": "owner@example.test",
  "createdAt": "2026-11-30T09:14:10.220Z", "resolvedAt": null, "resolvedBy": null } }
```

### 7.2 `GET /api/v1/runs/:id/comments`

Auth: session or Bearer. Minimum role **viewer**. `200 OK`, oldest first, flat
(`replyTo` carries the threading):

```json
{ "comments": [ { "id": "cmt_55aa10c3", "targetKind": "run", "targetId": null, "replyTo": null,
  "body": "First pass.", "authorUserId": "usr_71c0d2aa", "authorEmail": "owner@example.test",
  "createdAt": "2026-11-30T09:13:50.100Z", "resolvedAt": null, "resolvedBy": null } ] }
```

### 7.3 `POST /api/v1/comments/:id/resolve`

Auth: session + CSRF, or Bearer. Allowed for the comment's author, or any
member with **approver** or above. `200 OK` with the updated comment. Resolving
a resolved comment is a no-op that returns it unchanged; the first
`resolvedBy`/`resolvedAt` is kept. `404 not_found` for an unknown comment, and
`403 forbidden` when the caller is neither the author nor an approver.

Response: `{ "comment": { …comment with resolvedAt/resolvedBy set… } }`

Deleting a run deletes its comments with it; comments never outlive their run.

---

## 8. What a verifier does with an export

Given `export.json` from `GET /api/v1/runs/:id/export?format=json`:

1. Take `trace.document` and `trace.publicKeyPem`.
2. Recompute each entry hash from `GENESIS` with RFC 8785 canonical JSON, check
   `prevHash` chaining, `entryCount` and `chainHead`, then verify the Ed25519
   signature of the document with `signer_key_fingerprint` checked against the
   key.
3. Compare the result with `trace.verification` — and with
   `POST /api/v1/traces/verify` — to confirm the record is what the server said
   it was.

A differing `valid`, `checkedCount` or `failedIndex` between the export and a
fresh verification means the record was altered after export.

---

## 9. Compatibility

- No `/api/v1/chat/*` request or response shape changes.
- `POST /api/v1/approvals` accepts its previous body unchanged; every new field
  is optional and every new response field is additive.
- `GET /api/v1/approvals?status=` accepts the previous four values plus
  `expired_unowned`.
- New routes are additive; no existing status code changes meaning.
- `POST /api/v1/traces/verify` and `POST /api/v1/traces/ingest` resolve the
  signing key in one order: a key supplied in the request, then the
  `publicKeyPem` the bundle records for itself, then the workspace's current
  key. A bundle signed by a per-record key therefore verifies honestly instead
  of being reported `signature_invalid` against a workspace key it never used;
  a request-supplied key still wins over both.
