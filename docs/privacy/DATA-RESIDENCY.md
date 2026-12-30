# Control-Plane Data Residency

**Status:** deployment documentation for the Dirgha control plane in this
repository (`packages/control-plane`). It describes where tenant data is stored,
which parts of residency the code enforces, which parts the deployment operator
chooses, and where the boundaries are. It is not a legal adequacy decision, a
certification, a DPA, or a claim that a hosted service exists in the public
tree. A hosted offering, if one is contracted separately, must publish its own
region and sub-processor list.

**Scope:** one control-plane deployment serves multiple workspaces (tenants) from
one database. The residency unit is therefore the deployment, not an individual
workspace: every tenant in a deployment shares its database file, its volume and
its region.

## 1. Where tenant data lives

The deployment has exactly one writable data directory. It is derived from the
database path, so `DIRGHA_DB_PATH` is the residency switch:

```
DIRGHA_DB_PATH=/srv/dirgha/data/control-plane.sqlite   # default: data/control-plane.sqlite
```

| Data | Storage | Path / column |
|---|---|---|
| Users, sessions, API-token hashes, OIDC grants, workspace memberships | SQLite | `users`, `sessions`, `api_tokens`, `oidc_role_grants`, `workspace_members` |
| Policy manifests and signatures | SQLite (`*_json` columns) | `policies.manifest_json`, `policies.signed_manifest_json` |
| Trace bundles and verification verdicts | SQLite | `traces.bundle_json`, `traces.public_key_pem`, `traces.valid` |
| Scan evidence (SARIF, CycloneDX, OpenVEX, CSAF, Arniko JSON) | SQLite | `scans.evidence_json`, `scans.coverage_json`, `scans.states_json` |
| S2 approvals and decisions | SQLite | `approvals` |
| Run records, comments, shares | SQLite | `run_records`, `run_comments`, `run_shares` |
| Billing orders, entitlements and plan rows | SQLite | `billing_orders`, `workspace_entitlements`, `workspace_plans` |
| Workspace file sandbox (the editable project) | Files on the same volume | `<dirname(DIRGHA_DB_PATH)>/workspaces/<workspaceId>/` |
| Workspace file history (per-path baseline hashes) | Files | `<dirname(DIRGHA_DB_PATH)>/workspace-history/<workspaceId>.json` |
| Workspace Ed25519 private key | SQLite, AES-256-GCM ciphertext | `workspace_keys.private_key_ciphertext` |
| Master key that decrypts the above | Environment only, never stored | `DIRGHA_MASTER_KEY` |
| Chat/demo scratch output | OS temp directory, removed after the request | `mkdtempSync(...)` in `src/chat/`, `src/demo/` |

SQLite runs with `journal_mode = WAL`, so at rest expect three files:
`control-plane.sqlite`, `control-plane.sqlite-wal` and
`control-plane.sqlite-shm`. A copy of only the main file taken while the server
is running is not a consistent backup.

**Include the whole directory.** Pointing `DIRGHA_DB_PATH` at `/srv/dirgha/data`
while leaving `workspaces/` on another volume splits a tenant's data across two
regions and is not detected by the application. There is no per-workspace
storage backend or object store: `packages/control-plane` uses SQLite and the
local filesystem only.

## 2. Region pinning: what is enforced and what is not

**Enforced by code:** all writes go to the one path above. There is no
cross-region replication, no read replica and no secondary store in the control
plane, so the region of that volume is the region of the data.

**Chosen by the deployment, not by the code:** there is no `DIRGHA_REGION`
variable and no geo-routing. The region is fixed by:

1. running the process in the target region;
2. mounting the data directory on a volume in that region;
3. keeping backups in the same region;
4. contracting the sub-processors below in the required region.

**Not enforced:** the application cannot prove the volume, the backup target or
a sub-processor really sits in the claimed region. That is an infrastructure and
contractual control. A deployment that mounts a cross-region volume or sends
identity data to an out-of-region IdP has moved the data; the code will not stop
it.

GPU jurisdiction filters and the Lokahi manifest `residency` field are separate
controls for **workloads** (`src/gpu/`, `docs/ENTERPRISE_STACK.md` §6). They do
not govern control-plane storage.

**Sub-processors reachable from the control plane** (only if configured; each
one receives the minimum needed for its function):

| Integration | Data that leaves the deployment | Configuration |
|---|---|---|
| OIDC identity provider (Okta, Entra ID, Google, Keycloak) | Sign-in subject, email, group claims on login | `OIDC_*` |
| GitHub / Google OAuth | OAuth identity and profile | `GITHUB_*`, `GOOGLE_*` |
| Resend | Email addresses for lead/approval notifications | `RESEND_*` |
| Razorpay / Stripe | Billing identifiers and subscription state (not tenant content) | `RAZORPAY_*`, `STRIPE_*` |
| Contact webhook | Contact form content | `CONTACT_WEBHOOK_URL` |
| MCP servers (allowlisted) | Whatever a tool call sends; operator-controlled | `DIRGHA_MCP_ALLOWED_SERVERS` |
| SCIM client (inbound) | Provisioning requests arrive from the customer IdP; nothing is sent out | `DIRGHA_SCIM_BEARER_TOKEN`, `DIRGHA_SCIM_WORKSPACE_ID` |

SCIM is inbound-only and scoped to the one configured workspace. There is no
outbound SCIM client in this tree.

## 3. Retention and deletion controls

What is implemented:

- **Session lifetime.** `DIRGHA_SESSION_TTL_HOURS` (default 168) bounds a session;
  an expired or revoked session is rejected on every request. Dead session rows
  are deleted by the retention sweep after `DIRGHA_RETENTION_ACCESS_DAYS`
  (default 30).
- **API tokens** are revoked, not deleted, so the audit keeps the fact of
  revocation (`api_tokens.revoked_at`).
- **SCIM deprovision** (`PATCH /scim/v2/Users/:id` with `active=false`) removes the
  membership, drops the SSO grant and revokes every live session for that account
  in the same request.
- **Approval windows** close by TTL; the row remains with `expired` or
  `expired_unowned` so the audit can show that nobody decided, until the
  retention sweep deletes it after `DIRGHA_APPROVAL_RETENTION_GRACE_SECONDS`
  (default 24 h).
- **Retention sweep.** Runs once at startup and then every
  `DIRGHA_RETENTION_INTERVAL_MS` (default 6 h; `0` disables the timer). It
  deletes expired approvals after the grace window, rotated audit exports,
  closed rate-limit windows, elapsed lockouts, dead sessions/invites/share
  tokens, expired single-use rows (OAuth state, MFA challenges, pairing codes,
  shared-project presence, idempotency keys), terminal operational rows,
  terminal contact submissions, billing webhook dedupe rows, the event replay
  stream and the cost ledger. (`packages/control-plane/README.md` "Persisted
  rate limits and automatic retention"; `packages/control-plane/src/retention/service.ts`.)
- **Pilot records** have an explicit admin purge that first reports the affected
  count, then deletes at most 500 closed requests per call whose last stage
  change is older than `DIRGHA_PILOT_RETENTION_DAYS` (default 365). Open
  requests are never eligible.
- **Targeted deletes** exist for policies, run records, published artifacts,
  invites, API tokens, agents/threads/memories/skills/issues and MCP server
  registrations.

What is **not** implemented, and must not be promised to a buyer:

- No automatic retention or purge for traces, evidence bundles, scans, run
  records, audit chains, billing orders, pilot records, users, policies or
  workspaces. Those rows stay until an operator deletes them.
- No `DELETE /api/v1/workspaces/:id` endpoint. Tenant deletion is an operator
  action (stop the service, delete rows and/or the database, delete the workspace
  sandbox directory, then delete backups). Some child tables declare
  `ON DELETE CASCADE` (members, tokens, policies, scans, traces); others such as
  `events`, `workspace_plans` and `billing_orders` do not. Deleting the
  database file is the only complete erasure this tree offers.
- No legal hold, deletion audit log, or cryptographic erasure. Deleting a
  workspace does not shred old SQLite pages in place; use full-disk encryption
  and destroy the key to erase a decommissioned volume.
- No tenant-wide export. Policies export as a signed manifest and traces are
  readable per id; a bulk auditor bundle is not in this tree.

Backups: `scripts/pilot-backup.ts` takes a consistent SQLite copy via SQLite's
backup API and writes a normal database file at the operator-chosen path. The
tool does **not** encrypt that file. Backups therefore inherit the residency and
encryption of their destination; store them in-region and encrypt at rest.

## 4. Non-custodial boundaries

- **Self-hosted.** When the control plane runs on the customer's infrastructure,
  the workspace data, trace bundles, scan evidence and signing-key ciphertext
  never leave it except through the sub-processors the customer configures.
  Dirgha operates no relay in this code path.
- **Keys.** Trace and policy signatures are Ed25519. The private key is stored
  only as AES-256-GCM ciphertext under `DIRGHA_MASTER_KEY`; the master key is
  read from the environment and never written by the application. An operator
  who loses the master key loses the ability to sign with that workspace key;
  Dirgha cannot recover it from a self-hosted database.
- **Verification is local.** Trace verification uses the recorded public key and
  the canonical bundle bytes; it does not call a Dirgha service.
- **No public hosted service.** The repository contains server code, not a
  running multi-region SaaS. Any hosted deployment is a separate private
  environment with its own region list, sub-processors and DPA; this document
  cannot speak for it.

## 5. Residency checklist for an operator

1. Choose the region, then place the data directory and backups there.
2. Set `DIRGHA_DB_PATH` to a path inside that volume; keep `workspaces/` and
   `workspace-history/` on the same volume.
3. Encrypt the volume and the backup destination at rest; keep
   `DIRGHA_MASTER_KEY` in the platform secret store, not in the data directory.
4. Point `OIDC_*`, OAuth, Resend, billing and webhook integrations at
   endpoints in the required region, or disable them (`null` / unset) if they
   cannot be.
5. For SCIM, set `DIRGHA_SCIM_WORKSPACE_ID` and a long
   `DIRGHA_SCIM_BEARER_TOKEN`; SCIM is disabled (503) otherwise.
6. Record the deployment region, the processors enabled and the retention
   decisions in the customer's own records — the application does not emit a
   residency attestation.
