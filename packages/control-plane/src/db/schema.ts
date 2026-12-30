/**
 * SQLite schema and forward-only migrations. `node:sqlite` is synchronous, so
 * migrations run inline at boot; every statement is idempotent and guarded by
 * `PRAGMA user_version`.
 */

import type { DatabaseSync } from "node:sqlite";

export const MIGRATIONS: string[] = [
  `
  CREATE TABLE users (
    id            TEXT PRIMARY KEY,
    email         TEXT NOT NULL UNIQUE,
    name          TEXT NOT NULL,
    password_hash TEXT NOT NULL,
    created_at    TEXT NOT NULL,
    last_login_at TEXT
  );

  CREATE TABLE sessions (
    id         TEXT PRIMARY KEY,
    user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    token_hash TEXT NOT NULL UNIQUE,
    csrf_hash  TEXT NOT NULL,
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    revoked_at TEXT,
    user_agent TEXT
  );
  CREATE INDEX sessions_user_idx ON sessions(user_id);

  CREATE TABLE workspaces (
    id         TEXT PRIMARY KEY,
    name       TEXT NOT NULL,
    slug       TEXT NOT NULL UNIQUE,
    created_by TEXT NOT NULL REFERENCES users(id),
    created_at TEXT NOT NULL
  );

  CREATE TABLE workspace_members (
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    user_id      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    role         TEXT NOT NULL CHECK (role IN ('owner','admin','approver','viewer')),
    created_at   TEXT NOT NULL,
    PRIMARY KEY (workspace_id, user_id)
  );

  CREATE TABLE api_tokens (
    id           TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    name         TEXT NOT NULL,
    token_prefix TEXT NOT NULL,
    token_hash   TEXT NOT NULL UNIQUE,
    role         TEXT NOT NULL CHECK (role IN ('owner','admin','approver','viewer')),
    created_by   TEXT NOT NULL,
    created_at   TEXT NOT NULL,
    last_used_at TEXT,
    revoked_at   TEXT
  );
  CREATE INDEX api_tokens_workspace_idx ON api_tokens(workspace_id);

  CREATE TABLE workspace_keys (
    workspace_id           TEXT PRIMARY KEY REFERENCES workspaces(id) ON DELETE CASCADE,
    public_key_pem         TEXT NOT NULL,
    private_key_ciphertext TEXT NOT NULL,
    key_fingerprint        TEXT NOT NULL,
    algorithm              TEXT NOT NULL,
    created_at             TEXT NOT NULL
  );

  CREATE TABLE policies (
    id                  TEXT PRIMARY KEY,
    workspace_id        TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    name                TEXT NOT NULL,
    starter_key         TEXT,
    manifest_json       TEXT NOT NULL,
    signed_manifest_json TEXT,
    status              TEXT NOT NULL CHECK (status IN ('draft','signed')),
    signer_fingerprint  TEXT,
    created_by          TEXT NOT NULL,
    created_at          TEXT NOT NULL,
    signed_at           TEXT
  );
  CREATE INDEX policies_workspace_idx ON policies(workspace_id);

  CREATE TABLE approvals (
    id                 TEXT PRIMARY KEY,
    workspace_id       TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    tool               TEXT NOT NULL,
    action             TEXT NOT NULL,
    target             TEXT NOT NULL,
    input_json         TEXT NOT NULL,
    host_digest        TEXT NOT NULL,
    rule_id            TEXT,
    ttl_seconds        INTEGER NOT NULL,
    requested_at       TEXT NOT NULL,
    expires_at         TEXT NOT NULL,
    status             TEXT NOT NULL CHECK (status IN ('pending','approved','refused','expired')),
    decided_at         TEXT,
    decided_by         TEXT,
    decision_note      TEXT,
    decision_signature TEXT,
    decision_ticket_json TEXT,
    requested_by       TEXT
  );
  CREATE INDEX approvals_workspace_idx ON approvals(workspace_id, status);

  CREATE TABLE traces (
    id                  TEXT PRIMARY KEY,
    workspace_id        TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    source              TEXT NOT NULL,
    trace_id            TEXT NOT NULL,
    entry_count         INTEGER NOT NULL,
    chain_head          TEXT NOT NULL,
    signer_fingerprint  TEXT,
    bundle_json         TEXT NOT NULL,
    public_key_pem      TEXT NOT NULL,
    valid               INTEGER NOT NULL,
    verification_reason TEXT,
    created_by          TEXT,
    created_at          TEXT NOT NULL
  );
  CREATE INDEX traces_workspace_idx ON traces(workspace_id, created_at);

  CREATE TABLE scans (
    id            TEXT PRIMARY KEY,
    workspace_id  TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    kind          TEXT NOT NULL,
    tool          TEXT NOT NULL,
    tool_version  TEXT,
    target        TEXT,
    finding_count INTEGER NOT NULL,
    coverage_json TEXT NOT NULL,
    states_json   TEXT NOT NULL,
    evidence_json TEXT NOT NULL,
    created_by    TEXT,
    created_at    TEXT NOT NULL
  );
  CREATE INDEX scans_workspace_idx ON scans(workspace_id, created_at);

  CREATE TABLE events (
    id           TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL,
    type         TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    created_at   TEXT NOT NULL
  );
  CREATE INDEX events_workspace_idx ON events(workspace_id, id);
  `,
  `
  CREATE TABLE oauth_identities (
    id               TEXT PRIMARY KEY,
    user_id          TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    provider         TEXT NOT NULL,
    provider_user_id TEXT NOT NULL,
    email            TEXT NOT NULL,
    display_name     TEXT,
    avatar_url       TEXT,
    created_at       TEXT NOT NULL,
    last_login_at    TEXT,
    UNIQUE (provider, provider_user_id)
  );
  CREATE INDEX oauth_identities_user_idx ON oauth_identities(user_id);

  CREATE TABLE oauth_states (
    state_hash    TEXT PRIMARY KEY,
    provider      TEXT NOT NULL,
    code_verifier TEXT NOT NULL,
    redirect_uri  TEXT NOT NULL,
    redirect_after TEXT,
    created_at    TEXT NOT NULL,
    expires_at    TEXT NOT NULL,
    consumed_at   TEXT
  );
  CREATE INDEX oauth_states_expiry_idx ON oauth_states(expires_at);

  CREATE TABLE leads (
    id                  TEXT PRIMARY KEY,
    email               TEXT NOT NULL,
    source              TEXT NOT NULL,
    created_at          TEXT NOT NULL,
    confirmation        TEXT NOT NULL CHECK (confirmation IN ('sent','skipped','failed')),
    confirmation_reason TEXT,
    UNIQUE (email, source)
  );
  CREATE INDEX leads_created_idx ON leads(created_at);
  `,
  `
  CREATE TABLE IF NOT EXISTS published_artifacts (
    id           TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    slug         TEXT NOT NULL UNIQUE,
    title        TEXT NOT NULL,
    kind         TEXT NOT NULL,
    language     TEXT NOT NULL,
    code         TEXT NOT NULL,
    created_by   TEXT NOT NULL,
    created_at   TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS published_artifacts_workspace_idx ON published_artifacts(workspace_id, created_at);
  `,
  `
  CREATE TABLE IF NOT EXISTS workspace_plans (
    workspace_id             TEXT PRIMARY KEY,
    plan                     TEXT NOT NULL DEFAULT 'community',
    status                   TEXT NOT NULL DEFAULT 'active',
    provider                 TEXT,
    external_customer_id     TEXT,
    external_subscription_id TEXT,
    updated_at               TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS billing_orders (
    id            TEXT PRIMARY KEY,
    workspace_id  TEXT NOT NULL,
    provider      TEXT NOT NULL,
    kind          TEXT NOT NULL,
    amount_minor  INTEGER NOT NULL,
    currency      TEXT NOT NULL,
    status        TEXT NOT NULL,
    external_id   TEXT,
    checkout_url  TEXT,
    created_by    TEXT NOT NULL,
    created_at    TEXT NOT NULL,
    updated_at    TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS billing_orders_workspace_idx ON billing_orders(workspace_id, created_at);
  CREATE INDEX IF NOT EXISTS billing_orders_external_idx ON billing_orders(provider, external_id);

  CREATE TABLE IF NOT EXISTS billing_webhook_events (
    id           TEXT PRIMARY KEY,
    provider     TEXT NOT NULL,
    event_id     TEXT NOT NULL,
    event_type   TEXT NOT NULL,
    received_at  TEXT NOT NULL,
    UNIQUE (provider, event_id)
  );
  `,
  `
  CREATE TABLE IF NOT EXISTS hosted_message_usage (
    user_id    TEXT PRIMARY KEY,
    count      INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL
  );
  `,
  `
  -- Sprint 2 control plane: persisted settings, specs/quests and encrypted
  -- provider credentials. BYOK model keys are deliberately absent: those stay
  -- in the browser and are never written to this database.
  CREATE TABLE IF NOT EXISTS user_settings (
    user_id       TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    settings_json TEXT NOT NULL,
    updated_at    TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS workspace_settings (
    workspace_id  TEXT PRIMARY KEY REFERENCES workspaces(id) ON DELETE CASCADE,
    settings_json TEXT NOT NULL,
    updated_at    TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS workspace_specs (
    id                TEXT PRIMARY KEY,
    workspace_id      TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    thread_id         TEXT,
    title             TEXT NOT NULL,
    prompt            TEXT NOT NULL,
    plan_markdown     TEXT NOT NULL,
    target_files_json TEXT NOT NULL,
    status            TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','approved')),
    created_at        TEXT NOT NULL,
    updated_at        TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS workspace_specs_workspace_idx ON workspace_specs(workspace_id, created_at);

  CREATE TABLE IF NOT EXISTS oauth_tokens (
    user_id         TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    provider        TEXT NOT NULL,
    token_ciphertext TEXT NOT NULL,
    scope           TEXT,
    created_at      TEXT NOT NULL,
    updated_at      TEXT NOT NULL,
    PRIMARY KEY (user_id, provider)
  );
  `,
  `
  -- Durable multi-agent system. Every agent, thread, message, memory and run
  -- lives in SQLite so a refresh, a new device or a container restart cannot
  -- lose the conversation or what the agent was told to remember.
  CREATE TABLE IF NOT EXISTS agents (
    id            TEXT PRIMARY KEY,
    workspace_id  TEXT NOT NULL,
    name          TEXT NOT NULL,
    role          TEXT NOT NULL,
    system_prompt TEXT NOT NULL,
    model         TEXT NOT NULL,
    status        TEXT NOT NULL DEFAULT 'idle',
    last_active_at TEXT,
    created_at    TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS agents_workspace_idx ON agents(workspace_id, name);

  CREATE TABLE IF NOT EXISTS agent_threads (
    id           TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL,
    agent_id     TEXT NOT NULL,
    title        TEXT NOT NULL,
    status       TEXT NOT NULL DEFAULT 'active',
    created_at   TEXT NOT NULL,
    updated_at   TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS agent_threads_workspace_idx ON agent_threads(workspace_id, updated_at DESC);

  CREATE TABLE IF NOT EXISTS agent_messages (
    id                       TEXT PRIMARY KEY,
    thread_id                TEXT NOT NULL,
    workspace_id             TEXT NOT NULL,
    role                     TEXT NOT NULL,
    content                  TEXT NOT NULL,
    tool_calls_json          TEXT NOT NULL DEFAULT '[]',
    artifacts_json           TEXT NOT NULL DEFAULT '[]',
    recalled_memory_ids_json TEXT NOT NULL DEFAULT '[]',
    trace_id                 TEXT,
    model                    TEXT,
    created_at               TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS agent_messages_thread_idx ON agent_messages(thread_id, created_at);
  CREATE INDEX IF NOT EXISTS agent_messages_workspace_idx ON agent_messages(workspace_id, created_at);

  CREATE TABLE IF NOT EXISTS agent_memories (
    id              TEXT PRIMARY KEY,
    workspace_id    TEXT NOT NULL,
    agent_id        TEXT,
    scope           TEXT NOT NULL DEFAULT 'workspace',
    category        TEXT NOT NULL DEFAULT 'fact',
    content         TEXT NOT NULL,
    source_thread_id TEXT,
    pinned          INTEGER NOT NULL DEFAULT 0,
    created_at      TEXT NOT NULL,
    updated_at      TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS agent_memories_workspace_idx ON agent_memories(workspace_id, pinned DESC, updated_at DESC);
  CREATE INDEX IF NOT EXISTS agent_memories_scope_idx ON agent_memories(scope, category);

  CREATE TABLE IF NOT EXISTS agent_runs (
    id           TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL,
    agent_id     TEXT NOT NULL,
    thread_id    TEXT NOT NULL,
    goal         TEXT NOT NULL,
    steps_json   TEXT NOT NULL DEFAULT '[]',
    status       TEXT NOT NULL DEFAULT 'completed',
    created_at   TEXT NOT NULL,
    completed_at TEXT
  );
  CREATE INDEX IF NOT EXISTS agent_runs_workspace_idx ON agent_runs(workspace_id, created_at DESC);
  `,
  `
  -- Settings backed by real state. Nothing here is seeded with sample rows:
  -- a fresh workspace starts at zero issues, skills and paired devices.
  CREATE TABLE IF NOT EXISTS workspace_instructions (
    workspace_id TEXT NOT NULL,
    scope        TEXT NOT NULL,
    content      TEXT NOT NULL,
    updated_at   TEXT NOT NULL,
    PRIMARY KEY (workspace_id, scope)
  );

  CREATE TABLE IF NOT EXISTS workspace_skills (
    id           TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL,
    name         TEXT NOT NULL,
    trigger      TEXT NOT NULL,
    body         TEXT NOT NULL,
    enabled      INTEGER NOT NULL DEFAULT 1,
    created_at   TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS workspace_skills_workspace_idx ON workspace_skills(workspace_id, created_at DESC);

  CREATE TABLE IF NOT EXISTS workspace_issues (
    id           TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL,
    key          TEXT NOT NULL,
    title        TEXT NOT NULL,
    status       TEXT NOT NULL DEFAULT 'todo',
    priority     TEXT NOT NULL DEFAULT 'medium',
    created_at   TEXT NOT NULL,
    updated_at   TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS workspace_issues_workspace_idx ON workspace_issues(workspace_id, status, updated_at DESC);

  CREATE TABLE IF NOT EXISTS devices (
    id            TEXT PRIMARY KEY,
    workspace_id  TEXT NOT NULL,
    user_id       TEXT NOT NULL,
    hostname      TEXT NOT NULL,
    platform      TEXT NOT NULL,
    repo          TEXT,
    branch        TEXT,
    models_json   TEXT NOT NULL DEFAULT '[]',
    last_seen_at  TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS devices_workspace_idx ON devices(workspace_id, last_seen_at DESC);
  `,
  `
  -- Bidirectional remote task queue. A workspace approver queues a scoped
  -- check after a Lokahi decision; an outbound-only dirgha connect bridge
  -- claims the next task, executes it behind its own fail-closed guard and
  -- returns the output with an Ed25519-signed trace verdict. No inbound port
  -- is opened and the bridge never receives arbitrary command execution.
  CREATE TABLE IF NOT EXISTS device_tasks (
    id                    TEXT PRIMARY KEY,
    workspace_id          TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    device_id             TEXT NOT NULL,
    action                TEXT NOT NULL CHECK (action IN ('git_status','git_diff','npm_test','read_file')),
    args_json             TEXT NOT NULL DEFAULT '{}',
    status                TEXT NOT NULL DEFAULT 'pending'
                            CHECK (status IN ('pending','running','completed','refused')),
    created_by            TEXT,
    created_at            TEXT NOT NULL,
    started_at            TEXT,
    completed_at          TEXT,
    output                TEXT,
    reason                TEXT,
    verdict               TEXT CHECK (verdict IN ('ALLOW','REFUSE')),
    signed_trace_json     TEXT,
    signer_public_key_pem TEXT,
    signer_fingerprint    TEXT
  );
  CREATE INDEX IF NOT EXISTS device_tasks_device_status_idx ON device_tasks(device_id, status, created_at);
  CREATE INDEX IF NOT EXISTS device_tasks_workspace_idx ON device_tasks(workspace_id, created_at DESC);
  `,
  `
  -- Team layer. A run record is one agent's work made addressable to a
  -- teammate: verdicts, the signed trace, the transcript and artifact paths.
  CREATE TABLE IF NOT EXISTS run_records (
    id                   TEXT PRIMARY KEY,
    workspace_id         TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    title                TEXT NOT NULL,
    verdicts_json        TEXT NOT NULL,
    trace_bundle_json    TEXT,
    trace_public_key_pem TEXT,
    trace_valid          INTEGER,
    trace_reason         TEXT,
    transcript           TEXT,
    artifacts_json       TEXT NOT NULL DEFAULT '[]',
    created_by           TEXT NOT NULL,
    created_at           TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS run_records_workspace_idx ON run_records(workspace_id, created_at DESC);

  -- Scoped, revocable share tokens. Only the SHA-256 of the token is stored.
  CREATE TABLE IF NOT EXISTS run_shares (
    id           TEXT PRIMARY KEY,
    run_id       TEXT NOT NULL REFERENCES run_records(id) ON DELETE CASCADE,
    workspace_id TEXT NOT NULL,
    token_hash   TEXT NOT NULL UNIQUE,
    token_prefix TEXT NOT NULL,
    redact       INTEGER NOT NULL DEFAULT 0,
    expires_at   TEXT,
    created_by   TEXT NOT NULL,
    created_at   TEXT NOT NULL,
    revoked_at   TEXT,
    last_used_at TEXT
  );
  CREATE INDEX IF NOT EXISTS run_shares_run_idx ON run_shares(run_id, created_at DESC);

  CREATE TABLE IF NOT EXISTS run_comments (
    id             TEXT PRIMARY KEY,
    run_id         TEXT NOT NULL REFERENCES run_records(id) ON DELETE CASCADE,
    workspace_id   TEXT NOT NULL,
    target_kind    TEXT NOT NULL CHECK (target_kind IN ('run','entry')),
    target_id      TEXT,
    reply_to       TEXT,
    body           TEXT NOT NULL,
    author_user_id TEXT NOT NULL,
    created_at     TEXT NOT NULL,
    resolved_at    TEXT,
    resolved_by    TEXT
  );
  CREATE INDEX IF NOT EXISTS run_comments_run_idx ON run_comments(run_id, created_at);

  -- Single-use workspace invites: one email, one role, one window.
  CREATE TABLE IF NOT EXISTS workspace_invites (
    id           TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    email        TEXT NOT NULL,
    role         TEXT NOT NULL CHECK (role IN ('owner','admin','approver','viewer')),
    token_hash   TEXT NOT NULL UNIQUE,
    token_prefix TEXT NOT NULL,
    created_by   TEXT NOT NULL,
    created_at   TEXT NOT NULL,
    expires_at   TEXT NOT NULL,
    accepted_at  TEXT,
    accepted_by  TEXT,
    revoked_at   TEXT
  );
  CREATE INDEX IF NOT EXISTS workspace_invites_workspace_idx ON workspace_invites(workspace_id, created_at DESC);

  -- Approvals gain routing (a person or a role) and a delivery record. The
  -- table is rebuilt because SQLite cannot widen a CHECK constraint in place,
  -- and the honest 'expired_unowned' state is part of that constraint.
  ALTER TABLE approvals RENAME TO approvals_legacy;

  CREATE TABLE approvals (
    id                   TEXT PRIMARY KEY,
    workspace_id         TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    tool                 TEXT NOT NULL,
    action               TEXT NOT NULL,
    target               TEXT NOT NULL,
    input_json           TEXT NOT NULL,
    host_digest          TEXT NOT NULL,
    rule_id              TEXT,
    ttl_seconds          INTEGER NOT NULL,
    requested_at         TEXT NOT NULL,
    expires_at           TEXT NOT NULL,
    status               TEXT NOT NULL
                           CHECK (status IN ('pending','approved','refused','expired','expired_unowned')),
    decided_at           TEXT,
    decided_by           TEXT,
    decision_note        TEXT,
    decision_signature   TEXT,
    decision_ticket_json TEXT,
    requested_by         TEXT,
    assignee_user_id     TEXT,
    assignee_role        TEXT,
    notify               TEXT NOT NULL DEFAULT 'none',
    notify_status        TEXT,
    notify_reason        TEXT
  );

  INSERT INTO approvals (id, workspace_id, tool, action, target, input_json, host_digest, rule_id,
    ttl_seconds, requested_at, expires_at, status, decided_at, decided_by, decision_note,
    decision_signature, decision_ticket_json, requested_by, notify)
  SELECT id, workspace_id, tool, action, target, input_json, host_digest, rule_id,
    ttl_seconds, requested_at, expires_at, status, decided_at, decided_by, decision_note,
    decision_signature, decision_ticket_json, requested_by, 'none'
  FROM approvals_legacy;

  DROP TABLE approvals_legacy;
  CREATE INDEX IF NOT EXISTS approvals_workspace_idx ON approvals(workspace_id, status);

  -- Seats are real data: the limit lives on the plan row and is enforced
  -- against real member and invite counts.
  ALTER TABLE workspace_plans ADD COLUMN seats INTEGER NOT NULL DEFAULT 0;
  UPDATE workspace_plans
    SET seats = CASE plan WHEN 'enterprise' THEN 1000000 WHEN 'team' THEN 25 WHEN 'pilot' THEN 10 ELSE 5 END
    WHERE seats = 0;
  `,
  `
  ALTER TABLE oauth_states ADD COLUMN nonce TEXT;

  CREATE TABLE oidc_role_grants (
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    user_id      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    role         TEXT NOT NULL CHECK (role IN ('admin','approver','viewer')),
    group_name   TEXT,
    created_at   TEXT NOT NULL,
    updated_at   TEXT NOT NULL,
    PRIMARY KEY (workspace_id, user_id)
  );
  CREATE INDEX oidc_role_grants_user_idx ON oidc_role_grants(user_id);

  CREATE TABLE oidc_logout_events (
    id               TEXT PRIMARY KEY,
    issuer           TEXT NOT NULL,
    subject          TEXT,
    session_id       TEXT,
    jwt_id           TEXT NOT NULL UNIQUE,
    revoked_sessions INTEGER NOT NULL,
    received_at      TEXT NOT NULL
  );
  CREATE INDEX oidc_logout_events_subject_idx ON oidc_logout_events(issuer, subject);
  `,
  `
  -- A workspace's MCP servers. Environment values are sealed with the master key
  -- before insert, so a token pasted into a server config cannot be read back out
  -- of the database or the API.
  CREATE TABLE mcp_servers (
    id           TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    name         TEXT NOT NULL,
    command      TEXT NOT NULL,
    args_json    TEXT NOT NULL DEFAULT '[]',
    env_sealed   TEXT,
    created_by   TEXT,
    created_at   TEXT NOT NULL,
    UNIQUE (workspace_id, name)
  );
  CREATE INDEX mcp_servers_workspace_idx ON mcp_servers(workspace_id);
  `,
  `
  -- Repair any enterprise plan row backfilled before enterprise was added to the CASE above,
  -- and record single-use MCP approval redemptions so an approved ESCALATE cannot replay.
  UPDATE workspace_plans SET seats = 1000000 WHERE plan = 'enterprise' AND seats < 1000000;

  CREATE TABLE mcp_approval_redemptions (
    approval_id TEXT PRIMARY KEY REFERENCES approvals(id) ON DELETE CASCADE,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    tool         TEXT NOT NULL,
    host_digest  TEXT NOT NULL,
    redeemed_by  TEXT,
    redeemed_at  TEXT NOT NULL
  );
  `,
  `
  -- Paid access is a term, not a state that outlives the payment. NULL means a
  -- renewing subscription; any other value is the instant the entitlement lapses.
  ALTER TABLE workspace_plans ADD COLUMN expires_at TEXT;
  CREATE INDEX IF NOT EXISTS workspace_plans_expiry_idx ON workspace_plans(expires_at);
  CREATE INDEX IF NOT EXISTS workspace_plans_subscription_idx
    ON workspace_plans(provider, external_subscription_id);
  `,
  `
  -- R1 backfill. A paid row written before terms existed has expires_at NULL,
  -- which reads as "renews by itself" and would mean permanent access. Give
  -- every such row one plan-appropriate term of grace from this migration:
  -- 14 days for the pilot, 37 for a row tied to a live subscription, 30 for
  -- anything else. The last payment is not used as the base on purpose - a
  -- lapsed one-time purchase and a live subscription whose renewals were never
  -- recorded (invoice.paid was dead before this release) look identical, and
  -- cutting a paying workspace off on deploy is the worse error. A subscription
  -- row needs the longest term because its next invoice.paid can be a full
  -- billing cycle out, so 37 days is one ~31-day cycle plus slack: a webhook
  -- missed during the deploy window must not lapse a still-renewing workspace.
  -- invoice.paid and customer.subscription.* then refresh the term, so a missed
  -- webhook still fails closed at the term instead of open. Community rows are
  -- untouched.
  UPDATE workspace_plans
     SET expires_at = strftime(
           '%Y-%m-%dT%H:%M:%fZ',
           'now',
           CASE
             WHEN plan = 'pilot' THEN '+14 days'
             WHEN external_subscription_id IS NOT NULL THEN '+37 days'
             ELSE '+30 days'
           END
         )
   WHERE plan != 'community' AND expires_at IS NULL;
  `,
  `
  -- Hosted Razorpay subscription mirror. Razorpay owns the plan, the price, the
  -- mandate and every charge; this table only caches the provider's own state so
  -- one predicate can answer "may this workspace use the paid features?".
  -- current_end is the paid period the provider reports, never a locally
  -- invented term: NULL means no access at all (the exact bug that would hand
  -- product away), and a cancelled subscription is never extended past it.
  CREATE TABLE IF NOT EXISTS workspace_entitlements (
    workspace_id    TEXT PRIMARY KEY,
    provider        TEXT NOT NULL DEFAULT 'razorpay',
    plan            TEXT NOT NULL,
    subscription_id TEXT,
    provider_status TEXT NOT NULL,
    current_end     TEXT,
    paid_count      INTEGER NOT NULL DEFAULT 0,
    grace_days      INTEGER NOT NULL DEFAULT 2,
    last_event_id   TEXT,
    last_synced_at  TEXT,
    created_at      TEXT NOT NULL,
    updated_at      TEXT NOT NULL
  );
  -- One subscription belongs to one workspace. The partial index keeps the
  -- provider column meaningful if a second rail is ever cached here too.
  CREATE UNIQUE INDEX IF NOT EXISTS workspace_entitlements_subscription_idx
    ON workspace_entitlements(provider, subscription_id)
    WHERE subscription_id IS NOT NULL;
  CREATE INDEX IF NOT EXISTS workspace_entitlements_status_idx
    ON workspace_entitlements(provider, provider_status);
  `,
  `
  -- Contact-form submissions. The row is written before delivery is attempted
  -- so a webhook outage loses nothing: status stays 'pending'/'failed' and the
  -- submission can be retried from this table. 'spam' is a stored verdict, not
  -- a delivery result. No raw client IP is kept, only a truncated hash, and the
  -- delivery reason is a bounded code (never the webhook URL or response body).
  CREATE TABLE IF NOT EXISTS contact_submissions (
    id              TEXT PRIMARY KEY,
    name            TEXT NOT NULL,
    email           TEXT NOT NULL,
    company         TEXT,
    source          TEXT NOT NULL,
    message         TEXT NOT NULL,
    status          TEXT NOT NULL DEFAULT 'pending'
                      CHECK (status IN ('pending','sent','failed','skipped','spam')),
    attempts        INTEGER NOT NULL DEFAULT 0,
    delivery_reason TEXT,
    ip_hash         TEXT,
    user_agent      TEXT,
    created_at      TEXT NOT NULL,
    updated_at      TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS contact_submissions_status_idx
    ON contact_submissions(status, created_at);
  CREATE INDEX IF NOT EXISTS contact_submissions_created_idx
    ON contact_submissions(created_at DESC);
  `,
  `
  -- Pilot OS. A paid engagement is an intake, a deterministic qualification, a
  -- proposal that is only ever recorded (this process never sends it), a
  -- signature handoff, an onboarding checklist and a lifecycle whose three
  -- irreversible steps each need a stored human approval. Additive only: no
  -- existing table is altered.
  CREATE TABLE IF NOT EXISTS pilot_requests (
    id                 TEXT PRIMARY KEY,
    -- The opaque id the requester keeps. It is the only key the public status
    -- endpoint accepts, so it must not be derivable from the row.
    public_id          TEXT NOT NULL UNIQUE,
    workspace_id       TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    org                TEXT NOT NULL,
    contact_name       TEXT NOT NULL,
    contact_email      TEXT NOT NULL,
    target             TEXT NOT NULL,
    target_kind        TEXT NOT NULL CHECK (target_kind IN ('repo','url')),
    scope              TEXT NOT NULL,
    data_sensitivity   TEXT NOT NULL
                         CHECK (data_sensitivity IN ('public','internal','confidential','regulated')),
    timeline           TEXT NOT NULL
                         CHECK (timeline IN ('immediate','this_quarter','next_quarter','exploring')),
    budget_band        TEXT NOT NULL
                         CHECK (budget_band IN ('under_5k','5k_15k','15k_40k','40k_plus','undisclosed')),
    -- Always 1: an intake without consent is refused before it is stored. The
    -- column exists so the stored record says consent was given.
    consent            INTEGER NOT NULL CHECK (consent IN (0,1)),
    source             TEXT NOT NULL,
    honeypot           TEXT NOT NULL CHECK (honeypot IN ('clean','tripped')),
    stage              TEXT NOT NULL
                         CHECK (stage IN ('intake','qualified','proposed','signed','onboarding','running','review','closed')),
    -- The scorer's own output: version, score, thresholds, band and per-field
    -- points. Stored verbatim so a decision can be replayed, never recomputed
    -- with new weights.
    qualification_json TEXT NOT NULL,
    created_at         TEXT NOT NULL,
    updated_at         TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS pilot_requests_stage_idx
    ON pilot_requests(workspace_id, stage, created_at DESC);
  CREATE INDEX IF NOT EXISTS pilot_requests_email_idx
    ON pilot_requests(contact_email, created_at DESC);

  CREATE TABLE IF NOT EXISTS pilot_proposals (
    id                TEXT PRIMARY KEY,
    request_id        TEXT NOT NULL REFERENCES pilot_requests(id) ON DELETE CASCADE,
    version           INTEGER NOT NULL,
    scope_summary     TEXT NOT NULL,
    price_band        TEXT NOT NULL
                        CHECK (price_band IN ('under_5k','5k_15k','15k_40k','40k_plus','undisclosed')),
    deliverables_json TEXT NOT NULL,
    exclusions_json   TEXT NOT NULL,
    -- A reference to the document a signature attaches to. Not a URL this
    -- process fetches, and not an e-sign integration.
    document_ref      TEXT NOT NULL,
    status            TEXT NOT NULL DEFAULT 'draft'
                        CHECK (status IN ('draft','sent','signed','declined')),
    status_note       TEXT,
    signers_json      TEXT NOT NULL,
    created_by        TEXT NOT NULL,
    created_at        TEXT NOT NULL,
    updated_at        TEXT NOT NULL,
    sent_at           TEXT,
    decided_at        TEXT,
    UNIQUE (request_id, version)
  );
  CREATE INDEX IF NOT EXISTS pilot_proposals_request_idx
    ON pilot_proposals(request_id, version DESC);

  -- One decision per gate. A refusal is final, and a second approval cannot
  -- overwrite the first: the primary key is the audit guarantee.
  CREATE TABLE IF NOT EXISTS pilot_approvals (
    id               TEXT PRIMARY KEY,
    request_id       TEXT NOT NULL REFERENCES pilot_requests(id) ON DELETE CASCADE,
    gate             TEXT NOT NULL CHECK (gate IN ('qualified','signed','running')),
    decision         TEXT NOT NULL CHECK (decision IN ('approved','refused')),
    approver_user_id TEXT NOT NULL,
    approver_email   TEXT NOT NULL,
    note             TEXT,
    decided_at       TEXT NOT NULL,
    UNIQUE (request_id, gate)
  );

  CREATE TABLE IF NOT EXISTS pilot_onboarding (
    request_id         TEXT PRIMARY KEY REFERENCES pilot_requests(id) ON DELETE CASCADE,
    kickoff_done       INTEGER NOT NULL DEFAULT 0 CHECK (kickoff_done IN (0,1)),
    access_done        INTEGER NOT NULL DEFAULT 0 CHECK (access_done IN (0,1)),
    data_handling_done INTEGER NOT NULL DEFAULT 0 CHECK (data_handling_done IN (0,1)),
    success_criteria   TEXT,
    owner              TEXT,
    updated_by         TEXT NOT NULL,
    updated_at         TEXT NOT NULL
  );

  -- Append-only audit: intake, every gate decision, every status change, every
  -- stage move. The row it describes may be closed; the history is not.
  CREATE TABLE IF NOT EXISTS pilot_events (
    id          TEXT PRIMARY KEY,
    request_id  TEXT NOT NULL REFERENCES pilot_requests(id) ON DELETE CASCADE,
    type        TEXT NOT NULL,
    detail_json TEXT NOT NULL,
    actor       TEXT NOT NULL,
    created_at  TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS pilot_events_request_idx
    ON pilot_events(request_id, created_at);
  `,
  `
  -- Pilot OS hardening (dirgha-M8). Idempotent by construction: every statement
  -- is additive (IF NOT EXISTS), so re-applying it converges instead of failing
  -- and no existing row is rewritten or removed.
  --
  -- Intake idempotency. Only the SHA-256 of the caller's Idempotency-Key is
  -- stored, scoped to the one pilot workspace, so a replay can find the original
  -- request without keeping the raw key (or any other secret) at rest.
  CREATE TABLE IF NOT EXISTS pilot_intake_idempotency (
    workspace_id TEXT NOT NULL,
    key_hash     TEXT NOT NULL,
    request_id   TEXT NOT NULL REFERENCES pilot_requests(id) ON DELETE CASCADE,
    created_at   TEXT NOT NULL,
    PRIMARY KEY (workspace_id, key_hash)
  );
  CREATE INDEX IF NOT EXISTS pilot_intake_idempotency_request_idx
    ON pilot_intake_idempotency(request_id);

  -- The admin queue reads newest-first and filters by stage or by the stored
  -- qualification band. pilot_requests_stage_idx already covers the stage
  -- filter; these two cover the unfiltered and band-filtered scans so a cursor
  -- page never walks rows it will discard. public_id already carries the
  -- UNIQUE index the public status route looks up, so it needs no second one.
  CREATE INDEX IF NOT EXISTS pilot_requests_queue_idx
    ON pilot_requests(workspace_id, created_at DESC);
  CREATE INDEX IF NOT EXISTS pilot_requests_band_idx
    ON pilot_requests(workspace_id, json_extract(qualification_json, '$.band'), created_at DESC);

  -- The audit is append-only in the database, not only by convention in this
  -- process: a stage move can be inserted but never rewritten. Deletion is left
  -- to the parent cascade (tenant deletion) because that is the retention path,
  -- not an edit of the record.
  CREATE TRIGGER IF NOT EXISTS pilot_events_no_update
  BEFORE UPDATE ON pilot_events
  BEGIN
    SELECT RAISE(ABORT, 'pilot_events is append-only');
  END;
  `,
  `
  -- Pilot OS retention (dirgha-M9). Additive and idempotent.
  --
  -- A purge removes finished requests and, by cascade, their proposals,
  -- approvals, onboarding and audit trail. That is deliberate but must never
  -- be silent, so the deletion is recorded here with the window it used, how
  -- many rows went and who asked. The run row outlives the requests.
  CREATE TABLE IF NOT EXISTS pilot_retention_runs (
    id           TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    cutoff       TEXT NOT NULL,
    deleted      INTEGER NOT NULL,
    actor        TEXT NOT NULL,
    created_at   TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS pilot_retention_runs_workspace_idx
    ON pilot_retention_runs(workspace_id, created_at DESC);
  `,
  `
  -- Pilot SOW documents (dirgha-M10). Additive and idempotent.
  --
  -- The rendered Markdown is the snapshot a proposal version was sent as, kept
  -- beside the SHA-256 of those exact bytes. HTML is derived from this snapshot
  -- on read, so a later template or dependency upgrade cannot rewrite an old
  -- proposal. A legacy proposal created before this table simply has no row and
  -- is refused as un-rendered rather than reconstructed from today's fields.
  CREATE TABLE IF NOT EXISTS pilot_proposal_documents (
    proposal_id             TEXT PRIMARY KEY REFERENCES pilot_proposals(id) ON DELETE CASCADE,
    template_id             TEXT NOT NULL,
    start_date              TEXT NOT NULL,
    end_date                TEXT NOT NULL,
    acceptance_criteria_json TEXT NOT NULL,
    markdown                TEXT NOT NULL,
    sha256                  TEXT NOT NULL,
    rendered_at             TEXT NOT NULL
  );

  -- Once a proposal has been sent, its content is a statement that the client
  -- may have seen. Status fields may still move (sent -> signed/declined); the
  -- terms may not. A revision is a new row with a higher version.
  CREATE TRIGGER IF NOT EXISTS pilot_proposals_content_immutable
  BEFORE UPDATE ON pilot_proposals
  WHEN OLD.status IN ('sent','signed') AND (
       NEW.version IS NOT OLD.version
    OR NEW.request_id IS NOT OLD.request_id
    OR NEW.scope_summary IS NOT OLD.scope_summary
    OR NEW.price_band IS NOT OLD.price_band
    OR NEW.deliverables_json IS NOT OLD.deliverables_json
    OR NEW.exclusions_json IS NOT OLD.exclusions_json
    OR NEW.document_ref IS NOT OLD.document_ref
    OR NEW.signers_json IS NOT OLD.signers_json
    OR NEW.created_by IS NOT OLD.created_by
    OR NEW.created_at IS NOT OLD.created_at
  )
  BEGIN
    SELECT RAISE(ABORT, 'pilot proposal content is immutable once sent');
  END;

  -- The snapshot is write-once from the moment its proposal is sent. This is
  -- separate from the proposal trigger because the two rows are independent.
  CREATE TRIGGER IF NOT EXISTS pilot_proposal_documents_immutable
  BEFORE UPDATE ON pilot_proposal_documents
  WHEN (SELECT status FROM pilot_proposals WHERE id = OLD.proposal_id) IN ('sent','signed')
  BEGIN
    SELECT RAISE(ABORT, 'pilot proposal document is immutable once sent');
  END;
  `,
  `
  -- Pilot delivery runs (dirgha-M11). Additive and idempotent.
  --
  -- A run is the gated record of the work behind one pilot: queued, running,
  -- review, closed, with blocked as the only side state. The run stores the
  -- human approval that opened it (actor, time, reason), the evidence bundle
  -- reference a close needs, the review note and the outcome. It carries no
  -- contact data: the request it points at owns that.
  CREATE TABLE IF NOT EXISTS pilot_delivery_runs (
    id                   TEXT PRIMARY KEY,
    request_id           TEXT NOT NULL REFERENCES pilot_requests(id) ON DELETE CASCADE,
    state                TEXT NOT NULL DEFAULT 'queued'
                           CHECK (state IN ('queued','running','review','closed','blocked')),
    -- Who is accountable for delivery. A name or a role label, never an address.
    owner                TEXT NOT NULL,
    outcome              TEXT CHECK (outcome IN ('delivered','abandoned','failed')),
    review_note          TEXT,
    -- An operator-supplied reference to the bundle a reviewer reads. The process
    -- never opens it; it is recorded so the close can be checked later.
    evidence_bundle_path TEXT,
    blocked_reason       TEXT,
    -- Where a blocked run paused, so an unblock resumes instead of replaying.
    resume_state         TEXT CHECK (resume_state IN ('queued','running','review')),
    -- The run's own gate. One decision, recorded once; a refusal is final.
    approval_decision    TEXT CHECK (approval_decision IN ('approved','refused')),
    approved_by          TEXT,
    approved_at          TEXT,
    approval_reason      TEXT,
    started_at           TEXT,
    ended_at             TEXT,
    created_at           TEXT NOT NULL,
    updated_at           TEXT NOT NULL,
    -- The approval is one record with three parts or none: an actor without a
    -- time (or a reason) is exactly the kind of half-record this gate exists to
    -- prevent.
    CHECK ((approval_decision IS NULL) = (approved_by IS NULL)),
    CHECK ((approval_decision IS NULL) = (approved_at IS NULL)),
    CHECK ((approval_decision IS NULL) = (approval_reason IS NULL))
  );
  CREATE INDEX IF NOT EXISTS pilot_delivery_runs_request_idx
    ON pilot_delivery_runs(request_id, created_at DESC);

  -- One live run per pilot request. A closed run does not occupy the slot, so a
  -- second engagement - or a retry after an abandonment - can be opened.
  CREATE UNIQUE INDEX IF NOT EXISTS pilot_delivery_runs_live_idx
    ON pilot_delivery_runs(request_id)
    WHERE state <> 'closed';

  -- The evidence ledger for one run. The path is an opaque reference (a local
  -- bundle, an object-store key, a ticket id) that nothing in this process
  -- fetches. The kind is a bounded label so the public status can say what the
  -- latest evidence is without exposing the path itself.
  CREATE TABLE IF NOT EXISTS pilot_delivery_evidence (
    id          TEXT PRIMARY KEY,
    run_id      TEXT NOT NULL REFERENCES pilot_delivery_runs(id) ON DELETE CASCADE,
    path        TEXT NOT NULL,
    kind        TEXT NOT NULL CHECK (kind IN ('trace','report','log','artifact','other')),
    recorded_by TEXT NOT NULL,
    recorded_at TEXT NOT NULL,
    UNIQUE (run_id, path)
  );
  CREATE INDEX IF NOT EXISTS pilot_delivery_evidence_run_idx
    ON pilot_delivery_evidence(run_id, recorded_at ASC);

  -- A closed run is a statement of fact: it cannot be reopened, renamed or
  -- re-closed with a different outcome. A correction is a new run.
  CREATE TRIGGER IF NOT EXISTS pilot_delivery_runs_closed_final
  BEFORE UPDATE ON pilot_delivery_runs
  WHEN OLD.state = 'closed'
  BEGIN
    SELECT RAISE(ABORT, 'a closed delivery run is final');
  END;

  -- The approval record is append-once. A second decision, or an edit to the
  -- actor/time/reason, would rewrite the audit; SQLite refuses it here even if
  -- a future route forgets the guard.
  CREATE TRIGGER IF NOT EXISTS pilot_delivery_runs_approval_immutable
  BEFORE UPDATE ON pilot_delivery_runs
  WHEN OLD.approval_decision IS NOT NULL AND (
       NEW.approval_decision IS NOT OLD.approval_decision
    OR NEW.approved_by IS NOT OLD.approved_by
    OR NEW.approved_at IS NOT OLD.approved_at
    OR NEW.approval_reason IS NOT OLD.approval_reason
  )
  BEGIN
    SELECT RAISE(ABORT, 'a delivery approval decision is immutable');
  END;

  -- Evidence may be appended to a live run, never to a closed one, and a
  -- recorded path is never rewritten. Deletion happens only through the parent
  -- request cascade, which is the retention path, not an edit.
  CREATE TRIGGER IF NOT EXISTS pilot_delivery_evidence_closed_refused
  BEFORE INSERT ON pilot_delivery_evidence
  WHEN (SELECT state FROM pilot_delivery_runs WHERE id = NEW.run_id) = 'closed'
  BEGIN
    SELECT RAISE(ABORT, 'a closed delivery run accepts no evidence');
  END;

  CREATE TRIGGER IF NOT EXISTS pilot_delivery_evidence_immutable
  BEFORE UPDATE ON pilot_delivery_evidence
  BEGIN
    SELECT RAISE(ABORT, 'delivery evidence is append-only');
  END;
  `,
  `
  -- Billing reconciliation audit (T-309). One append-only row per decided
  -- repair, per undecidable mismatch flagged for a human, and per failed
  -- provider read. No-drift checks write nothing, so this table is an action
  -- log a reviewer can replay run by run (run_id groups one sweep).
  CREATE TABLE IF NOT EXISTS billing_reconciliation_audit (
    id               TEXT PRIMARY KEY,
    run_id           TEXT NOT NULL,
    workspace_id     TEXT NOT NULL,
    provider         TEXT NOT NULL,
    subscription_id  TEXT NOT NULL,
    action           TEXT NOT NULL CHECK (action IN ('repaired', 'unresolved', 'failed')),
    direction        TEXT CHECK (direction IS NULL OR direction IN ('grant', 'revoke', 'update')),
    reason           TEXT NOT NULL,
    from_status      TEXT,
    to_status        TEXT,
    from_current_end TEXT,
    to_current_end   TEXT,
    from_paid_count  INTEGER,
    to_paid_count    INTEGER,
    checked_at       TEXT NOT NULL,
    created_at       TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS billing_reconciliation_audit_workspace_idx
    ON billing_reconciliation_audit(workspace_id, created_at);
  CREATE INDEX IF NOT EXISTS billing_reconciliation_audit_subscription_idx
    ON billing_reconciliation_audit(provider, subscription_id, created_at);
  CREATE TRIGGER IF NOT EXISTS billing_reconciliation_audit_append_only_update
  BEFORE UPDATE ON billing_reconciliation_audit
  BEGIN
    SELECT RAISE(ABORT, 'billing reconciliation audit is append-only');
  END;
  CREATE TRIGGER IF NOT EXISTS billing_reconciliation_audit_append_only_delete
  BEFORE DELETE ON billing_reconciliation_audit
  BEGIN
    SELECT RAISE(ABORT, 'billing reconciliation audit is append-only');
  END;
  `,
  `
  -- Canonical Dirgha decision-evidence bundles. A bundle is stored only after
  -- every receipt verifies under the workspace signing key. The digest makes
  -- ingestion idempotent for the same workspace and exact canonical bytes.
  CREATE TABLE IF NOT EXISTS evidence_bundles (
    id                TEXT PRIMARY KEY,
    workspace_id      TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    bundle_id         TEXT,
    bundle_digest     TEXT NOT NULL,
    receipt_count     INTEGER NOT NULL,
    signer_fingerprint TEXT,
    bundle_json       TEXT NOT NULL,
    public_key_pem    TEXT NOT NULL,
    verified          INTEGER NOT NULL DEFAULT 1 CHECK (verified IN (0,1)),
    created_by        TEXT,
    created_at        TEXT NOT NULL,
    UNIQUE (workspace_id, bundle_digest)
  );
  CREATE INDEX IF NOT EXISTS evidence_bundles_workspace_idx
    ON evidence_bundles(workspace_id, created_at DESC);
  `,
  `
  -- Desktop-originated checkpoint and browser-proof evidence sync. The desktop
  -- app posts opaque JSON payloads produced off this host; the control plane
  -- stores them verbatim so a later read can replay what the desktop proved.
  CREATE TABLE IF NOT EXISTS desktop_evidence (
    id           TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    thread_id    TEXT NOT NULL,
    kind         TEXT NOT NULL CHECK (kind IN ('checkpoint','browser-proof')),
    payload_json TEXT NOT NULL,
    created_by   TEXT NOT NULL,
    created_at   TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS desktop_evidence_workspace_thread_idx
    ON desktop_evidence(workspace_id, thread_id, created_at);
  `,
  `
  -- Workspace automations: a saved prompt plus a schedule, and the queued
  -- runs it produces. Forward-only; earlier migrations are never edited.
  CREATE TABLE IF NOT EXISTS automations (
    id              TEXT PRIMARY KEY,
    workspace_id    TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    name            TEXT NOT NULL,
    prompt          TEXT NOT NULL,
    trigger_type    TEXT NOT NULL CHECK (trigger_type IN ('interval','cron','webhook')),
    schedule        TEXT,
    timezone        TEXT,
    enabled         INTEGER NOT NULL DEFAULT 1,
    hook_token_hash TEXT,
    created_by      TEXT NOT NULL,
    created_at      TEXT NOT NULL,
    updated_at      TEXT NOT NULL,
    last_run_at     TEXT,
    next_run_at     TEXT
  );
  CREATE INDEX IF NOT EXISTS automations_workspace_created_idx
    ON automations(workspace_id, created_at);

  CREATE TABLE IF NOT EXISTS automation_runs (
    id            TEXT PRIMARY KEY,
    automation_id TEXT NOT NULL REFERENCES automations(id) ON DELETE CASCADE,
    workspace_id  TEXT NOT NULL,
    status        TEXT NOT NULL CHECK (status IN ('queued','running','succeeded','failed','skipped')),
    "trigger"     TEXT NOT NULL CHECK ("trigger" IN ('schedule','manual','webhook')),
    run_id        TEXT,
    error         TEXT,
    created_at    TEXT NOT NULL,
    started_at    TEXT,
    finished_at   TEXT
  );
  CREATE INDEX IF NOT EXISTS automation_runs_workspace_created_idx
    ON automation_runs(workspace_id, created_at);
  CREATE INDEX IF NOT EXISTS automation_runs_automation_created_idx
    ON automation_runs(automation_id, created_at);
  `,
  `
  -- TOTP multi-factor authentication. One row per user keeps the AES-256-GCM
  -- sealed TOTP secret and the SHA-256 of each unused recovery code; a pending
  -- login is a single-use challenge row keyed by the SHA-256 of its token.
  CREATE TABLE IF NOT EXISTS user_mfa (
    user_id             TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    secret_encrypted    TEXT NOT NULL,
    enabled             INTEGER NOT NULL DEFAULT 0,
    recovery_codes_hash TEXT NOT NULL DEFAULT '[]',
    last_used_step      INTEGER,
    created_at          TEXT NOT NULL,
    updated_at          TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS mfa_challenges (
    token_hash TEXT PRIMARY KEY,
    user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires_at TEXT NOT NULL,
    attempts   INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
  );
  `,
  `
  -- Email signup consent loop: double opt-in status, stored interest list,
  -- SHA-256 of the confirmation/manage token and its expiry. Existing rows
  -- become pending with the default interests: they never clicked a
  -- confirmation link, so they are not mailed until they confirm.
  ALTER TABLE leads ADD COLUMN interests_json TEXT NOT NULL DEFAULT '["security","releases"]';
  ALTER TABLE leads ADD COLUMN status TEXT NOT NULL DEFAULT 'pending';
  ALTER TABLE leads ADD COLUMN confirm_token_hash TEXT;
  ALTER TABLE leads ADD COLUMN token_expires_at TEXT;
  ALTER TABLE leads ADD COLUMN confirmed_at TEXT;
  ALTER TABLE leads ADD COLUMN unsubscribed_at TEXT;
  CREATE UNIQUE INDEX IF NOT EXISTS leads_confirm_token_idx ON leads(confirm_token_hash) WHERE confirm_token_hash IS NOT NULL;
  `,
  `
  -- Durable automation runs: fenced leases, heartbeats, checkpoints, retry
  -- backoff and an append-only event journal. Additive and forward-only.
  ALTER TABLE automation_runs ADD COLUMN attempt INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE automation_runs ADD COLUMN max_attempts INTEGER NOT NULL DEFAULT 3;
  ALTER TABLE automation_runs ADD COLUMN lease_owner TEXT;
  ALTER TABLE automation_runs ADD COLUMN lease_token_hash TEXT;
  ALTER TABLE automation_runs ADD COLUMN lease_expires_at TEXT;
  ALTER TABLE automation_runs ADD COLUMN heartbeat_at TEXT;
  ALTER TABLE automation_runs ADD COLUMN next_attempt_at TEXT;
  ALTER TABLE automation_runs ADD COLUMN checkpoint_json TEXT;
  ALTER TABLE automation_runs ADD COLUMN checkpoint_seq INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE automation_runs ADD COLUMN updated_at TEXT;

  CREATE TABLE IF NOT EXISTS automation_run_events (
    id         TEXT PRIMARY KEY,
    run_id     TEXT NOT NULL REFERENCES automation_runs(id) ON DELETE CASCADE,
    workspace_id TEXT NOT NULL,
    seq        INTEGER NOT NULL,
    kind       TEXT NOT NULL,
    data_json  TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL,
    UNIQUE (run_id, seq)
  );
  CREATE INDEX IF NOT EXISTS automation_run_events_run_idx ON automation_run_events(run_id, seq);
  CREATE INDEX IF NOT EXISTS automation_runs_claim_idx ON automation_runs(workspace_id, status, next_attempt_at);

  UPDATE automation_runs SET updated_at = created_at WHERE updated_at IS NULL;
  `,
  `
  -- Avatars (Wave 1): persistent AI employees with versioned instructions,
  -- teams, group-chat delegation tasks, persistent memory scoping and runners.
  -- Additive and forward-only; the legacy agents tables stay untouched.
  CREATE TABLE IF NOT EXISTS avatars (
    id                   TEXT PRIMARY KEY,
    workspace_id         TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    name                 TEXT NOT NULL,
    role                 TEXT NOT NULL,
    instructions         TEXT NOT NULL,
    instructions_version INTEGER NOT NULL DEFAULT 1,
    model                TEXT NOT NULL,
    thinking_level       TEXT NOT NULL DEFAULT 'medium' CHECK (thinking_level IN ('low','medium','high')),
    status               TEXT NOT NULL DEFAULT 'idle' CHECK (status IN ('idle','working','paused','archived')),
    avatar_color         TEXT NOT NULL DEFAULT 'terracotta',
    policy_profile       TEXT NOT NULL DEFAULT 'standard',
    memory_scope         TEXT NOT NULL DEFAULT 'workspace',
    budget_cents         INTEGER NOT NULL DEFAULT 0,
    spent_cents          INTEGER NOT NULL DEFAULT 0,
    capabilities_json    TEXT NOT NULL DEFAULT '[]',
    template_id          TEXT,
    created_by           TEXT,
    created_at           TEXT NOT NULL,
    updated_at           TEXT NOT NULL,
    last_active_at       TEXT
  );
  CREATE INDEX IF NOT EXISTS avatars_workspace_idx ON avatars(workspace_id, created_at);

  CREATE TABLE IF NOT EXISTS avatar_instruction_versions (
    id            TEXT PRIMARY KEY,
    avatar_id     TEXT NOT NULL REFERENCES avatars(id) ON DELETE CASCADE,
    workspace_id  TEXT NOT NULL,
    version       INTEGER NOT NULL,
    instructions  TEXT NOT NULL,
    changed_by    TEXT,
    change_note   TEXT,
    created_at    TEXT NOT NULL,
    UNIQUE (avatar_id, version)
  );
  CREATE INDEX IF NOT EXISTS avatar_instruction_versions_avatar_idx
    ON avatar_instruction_versions(avatar_id, version DESC);

  CREATE TABLE IF NOT EXISTS avatar_teams (
    id              TEXT PRIMARY KEY,
    workspace_id    TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    name            TEXT NOT NULL,
    description     TEXT NOT NULL DEFAULT '',
    lead_avatar_id  TEXT,
    created_by      TEXT,
    created_at      TEXT NOT NULL,
    updated_at      TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS avatar_teams_workspace_idx ON avatar_teams(workspace_id, created_at);

  CREATE TABLE IF NOT EXISTS avatar_team_members (
    team_id       TEXT NOT NULL REFERENCES avatar_teams(id) ON DELETE CASCADE,
    avatar_id     TEXT NOT NULL REFERENCES avatars(id) ON DELETE CASCADE,
    workspace_id  TEXT NOT NULL,
    member_role   TEXT NOT NULL DEFAULT 'specialist' CHECK (member_role IN ('captain','specialist')),
    joined_at     TEXT NOT NULL,
    PRIMARY KEY (team_id, avatar_id)
  );
  CREATE INDEX IF NOT EXISTS avatar_team_members_avatar_idx ON avatar_team_members(avatar_id);

  CREATE TABLE IF NOT EXISTS avatar_team_messages (
    id                TEXT PRIMARY KEY,
    team_id           TEXT NOT NULL REFERENCES avatar_teams(id) ON DELETE CASCADE,
    workspace_id      TEXT NOT NULL,
    sender_avatar_id  TEXT,
    sender_user_id    TEXT,
    content           TEXT NOT NULL,
    mentions_json     TEXT NOT NULL DEFAULT '[]',
    task_id           TEXT,
    created_at        TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS avatar_team_messages_team_idx ON avatar_team_messages(team_id, created_at);

  CREATE TABLE IF NOT EXISTS avatar_tasks (
    id                TEXT PRIMARY KEY,
    workspace_id      TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    team_id           TEXT,
    avatar_id         TEXT,
    title             TEXT NOT NULL,
    description       TEXT NOT NULL DEFAULT '',
    status            TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','working','waiting','complete','failed','cancelled')),
    created_by        TEXT,
    creator_type      TEXT NOT NULL DEFAULT 'user' CHECK (creator_type IN ('user','avatar')),
    source_message_id TEXT,
    created_at        TEXT NOT NULL,
    updated_at        TEXT NOT NULL,
    completed_at      TEXT
  );
  CREATE INDEX IF NOT EXISTS avatar_tasks_workspace_idx ON avatar_tasks(workspace_id, created_at DESC);
  CREATE INDEX IF NOT EXISTS avatar_tasks_assignee_idx ON avatar_tasks(workspace_id, avatar_id, status);

  CREATE TABLE IF NOT EXISTS runners (
    id                 TEXT PRIMARY KEY,
    workspace_id       TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    name               TEXT NOT NULL,
    status             TEXT NOT NULL DEFAULT 'online' CHECK (status IN ('online','busy','offline','disabled')),
    capabilities_json  TEXT NOT NULL DEFAULT '[]',
    last_heartbeat_at  TEXT,
    created_by         TEXT,
    created_at         TEXT NOT NULL,
    updated_at         TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS runners_workspace_idx ON runners(workspace_id, created_at);
  `,
  `
  -- Avatars Wave 2: routines bind to an Avatar, and each Avatar can own one or
  -- more registered computers (local worktree, container or remote host).
  -- Additive and forward-only.
  ALTER TABLE automations ADD COLUMN avatar_id TEXT;
  CREATE INDEX IF NOT EXISTS automations_avatar_idx ON automations(workspace_id, avatar_id);

  CREATE TABLE IF NOT EXISTS avatar_computers (
    id                 TEXT PRIMARY KEY,
    workspace_id       TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    avatar_id          TEXT NOT NULL REFERENCES avatars(id) ON DELETE CASCADE,
    label              TEXT NOT NULL,
    kind               TEXT NOT NULL DEFAULT 'worktree' CHECK (kind IN ('worktree','local','docker','remote')),
    status             TEXT NOT NULL DEFAULT 'offline' CHECK (status IN ('offline','ready','busy','takeover')),
    root_path          TEXT,
    capabilities_json  TEXT NOT NULL DEFAULT '[]',
    last_seen_at       TEXT,
    takeover_by        TEXT,
    takeover_at        TEXT,
    created_at         TEXT NOT NULL,
    updated_at         TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS avatar_computers_avatar_idx
    ON avatar_computers(workspace_id, avatar_id, created_at);
  `,
  `
  -- Avatars Wave 3: single-slot relay loops on the durable runner. A relay owns
  -- a best verified artifact and score ledger; every leg is one automation_run
  -- claimed under the existing fenced lease. Additive and forward-only.
  ALTER TABLE automations ADD COLUMN kind TEXT NOT NULL DEFAULT 'routine';
  ALTER TABLE automation_runs ADD COLUMN relay_leg_id TEXT;
  CREATE INDEX IF NOT EXISTS automation_runs_relay_leg_idx
    ON automation_runs(workspace_id, relay_leg_id);

  CREATE TABLE IF NOT EXISTS avatar_relays (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    avatar_id TEXT,
    name TEXT NOT NULL,
    goal_prompt TEXT NOT NULL,
    direction TEXT NOT NULL DEFAULT 'minimize' CHECK (direction IN ('minimize','maximize')),
    evaluator_cmd TEXT NOT NULL,
    evaluator_args_json TEXT NOT NULL DEFAULT '[]',
    artifact_path TEXT NOT NULL DEFAULT 'artifact.txt',
    target_score REAL,
    best_score REAL,
    best_artifact TEXT,
    best_sha256 TEXT,
    budget_cents INTEGER NOT NULL DEFAULT 0,
    spent_cents INTEGER NOT NULL DEFAULT 0,
    leg_budget_cents INTEGER NOT NULL DEFAULT 0,
    max_legs INTEGER NOT NULL DEFAULT 6,
    legs_used INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'active'
      CHECK (status IN ('active','target_hit','completed','parked','failed','cancelled')),
    created_by TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS avatar_relays_workspace_idx
    ON avatar_relays(workspace_id, created_at DESC);

  CREATE TABLE IF NOT EXISTS avatar_relay_legs (
    id TEXT PRIMARY KEY,
    relay_id TEXT NOT NULL REFERENCES avatar_relays(id) ON DELETE CASCADE,
    workspace_id TEXT NOT NULL,
    leg_number INTEGER NOT NULL,
    slot_index INTEGER NOT NULL DEFAULT 0,
    run_id TEXT,
    status TEXT NOT NULL DEFAULT 'queued'
      CHECK (status IN ('queued','claimed','running','scored','promoted','rejected','failed','cancelled')),
    base_score REAL,
    base_artifact TEXT,
    base_sha256 TEXT,
    target_score REAL,
    result_score REAL,
    result_artifact TEXT,
    result_sha256 TEXT,
    verdict TEXT,
    error TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    finished_at TEXT,
    UNIQUE (relay_id, leg_number)
  );
  CREATE INDEX IF NOT EXISTS avatar_relay_legs_run_idx
    ON avatar_relay_legs(workspace_id, run_id);

  CREATE TABLE IF NOT EXISTS avatar_relay_events (
    id TEXT PRIMARY KEY,
    relay_id TEXT NOT NULL REFERENCES avatar_relays(id) ON DELETE CASCADE,
    workspace_id TEXT NOT NULL,
    seq INTEGER NOT NULL,
    kind TEXT NOT NULL,
    data_json TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL,
    UNIQUE (relay_id, seq)
  );
  CREATE INDEX IF NOT EXISTS avatar_relay_events_relay_idx
    ON avatar_relay_events(relay_id, seq);
  `,
  `-- @foreign-keys-off
  -- Avatars Wave 4 (AV2): multi-slot swarm relays. Adds lane slots, tiered
  -- targets/directions, per-lane best artifact tracking, approval-gated start
  -- state and deterministic fan-in pointers. The relay table is rebuilt to
  -- widen the status CHECK; foreign keys are disabled by the migration runner
  -- for this rebuild only and re-validated before commit. Forward-only.
  CREATE TABLE avatar_relays_next (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    avatar_id TEXT,
    name TEXT NOT NULL,
    goal_prompt TEXT NOT NULL,
    direction TEXT NOT NULL DEFAULT 'minimize' CHECK (direction IN ('minimize','maximize')),
    evaluator_cmd TEXT NOT NULL,
    evaluator_args_json TEXT NOT NULL DEFAULT '[]',
    artifact_path TEXT NOT NULL DEFAULT 'artifact.txt',
    target_score REAL,
    best_score REAL,
    best_artifact TEXT,
    best_sha256 TEXT,
    best_leg_id TEXT,
    best_slot_index INTEGER,
    budget_cents INTEGER NOT NULL DEFAULT 0,
    spent_cents INTEGER NOT NULL DEFAULT 0,
    leg_budget_cents INTEGER NOT NULL DEFAULT 0,
    max_legs INTEGER NOT NULL DEFAULT 6,
    legs_used INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'active'
      CHECK (status IN ('active','awaiting_approval','paused','target_hit','completed','parked','failed','cancelled')),
    mode TEXT NOT NULL DEFAULT 'single' CHECK (mode IN ('single','swarm')),
    slot_count INTEGER NOT NULL DEFAULT 1,
    max_concurrent_legs INTEGER NOT NULL DEFAULT 0,
    created_by TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    started_at TEXT,
    applied_at TEXT
  );
  INSERT INTO avatar_relays_next
    (id, workspace_id, avatar_id, name, goal_prompt, direction,
     evaluator_cmd, evaluator_args_json, artifact_path,
     target_score, best_score, best_artifact, best_sha256,
     budget_cents, spent_cents, leg_budget_cents, max_legs, legs_used,
     status, created_by, created_at, updated_at, started_at)
  SELECT
     id, workspace_id, avatar_id, name, goal_prompt, direction,
     evaluator_cmd, evaluator_args_json, artifact_path,
     target_score, best_score, best_artifact, best_sha256,
     budget_cents, spent_cents, leg_budget_cents, max_legs, legs_used,
     status, created_by, created_at, updated_at, created_at
  FROM avatar_relays;
  DROP TABLE avatar_relays;
  ALTER TABLE avatar_relays_next RENAME TO avatar_relays;
  CREATE INDEX IF NOT EXISTS avatar_relays_workspace_idx
    ON avatar_relays(workspace_id, created_at DESC);

  ALTER TABLE avatar_relay_legs ADD COLUMN tier TEXT;

  CREATE TABLE IF NOT EXISTS avatar_relay_slots (
    id TEXT PRIMARY KEY,
    relay_id TEXT NOT NULL REFERENCES avatar_relays(id) ON DELETE CASCADE,
    workspace_id TEXT NOT NULL,
    slot_index INTEGER NOT NULL,
    tier TEXT NOT NULL DEFAULT 'medium' CHECK (tier IN ('tight','medium','bold')),
    direction TEXT NOT NULL DEFAULT 'minimize' CHECK (direction IN ('minimize','maximize')),
    target_score REAL,
    status TEXT NOT NULL DEFAULT 'pending'
      CHECK (status IN ('pending','active','completed','failed','cancelled')),
    legs_used INTEGER NOT NULL DEFAULT 0,
    best_score REAL,
    best_artifact TEXT,
    best_sha256 TEXT,
    last_leg_id TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    finished_at TEXT,
    UNIQUE (relay_id, slot_index)
  );
  CREATE INDEX IF NOT EXISTS avatar_relay_slots_relay_idx
    ON avatar_relay_slots(relay_id, slot_index);
  CREATE INDEX IF NOT EXISTS avatar_relay_slots_workspace_idx
    ON avatar_relay_slots(workspace_id, relay_id);
  `,
  `
  -- Durable side-effect outbox and idempotency keys. Additive and forward-only.
  --
  -- Idempotency keys are stored only as SHA-256 hashes scoped to the workspace
  -- (never the raw caller key). A completed row carries the prior result until
  -- expires_at; a pending row carries a lease so a crashed worker's claim can
  -- be taken over after lease_expires_at. The statements use portable SQL
  -- (composite PRIMARY KEY, UNIQUE, ON CONFLICT DO NOTHING, ISO-8601 TEXT
  -- timestamps) so a future Postgres adapter (not implemented) can reuse the
  -- same shape with $n binds.
  CREATE TABLE IF NOT EXISTS idempotency_keys (
    workspace_id     TEXT NOT NULL,
    scope            TEXT NOT NULL,
    key_hash         TEXT NOT NULL,
    request_hash     TEXT NOT NULL,
    status           TEXT NOT NULL CHECK (status IN ('pending','completed')),
    lease_expires_at TEXT,
    response_json    TEXT,
    expires_at       TEXT NOT NULL,
    created_at       TEXT NOT NULL,
    updated_at       TEXT NOT NULL,
    PRIMARY KEY (workspace_id, scope, key_hash)
  );
  CREATE INDEX IF NOT EXISTS idempotency_keys_expires_idx ON idempotency_keys(expires_at);

  CREATE TABLE IF NOT EXISTS durable_outbox (
    id                   TEXT PRIMARY KEY,
    workspace_id         TEXT NOT NULL,
    run_id               TEXT REFERENCES automation_runs(id) ON DELETE SET NULL,
    kind                 TEXT NOT NULL,
    idempotency_key_hash TEXT NOT NULL,
    payload_json         TEXT NOT NULL DEFAULT '{}',
    status               TEXT NOT NULL DEFAULT 'pending'
      CHECK (status IN ('pending','processing','delivered','failed')),
    attempts             INTEGER NOT NULL DEFAULT 0,
    max_attempts         INTEGER NOT NULL DEFAULT 5,
    available_at         TEXT NOT NULL,
    lease_owner          TEXT,
    lease_token_hash     TEXT,
    lease_expires_at     TEXT,
    last_error           TEXT,
    result_json          TEXT,
    created_at           TEXT NOT NULL,
    updated_at           TEXT NOT NULL,
    delivered_at         TEXT,
    UNIQUE (workspace_id, idempotency_key_hash)
  );
  CREATE INDEX IF NOT EXISTS durable_outbox_claim_idx
    ON durable_outbox(status, available_at, created_at);
  CREATE INDEX IF NOT EXISTS durable_outbox_workspace_idx
    ON durable_outbox(workspace_id, status, created_at);
  `,
  `
  -- Avatars Wave 4 (connected devices): widen the computer registry into a
  -- device registry with device kinds, canonical states, structured
  -- capabilities, owner scoping, leases and sanitized connection references.
  -- Existing rows are preserved; legacy 'ready' becomes 'online'.
  CREATE TABLE avatar_computers_v4 (
    id                 TEXT PRIMARY KEY,
    workspace_id       TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    avatar_id          TEXT NOT NULL REFERENCES avatars(id) ON DELETE CASCADE,
    owner_id           TEXT,
    label              TEXT NOT NULL,
    kind               TEXT NOT NULL DEFAULT 'worktree'
      CHECK (kind IN ('worktree','local','docker','remote','laptop','workstation','server','gpu','robot')),
    status             TEXT NOT NULL DEFAULT 'offline'
      CHECK (status IN ('offline','online','busy','takeover','revoked')),
    root_path          TEXT,
    capabilities_json  TEXT NOT NULL DEFAULT '[]',
    arch               TEXT,
    gpu                TEXT,
    tools_json         TEXT NOT NULL DEFAULT '[]',
    last_seen_at       TEXT,
    lease_owner        TEXT,
    lease_expires_at   TEXT,
    takeover_by        TEXT,
    takeover_at        TEXT,
    revoked_at         TEXT,
    connection_json    TEXT,
    created_at         TEXT NOT NULL,
    updated_at         TEXT NOT NULL
  );
  INSERT INTO avatar_computers_v4
    (id, workspace_id, avatar_id, owner_id, label, kind, status, root_path,
     capabilities_json, arch, gpu, tools_json, last_seen_at, lease_owner,
     lease_expires_at, takeover_by, takeover_at, revoked_at, connection_json,
     created_at, updated_at)
  SELECT id, workspace_id, avatar_id, NULL, label, kind,
         CASE status WHEN 'ready' THEN 'online' ELSE status END,
         root_path, capabilities_json, NULL, NULL, '[]', last_seen_at, NULL,
         NULL, takeover_by, takeover_at, NULL, NULL, created_at, updated_at
    FROM avatar_computers;
  DROP TABLE avatar_computers;
  ALTER TABLE avatar_computers_v4 RENAME TO avatar_computers;
  CREATE INDEX IF NOT EXISTS avatar_computers_avatar_idx
    ON avatar_computers(workspace_id, avatar_id, created_at);
  `,
  `
  -- Durable waits and signals for automation runs: a run can park in a
  -- waiting state with a named signal or approval wait, resume without
  -- consuming an attempt, and receive idempotent signals. The run table is
  -- rebuilt because SQLite cannot widen a CHECK constraint in place; the
  -- migration runner disables foreign keys with legacy ALTER semantics so
  -- dependent tables keep pointing at the rebuilt table.
  ALTER TABLE automation_runs RENAME TO automation_runs_legacy;

  CREATE TABLE automation_runs (
    id            TEXT PRIMARY KEY,
    automation_id TEXT NOT NULL REFERENCES automations(id) ON DELETE CASCADE,
    workspace_id  TEXT NOT NULL,
    status        TEXT NOT NULL CHECK (status IN ('queued','running','waiting','succeeded','failed','skipped','cancelled')),
    "trigger"     TEXT NOT NULL CHECK ("trigger" IN ('schedule','manual','webhook')),
    run_id        TEXT,
    error         TEXT,
    created_at    TEXT NOT NULL,
    started_at    TEXT,
    finished_at   TEXT,
    attempt       INTEGER NOT NULL DEFAULT 0,
    max_attempts  INTEGER NOT NULL DEFAULT 3,
    lease_owner   TEXT,
    lease_token_hash TEXT,
    lease_expires_at TEXT,
    heartbeat_at  TEXT,
    next_attempt_at TEXT,
    checkpoint_json TEXT,
    checkpoint_seq INTEGER NOT NULL DEFAULT 0,
    updated_at    TEXT,
    relay_leg_id  TEXT,
    resume_without_attempt INTEGER NOT NULL DEFAULT 0,
    wait_result_json TEXT
  );

  INSERT INTO automation_runs (
    id, automation_id, workspace_id, status, "trigger", run_id, error,
    created_at, started_at, finished_at, attempt, max_attempts, lease_owner,
    lease_token_hash, lease_expires_at, heartbeat_at, next_attempt_at,
    checkpoint_json, checkpoint_seq, updated_at, relay_leg_id
  )
  SELECT
    id, automation_id, workspace_id, status, "trigger", run_id, error,
    created_at, started_at, finished_at, attempt, max_attempts, lease_owner,
    lease_token_hash, lease_expires_at, heartbeat_at, next_attempt_at,
    checkpoint_json, checkpoint_seq, updated_at, relay_leg_id
  FROM automation_runs_legacy;

  DROP TABLE automation_runs_legacy;

  CREATE INDEX IF NOT EXISTS automation_runs_workspace_created_idx ON automation_runs(workspace_id, created_at);
  CREATE INDEX IF NOT EXISTS automation_runs_automation_created_idx ON automation_runs(automation_id, created_at);
  CREATE INDEX IF NOT EXISTS automation_runs_claim_idx ON automation_runs(workspace_id, status, next_attempt_at);
  CREATE INDEX IF NOT EXISTS automation_runs_relay_leg_idx ON automation_runs(workspace_id, relay_leg_id);

  CREATE TABLE IF NOT EXISTS automation_run_waits (
    id            TEXT PRIMARY KEY,
    run_id        TEXT NOT NULL REFERENCES automation_runs(id) ON DELETE CASCADE,
    workspace_id  TEXT NOT NULL,
    signal        TEXT NOT NULL,
    kind          TEXT NOT NULL DEFAULT 'signal' CHECK (kind IN ('signal','approval')),
    approval_id   TEXT,
    status        TEXT NOT NULL DEFAULT 'waiting' CHECK (status IN ('waiting','resumed','expired','cancelled','refused')),
    resolution    TEXT,
    payload_json  TEXT NOT NULL DEFAULT '{}',
    result_json   TEXT,
    expires_at    TEXT NOT NULL,
    created_at    TEXT NOT NULL,
    resolved_at   TEXT
  );
  CREATE INDEX IF NOT EXISTS automation_run_waits_run_idx ON automation_run_waits(run_id, created_at);
  CREATE INDEX IF NOT EXISTS automation_run_waits_workspace_idx ON automation_run_waits(workspace_id, status);
  CREATE INDEX IF NOT EXISTS automation_run_waits_expiry_idx ON automation_run_waits(status, expires_at);
  CREATE INDEX IF NOT EXISTS automation_run_waits_approval_idx ON automation_run_waits(workspace_id, approval_id);
  CREATE UNIQUE INDEX IF NOT EXISTS automation_run_waits_active_idx ON automation_run_waits(run_id) WHERE status = 'waiting';

  CREATE TABLE IF NOT EXISTS automation_run_signals (
    id              TEXT PRIMARY KEY,
    workspace_id    TEXT NOT NULL,
    run_id          TEXT NOT NULL REFERENCES automation_runs(id) ON DELETE CASCADE,
    wait_id         TEXT NOT NULL REFERENCES automation_run_waits(id) ON DELETE CASCADE,
    signal          TEXT NOT NULL,
    idempotency_key TEXT NOT NULL,
    payload_json    TEXT NOT NULL DEFAULT '{}',
    outcome         TEXT NOT NULL CHECK (outcome IN ('resumed','terminated','expired')),
    created_at      TEXT NOT NULL,
    UNIQUE (workspace_id, idempotency_key)
  );
  CREATE INDEX IF NOT EXISTS automation_run_signals_run_idx ON automation_run_signals(run_id, created_at);
  `,
  `
  -- Avatars AV3: per-role model overrides on Avatars and a per-step cost
  -- ledger keyed by avatar/run. Additive and forward-only.
  ALTER TABLE avatars ADD COLUMN role_models_json TEXT NOT NULL DEFAULT '{}';

  CREATE TABLE IF NOT EXISTS avatar_cost_ledger (
    id             TEXT PRIMARY KEY,
    workspace_id   TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    avatar_id      TEXT,
    run_id         TEXT,
    session_id     TEXT,
    role           TEXT NOT NULL DEFAULT 'writer',
    model          TEXT NOT NULL,
    provider       TEXT NOT NULL DEFAULT 'unknown',
    input_tokens   INTEGER NOT NULL DEFAULT 0,
    output_tokens  INTEGER NOT NULL DEFAULT 0,
    cached_tokens  INTEGER NOT NULL DEFAULT 0,
    cost_usd       REAL,
    pricing        TEXT NOT NULL DEFAULT 'unknown'
      CHECK (pricing IN ('known','free','estimated','unknown')),
    created_at     TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS avatar_cost_ledger_workspace_idx
    ON avatar_cost_ledger(workspace_id, created_at DESC);
  CREATE INDEX IF NOT EXISTS avatar_cost_ledger_run_idx
    ON avatar_cost_ledger(workspace_id, run_id);
  CREATE INDEX IF NOT EXISTS avatar_cost_ledger_avatar_idx
    ON avatar_cost_ledger(workspace_id, avatar_id);
  `,
  `
  -- Dirgha Spend wiring: hierarchical team budgets and the relay leg spend
  -- reservation binding. Additive and forward-only.
  ALTER TABLE avatar_teams ADD COLUMN budget_cents INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE avatar_teams ADD COLUMN spent_cents INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE avatar_relay_legs ADD COLUMN spend_reservation_id TEXT;
  CREATE INDEX IF NOT EXISTS avatar_relay_legs_spend_idx
    ON avatar_relay_legs(workspace_id, spend_reservation_id);
  `,
  `
  -- Priority/fairness scheduler (DI3): per-run priority and required runner
  -- capabilities, per-automation defaults, and per-workspace scheduler
  -- settings (weight, concurrency cap, weighted-fair virtual runtime and
  -- starvation streak). Additive and forward-only.
  ALTER TABLE automations ADD COLUMN priority INTEGER NOT NULL DEFAULT 1;
  ALTER TABLE automations ADD COLUMN required_capabilities_json TEXT NOT NULL DEFAULT '[]';
  ALTER TABLE automation_runs ADD COLUMN priority INTEGER NOT NULL DEFAULT 1;
  ALTER TABLE automation_runs ADD COLUMN required_capabilities_json TEXT NOT NULL DEFAULT '[]';

  CREATE INDEX IF NOT EXISTS automation_runs_scheduler_idx
    ON automation_runs(workspace_id, status, priority DESC, created_at ASC);

  CREATE TABLE IF NOT EXISTS workspace_scheduler_settings (
    workspace_id          TEXT PRIMARY KEY REFERENCES workspaces(id) ON DELETE CASCADE,
    weight                INTEGER NOT NULL DEFAULT 1 CHECK (weight >= 1),
    max_concurrent_runs   INTEGER NOT NULL DEFAULT 0 CHECK (max_concurrent_runs >= 0),
    virtual_runtime       REAL NOT NULL DEFAULT 0,
    priority_streak       INTEGER NOT NULL DEFAULT 0 CHECK (priority_streak >= 0),
    updated_at            TEXT NOT NULL
  );
  `,
  `
  -- Avatars Wave 5: connector event triggers. A webhook routine subscribes to
  -- a connector provider; inbound provider events are signature-verified,
  -- normalized, deduped per trigger+provider event id, and queued as one
  -- automation run (with the normalized event in the run journal). The
  -- signing secret is stored encrypted; only its hash is indexed. Additive
  -- and forward-only.
  CREATE TABLE IF NOT EXISTS automation_event_triggers (
    id                        TEXT PRIMARY KEY,
    automation_id             TEXT NOT NULL REFERENCES automations(id) ON DELETE CASCADE,
    workspace_id              TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    provider                  TEXT NOT NULL
      CHECK (provider IN ('gitlab','linear','jira','datadog','sentry','grafana')),
    event_types_json          TEXT NOT NULL DEFAULT '[]',
    signing_secret_ciphertext TEXT NOT NULL,
    signing_secret_hash       TEXT NOT NULL,
    enabled                   INTEGER NOT NULL DEFAULT 1,
    created_by                TEXT NOT NULL,
    created_at                TEXT NOT NULL,
    updated_at                TEXT NOT NULL,
    UNIQUE (automation_id, provider)
  );
  CREATE INDEX IF NOT EXISTS automation_event_triggers_workspace_idx
    ON automation_event_triggers(workspace_id, provider);

  CREATE TABLE IF NOT EXISTS automation_event_deliveries (
    id                  TEXT PRIMARY KEY,
    trigger_id          TEXT NOT NULL REFERENCES automation_event_triggers(id) ON DELETE CASCADE,
    workspace_id        TEXT NOT NULL,
    provider            TEXT NOT NULL,
    provider_event_id   TEXT NOT NULL,
    internal_event_type TEXT NOT NULL,
    payload_digest      TEXT NOT NULL,
    automation_run_id   TEXT,
    received_at         TEXT NOT NULL,
    UNIQUE (trigger_id, provider_event_id)
  );
  CREATE INDEX IF NOT EXISTS automation_event_deliveries_workspace_idx
    ON automation_event_deliveries(workspace_id, received_at);
  `,
  `
  -- UN4: canonical approval fields, idempotent decisions, step-up metadata,
  -- cancellation, and the append-only approval audit chain. Additive only.
  ALTER TABLE approvals ADD COLUMN kind TEXT NOT NULL DEFAULT 'tool_action';
  ALTER TABLE approvals ADD COLUMN risk_level TEXT NOT NULL DEFAULT 'medium';
  ALTER TABLE approvals ADD COLUMN resource_summary TEXT;
  ALTER TABLE approvals ADD COLUMN diff_ref TEXT;
  ALTER TABLE approvals ADD COLUMN context_ref TEXT;
  ALTER TABLE approvals ADD COLUMN requester_kind TEXT NOT NULL DEFAULT 'agent';
  ALTER TABLE approvals ADD COLUMN requester_label TEXT;
  ALTER TABLE approvals ADD COLUMN step_up_required INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE approvals ADD COLUMN step_up_methods_json TEXT;
  ALTER TABLE approvals ADD COLUMN decision_idempotency_key TEXT;
  ALTER TABLE approvals ADD COLUMN decision_step_up_json TEXT;
  ALTER TABLE approvals ADD COLUMN cancelled_at TEXT;
  ALTER TABLE approvals ADD COLUMN cancelled_by TEXT;
  ALTER TABLE approvals ADD COLUMN cancel_reason TEXT;
  ALTER TABLE approvals ADD COLUMN cancel_idempotency_key TEXT;
  ALTER TABLE approvals ADD COLUMN audit_ref TEXT;
  ALTER TABLE approvals ADD COLUMN receipt_ref TEXT;
  ALTER TABLE approvals ADD COLUMN record_digest TEXT;
  CREATE INDEX IF NOT EXISTS approvals_workspace_kind_idx ON approvals(workspace_id, kind);

  CREATE TABLE IF NOT EXISTS approval_audit (
    id              TEXT PRIMARY KEY,
    workspace_id    TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    approval_id     TEXT NOT NULL,
    action          TEXT NOT NULL CHECK (action IN ('approve','deny','cancel','expire')),
    actor           TEXT NOT NULL,
    decision_status TEXT NOT NULL,
    reason          TEXT,
    idempotency_key TEXT,
    audit_ref       TEXT NOT NULL,
    receipt_ref     TEXT,
    payload_json    TEXT NOT NULL,
    prev_hash       TEXT NOT NULL,
    entry_hash      TEXT NOT NULL,
    created_at      TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS approval_audit_workspace_idx
    ON approval_audit(workspace_id, created_at);
  CREATE INDEX IF NOT EXISTS approval_audit_approval_idx
    ON approval_audit(approval_id, created_at);
  CREATE TRIGGER IF NOT EXISTS approval_audit_append_only_update
  BEFORE UPDATE ON approval_audit
  BEGIN
    SELECT RAISE(ABORT, 'approval audit is append-only');
  END;
  CREATE TRIGGER IF NOT EXISTS approval_audit_append_only_delete
  BEFORE DELETE ON approval_audit
  BEGIN
    SELECT RAISE(ABORT, 'approval audit is append-only');
  END;
  `,
  `
  -- Shared projects / multiplayer (AV14): presence with expiry, threaded
  -- comments on Avatar/relay runs and steps, queued steer messages and an
  -- append-only audit log. Every row is workspace-scoped. Additive and
  -- forward-only.
  CREATE TABLE IF NOT EXISTS shared_project_comments (
    id             TEXT PRIMARY KEY,
    workspace_id   TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    run_id         TEXT NOT NULL REFERENCES automation_runs(id) ON DELETE CASCADE,
    target_kind    TEXT NOT NULL CHECK (target_kind IN ('run','step')),
    step_id        TEXT,
    reply_to       TEXT,
    body           TEXT NOT NULL,
    author_user_id TEXT NOT NULL,
    created_at     TEXT NOT NULL,
    updated_at     TEXT,
    edited_at      TEXT,
    deleted_at     TEXT,
    deleted_by     TEXT
  );
  CREATE INDEX IF NOT EXISTS shared_project_comments_workspace_idx
    ON shared_project_comments(workspace_id, created_at DESC);
  CREATE INDEX IF NOT EXISTS shared_project_comments_run_idx
    ON shared_project_comments(run_id, created_at ASC);

  CREATE TABLE IF NOT EXISTS shared_project_steers (
    id             TEXT PRIMARY KEY,
    workspace_id   TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    run_id         TEXT NOT NULL REFERENCES automation_runs(id) ON DELETE CASCADE,
    body           TEXT NOT NULL,
    author_user_id TEXT NOT NULL,
    status         TEXT NOT NULL DEFAULT 'queued'
      CHECK (status IN ('queued','delivered','cancelled')),
    created_at     TEXT NOT NULL,
    delivered_at   TEXT,
    delivered_by   TEXT,
    cancelled_at   TEXT
  );
  CREATE INDEX IF NOT EXISTS shared_project_steers_run_idx
    ON shared_project_steers(workspace_id, run_id, created_at ASC);

  CREATE TABLE IF NOT EXISTS shared_project_presence (
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    user_id      TEXT NOT NULL,
    surface      TEXT NOT NULL CHECK (surface IN ('desktop','web','cli','mobile')),
    target_kind  TEXT NOT NULL CHECK (target_kind IN ('project','run')),
    target_id    TEXT NOT NULL DEFAULT '',
    last_seen_at TEXT NOT NULL,
    expires_at   TEXT NOT NULL,
    PRIMARY KEY (workspace_id, user_id, surface, target_kind, target_id)
  );
  CREATE INDEX IF NOT EXISTS shared_project_presence_workspace_idx
    ON shared_project_presence(workspace_id, expires_at);

  CREATE TABLE IF NOT EXISTS shared_project_audit (
    id             TEXT PRIMARY KEY,
    workspace_id   TEXT NOT NULL,
    actor_user_id  TEXT,
    actor_email    TEXT,
    action         TEXT NOT NULL,
    target_kind    TEXT NOT NULL,
    target_id      TEXT,
    data_json      TEXT NOT NULL DEFAULT '{}',
    created_at     TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS shared_project_audit_workspace_idx
    ON shared_project_audit(workspace_id, created_at DESC);
  CREATE TRIGGER IF NOT EXISTS shared_project_audit_append_only_update
  BEFORE UPDATE ON shared_project_audit
  BEGIN
    SELECT RAISE(ABORT, 'shared project audit is append-only');
  END;
  CREATE TRIGGER IF NOT EXISTS shared_project_audit_append_only_delete
  BEFORE DELETE ON shared_project_audit
  BEGIN
    SELECT RAISE(ABORT, 'shared project audit is append-only');
  END;
  `,
  `
  -- Durable timers, run deadlines/max-runtime and explicit cron catch-up.
  -- Timers are one-shot rows persisted in SQLite so a restart cannot lose a
  -- pending fire; a duplicate tick or idempotency key fires exactly once.
  -- Additive and forward-only.
  ALTER TABLE automations ADD COLUMN catch_up_policy TEXT NOT NULL DEFAULT 'once';
  ALTER TABLE automation_runs ADD COLUMN max_runtime_ms INTEGER NOT NULL DEFAULT 900000;
  ALTER TABLE automation_runs ADD COLUMN deadline_at TEXT;
  ALTER TABLE automation_runs ADD COLUMN scheduled_for TEXT;
  CREATE INDEX IF NOT EXISTS automation_runs_deadline_idx
    ON automation_runs(status, deadline_at);
  CREATE UNIQUE INDEX IF NOT EXISTS automation_runs_scheduled_idx
    ON automation_runs(automation_id, scheduled_for) WHERE scheduled_for IS NOT NULL;

  CREATE TABLE IF NOT EXISTS automation_timers (
    id              TEXT PRIMARY KEY,
    workspace_id    TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    automation_id   TEXT NOT NULL REFERENCES automations(id) ON DELETE CASCADE,
    fire_at         TEXT NOT NULL,
    status          TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','fired','cancelled')),
    fired_at        TEXT,
    payload_json    TEXT NOT NULL DEFAULT '{}',
    idempotency_key TEXT,
    created_by      TEXT,
    created_at      TEXT NOT NULL,
    updated_at      TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS automation_timers_due_idx
    ON automation_timers(status, fire_at);
  CREATE INDEX IF NOT EXISTS automation_timers_workspace_idx
    ON automation_timers(workspace_id, created_at DESC);
  CREATE UNIQUE INDEX IF NOT EXISTS automation_timers_idempotency_idx
    ON automation_timers(workspace_id, idempotency_key) WHERE idempotency_key IS NOT NULL;
  `,
  `
  -- Mobile pairing (M8): short-lived, single-use pairing codes and the paired
  -- devices they create. Only the SHA-256 of a code's secret half is stored;
  -- the raw code is returned once to the caller that created it.
  CREATE TABLE IF NOT EXISTS pairing_codes (
    id                  TEXT PRIMARY KEY,
    code_hash           TEXT NOT NULL,
    user_id             TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    device_name         TEXT NOT NULL,
    platform            TEXT,
    created_at          TEXT NOT NULL,
    expires_at          TEXT NOT NULL,
    redeemed_at         TEXT,
    redeemed_session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL,
    failed_attempts     INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS pairing_codes_user_idx ON pairing_codes(user_id, created_at DESC);

  CREATE TABLE IF NOT EXISTS paired_devices (
    id           TEXT PRIMARY KEY,
    user_id      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name         TEXT NOT NULL,
    platform     TEXT,
    session_id   TEXT REFERENCES sessions(id) ON DELETE SET NULL,
    push_token   TEXT,
    created_at   TEXT NOT NULL,
    last_seen_at TEXT NOT NULL,
    revoked_at   TEXT
  );
  CREATE INDEX IF NOT EXISTS paired_devices_user_idx ON paired_devices(user_id, created_at DESC);
  CREATE UNIQUE INDEX IF NOT EXISTS paired_devices_session_idx ON paired_devices(session_id);
  `,
  `
  -- Persistent rate-limit buckets. One row per recorded attempt, so the
  -- sliding-window semantics are unchanged: a hit only counts while
  -- hit_at_ms + window is in the future. expires_at_ms is stored at write time
  -- because different buckets carry different windows, and it makes pruning a
  -- single indexed range delete. Rows are addressed by a namespaced bucket key
  -- ("slice.endpoint:client") and never by user content.
  CREATE TABLE IF NOT EXISTS rate_limit_hits (
    bucket_key    TEXT NOT NULL,
    hit_at_ms     INTEGER NOT NULL,
    expires_at_ms INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS rate_limit_hits_bucket_idx ON rate_limit_hits(bucket_key, hit_at_ms);
  CREATE INDEX IF NOT EXISTS rate_limit_hits_expiry_idx ON rate_limit_hits(expires_at_ms);

  -- One row per retention batch that actually deleted something, so an
  -- operator can reconstruct what an automatic sweep removed and under which
  -- cutoff. The journal itself is never pruned by the sweep.
  CREATE TABLE IF NOT EXISTS retention_journal (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    table_name  TEXT NOT NULL,
    cutoff_iso  TEXT NOT NULL,
    deleted     INTEGER NOT NULL,
    ran_at      TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS retention_journal_ran_idx ON retention_journal(ran_at);

  -- Generated audit-export artifacts. A newer export for the same workspace
  -- rotates the previous artifact (rotated_at set); only rotated artifacts are
  -- ever retention-eligible. The payload is the exact bytes handed to the
  -- caller so an operator can prove what was exported after the row is gone
  -- from the live API surface. Rows without a rotation and unexpired rows are
  -- never deleted.
  CREATE TABLE IF NOT EXISTS audit_export_artifacts (
    id           TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    format       TEXT NOT NULL CHECK (format IN ('json','ndjson')),
    body_digest  TEXT NOT NULL,
    generated_at TEXT NOT NULL,
    rotated_at   TEXT,
    payload      TEXT
  );
  CREATE INDEX IF NOT EXISTS audit_export_artifacts_ws_idx
    ON audit_export_artifacts(workspace_id, generated_at);
  CREATE INDEX IF NOT EXISTS audit_export_artifacts_rotated_idx
    ON audit_export_artifacts(rotated_at, generated_at);
  `,
  `
  -- Persistent failed-login lockout. One row per normalized bucket key
  -- ("email:<normalized>" or "ip:<normalized>"); the row is rewritten on every
  -- failed attempt and deleted on a successful login or once its window and
  -- lockout have both elapsed.
  CREATE TABLE IF NOT EXISTS login_lockouts (
    bucket_key            TEXT PRIMARY KEY,
    failure_count         INTEGER NOT NULL,
    window_started_at_ms  INTEGER NOT NULL,
    locked_until_ms       INTEGER NOT NULL,
    updated_at            TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS login_lockouts_until_idx ON login_lockouts(locked_until_ms);

  -- Session-level step-up: when the credential was last re-authenticated and
  -- by which method. Approvals of high-risk records require this to be recent.
  ALTER TABLE sessions ADD COLUMN step_up_at TEXT;
  ALTER TABLE sessions ADD COLUMN step_up_method TEXT;
  `,
  `
  -- m-of-n quorum on the control-plane approval queue. A record carrying
  -- quorum_m/quorum_n stays pending until that many distinct approvers have
  -- voted approve; any deny closes it. Votes are append-only and one per
  -- (approval, approver), so a replay or a duplicate identity cannot count
  -- twice. Additive and forward-only; records without a quorum are unchanged.
  ALTER TABLE approvals ADD COLUMN quorum_m INTEGER;
  ALTER TABLE approvals ADD COLUMN quorum_n INTEGER;

  CREATE TABLE IF NOT EXISTS approval_votes (
    id              TEXT PRIMARY KEY,
    workspace_id    TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    approval_id     TEXT NOT NULL,
    approver_id     TEXT NOT NULL,
    decision        TEXT NOT NULL CHECK (decision IN ('approve','deny')),
    note            TEXT,
    signature       TEXT NOT NULL,
    ticket_json     TEXT,
    step_up_json    TEXT,
    idempotency_key TEXT,
    voted_at        TEXT NOT NULL,
    UNIQUE (approval_id, approver_id)
  );
  CREATE INDEX IF NOT EXISTS approval_votes_approval_idx
    ON approval_votes(approval_id, voted_at);
  CREATE INDEX IF NOT EXISTS approval_votes_ws_idx
    ON approval_votes(workspace_id, voted_at);
  CREATE TRIGGER IF NOT EXISTS approval_votes_append_only_update
  BEFORE UPDATE ON approval_votes
  BEGIN
    SELECT RAISE(ABORT, 'approval votes are append-only');
  END;
  CREATE TRIGGER IF NOT EXISTS approval_votes_append_only_delete
  BEFORE DELETE ON approval_votes
  BEGIN
    SELECT RAISE(ABORT, 'approval votes are append-only');
  END;
  `,
  `
  -- Retention coverage (P3): indexes for the sweeps that remove dead
  -- ephemeral rows and terminal operational records. Additive and idempotent;
  -- no row is rewritten or removed by this migration. Each index matches the
  -- exact predicate the sweep uses, so a batched delete never scans a table.
  CREATE INDEX IF NOT EXISTS sessions_expires_idx ON sessions(expires_at);
  CREATE INDEX IF NOT EXISTS workspace_invites_expires_idx
    ON workspace_invites(expires_at) WHERE accepted_at IS NULL;
  CREATE INDEX IF NOT EXISTS run_shares_expires_idx ON run_shares(expires_at);
  CREATE INDEX IF NOT EXISTS mfa_challenges_expires_idx ON mfa_challenges(expires_at);
  CREATE INDEX IF NOT EXISTS pairing_codes_expires_idx ON pairing_codes(expires_at);
  CREATE INDEX IF NOT EXISTS automation_timers_terminal_idx
    ON automation_timers(status, fire_at) WHERE status IN ('fired','cancelled');
  CREATE INDEX IF NOT EXISTS automation_event_deliveries_received_idx
    ON automation_event_deliveries(received_at);
  CREATE INDEX IF NOT EXISTS billing_webhook_events_received_idx
    ON billing_webhook_events(received_at);
  CREATE INDEX IF NOT EXISTS events_created_idx ON events(created_at);
  CREATE INDEX IF NOT EXISTS avatar_cost_ledger_created_idx ON avatar_cost_ledger(created_at);
  CREATE INDEX IF NOT EXISTS contact_submissions_retention_idx
    ON contact_submissions(created_at) WHERE status <> 'pending';
  -- Approver-ticket metadata on quorum votes. When an approver ring is
  -- configured, an approve vote carries a verified S2 ticket; the exact ticket
  -- stays in ticket_json and the key identity, nonce and format version are
  -- columns so replay is a lookup, not JSON parsing. The partial unique index
  -- is the durable nonce ledger: one ticket can count in exactly one vote,
  -- across approvals. Additive and forward-only; historic votes keep NULLs.
  ALTER TABLE approval_votes ADD COLUMN approver_key_fingerprint TEXT;
  ALTER TABLE approval_votes ADD COLUMN ticket_nonce TEXT;
  ALTER TABLE approval_votes ADD COLUMN ticket_version TEXT;

  CREATE UNIQUE INDEX IF NOT EXISTS approval_votes_ticket_nonce_idx
    ON approval_votes(ticket_nonce) WHERE ticket_nonce IS NOT NULL;
  `,
  `
  -- Runner job leases (G-05). A remote runner claims one queued job and holds
  -- it under a fenced lease — owner, SHA-256 token hash, expiry — the same
  -- fence durable automation runs use. A result is applied only under the
  -- current, unexpired lease token; a stale or superseded token is refused.
  -- A finished row keeps the completing lease's hash, so a duplicate delivery
  -- replays the stored outcome instead of applying a second time. The
  -- idempotency key is unique per workspace, so enqueuing the same job twice
  -- returns the first row. Additive and forward-only.
  CREATE TABLE IF NOT EXISTS runner_jobs (
    id                TEXT PRIMARY KEY,
    workspace_id      TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    runner_id         TEXT REFERENCES runners(id) ON DELETE SET NULL,
    kind              TEXT NOT NULL,
    status            TEXT NOT NULL DEFAULT 'queued'
      CHECK (status IN ('queued','leased','succeeded','failed','cancelled')),
    payload_json      TEXT NOT NULL DEFAULT '{}',
    result_json       TEXT,
    error             TEXT,
    idempotency_key   TEXT NOT NULL,
    attempt           INTEGER NOT NULL DEFAULT 0,
    max_attempts      INTEGER NOT NULL DEFAULT 3,
    lease_owner       TEXT,
    lease_token_hash  TEXT,
    lease_expires_at  TEXT,
    heartbeat_at      TEXT,
    available_at      TEXT,
    created_at        TEXT NOT NULL,
    updated_at        TEXT NOT NULL,
    started_at        TEXT,
    finished_at       TEXT,
    UNIQUE (workspace_id, idempotency_key)
  );
  CREATE INDEX IF NOT EXISTS runner_jobs_claim_idx
    ON runner_jobs(workspace_id, status, available_at, created_at);
  CREATE INDEX IF NOT EXISTS runner_jobs_runner_idx
    ON runner_jobs(workspace_id, runner_id, created_at);

  -- WebAuthn (passkey) step-up. A credential row holds only public material:
  -- the ES256 public key as SPKI DER (base64url), the COSE algorithm and the
  -- authenticator's signature counter. A challenge row is a single-use,
  -- TTL-bound registration or assertion challenge keyed by the SHA-256 of the
  -- challenge value, so reading the database never yields a redeemable one.
  -- Additive and forward-only.
  CREATE TABLE IF NOT EXISTS webauthn_credentials (
    id              TEXT PRIMARY KEY,
    user_id         TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    public_key_spki TEXT NOT NULL,
    algorithm       INTEGER NOT NULL,
    sign_count      INTEGER NOT NULL DEFAULT 0,
    label           TEXT,
    transports      TEXT NOT NULL DEFAULT '[]',
    created_at      TEXT NOT NULL,
    last_used_at    TEXT
  );
  CREATE INDEX IF NOT EXISTS webauthn_credentials_user_idx ON webauthn_credentials(user_id);

  CREATE TABLE IF NOT EXISTS webauthn_challenges (
    token_hash TEXT PRIMARY KEY,
    user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    purpose    TEXT NOT NULL CHECK (purpose IN ('register','step_up')),
    expires_at TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS webauthn_challenges_expires_idx ON webauthn_challenges(expires_at);
  `,
  `
  -- SAML 2.0 single-use assertion IDs. The primary key makes the claim atomic:
  -- a replayed assertion (same ID, even inside a fresh Response) inserts zero
  -- rows and is refused. Expired rows are pruned when the next assertion is
  -- claimed. Additive and forward-only.
  CREATE TABLE IF NOT EXISTS saml_assertions (
    assertion_id TEXT PRIMARY KEY,
    issuer       TEXT NOT NULL,
    subject      TEXT,
    expires_at   TEXT NOT NULL,
    consumed_at  TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS saml_assertions_expiry_idx ON saml_assertions(expires_at);
  `,
  `
  -- ENT-INTEGRATIONS: SIEM export state and per-workspace retention/purge.
  -- Additive and forward-only.

  -- Monotonic per-workspace event sequence for the SIEM export checkpoint.
  -- SQLite rowids are reused after deletes (and restart at 1 when the table
  -- empties), so the checkpoint must never key on rowid. Every event gets a
  -- per-workspace \`seq\` allocated from \`event_sequences\`, which only ever
  -- increases; existing rows are backfilled in rowid order.
  ALTER TABLE events ADD COLUMN seq INTEGER;
  UPDATE events SET seq = (
    SELECT numbered.rn FROM (
      SELECT rowid AS rid, ROW_NUMBER() OVER (PARTITION BY workspace_id ORDER BY rowid) AS rn FROM events
    ) AS numbered WHERE numbered.rid = events.rowid
  );
  CREATE TABLE IF NOT EXISTS event_sequences (
    workspace_id TEXT PRIMARY KEY,
    last_seq     INTEGER NOT NULL DEFAULT 0
  );
  INSERT OR IGNORE INTO event_sequences (workspace_id, last_seq)
    SELECT workspace_id, MAX(seq) FROM events GROUP BY workspace_id;
  CREATE INDEX IF NOT EXISTS events_workspace_seq_idx ON events(workspace_id, seq);

  -- SIEM export: one sink configuration per workspace, a replay-safe
  -- checkpoint (monotonic \`seq\` of the last acknowledged event), and a
  -- dead-letter queue for batches the destination permanently refused.
  CREATE TABLE IF NOT EXISTS siem_configs (
    workspace_id      TEXT PRIMARY KEY REFERENCES workspaces(id) ON DELETE CASCADE,
    enabled           INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0,1)),
    sink_type         TEXT NOT NULL CHECK (sink_type IN ('webhook','syslog')),
    format            TEXT NOT NULL DEFAULT 'json' CHECK (format IN ('json','cef')),
    url               TEXT,
    host              TEXT,
    port              INTEGER,
    transport         TEXT CHECK (transport IS NULL OR transport IN ('tcp','udp','tls')),
    secret_ciphertext TEXT,
    batch_size        INTEGER NOT NULL DEFAULT 100,
    updated_by        TEXT NOT NULL,
    updated_at        TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS siem_checkpoints (
    workspace_id         TEXT PRIMARY KEY REFERENCES workspaces(id) ON DELETE CASCADE,
    last_seq             INTEGER NOT NULL DEFAULT 0,
    last_sequence        INTEGER NOT NULL DEFAULT 0,
    last_event_id        TEXT,
    last_digest          TEXT,
    consecutive_failures INTEGER NOT NULL DEFAULT 0,
    last_error           TEXT,
    last_delivery_at     TEXT,
    updated_at           TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS siem_dead_letters (
    id             TEXT PRIMARY KEY,
    workspace_id   TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    sink_type      TEXT NOT NULL,
    format         TEXT NOT NULL,
    event_ids_json TEXT NOT NULL,
    payload_json   TEXT NOT NULL,
    error          TEXT NOT NULL,
    attempts       INTEGER NOT NULL,
    created_at     TEXT NOT NULL,
    replayed_at    TEXT,
    replay_count   INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS siem_dead_letters_workspace_idx
    ON siem_dead_letters(workspace_id, created_at DESC);

  -- Per-workspace TTL retention policy, legal hold and signed deletion
  -- receipts. A purge deletes only rows older than the policy cutoff, never
  -- while a legal hold is active, and records what it removed.
  CREATE TABLE IF NOT EXISTS workspace_retention_policies (
    workspace_id            TEXT PRIMARY KEY REFERENCES workspaces(id) ON DELETE CASCADE,
    trace_retention_days    INTEGER NOT NULL,
    evidence_retention_days INTEGER NOT NULL,
    run_retention_days      INTEGER NOT NULL,
    scan_retention_days     INTEGER NOT NULL,
    desktop_retention_days  INTEGER NOT NULL,
    backup_retention_days   INTEGER NOT NULL,
    legal_hold              INTEGER NOT NULL DEFAULT 0 CHECK (legal_hold IN (0,1)),
    legal_hold_reason       TEXT,
    legal_hold_set_by       TEXT,
    legal_hold_set_at       TEXT,
    updated_by              TEXT NOT NULL,
    updated_at              TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS deletion_receipts (
    id                  TEXT PRIMARY KEY,
    workspace_id        TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    policy_json         TEXT NOT NULL,
    cutoffs_json        TEXT NOT NULL,
    deleted_json        TEXT NOT NULL,
    total_deleted       INTEGER NOT NULL,
    digest              TEXT NOT NULL,
    signature           TEXT,
    signer_fingerprint  TEXT,
    previous_digest     TEXT,
    restore_expiry_at   TEXT NOT NULL,
    purged_at           TEXT NOT NULL,
    purged_by           TEXT NOT NULL,
    source              TEXT NOT NULL DEFAULT 'primary' CHECK (source IN ('primary','restored_backup')),
    created_at          TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS deletion_receipts_workspace_idx
    ON deletion_receipts(workspace_id, created_at DESC);
  `,
  `
  -- Per-plan request meter. One row per workspace per UTC day, so the daily
  -- request allowance is a durable fact: a restart or a new process does not
  -- hand a runaway client a fresh window, and the row is what the Usage view
  -- reports. Runs, concurrency and storage are counted from the tables that
  -- already hold them, so this is the only counter that needs its own row.
  CREATE TABLE IF NOT EXISTS workspace_request_usage (
    workspace_id  TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    day           TEXT NOT NULL,
    request_count INTEGER NOT NULL DEFAULT 0,
    updated_at    TEXT NOT NULL,
    PRIMARY KEY (workspace_id, day)
  );

  CREATE INDEX IF NOT EXISTS workspace_request_usage_day_idx
    ON workspace_request_usage(day);
  `,
  `
  CREATE TABLE IF NOT EXISTS dag_receipt_ledger (
    workspace_id   TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    root_dag_id    TEXT NOT NULL,
    seq            INTEGER NOT NULL,
    event_id       TEXT NOT NULL,
    kind           TEXT NOT NULL,
    payload_sha256 TEXT NOT NULL,
    prev_hash      TEXT NOT NULL,
    receipt_hash   TEXT NOT NULL,
    receipt_json   TEXT NOT NULL,
    created_at     TEXT NOT NULL,
    PRIMARY KEY (workspace_id, root_dag_id, seq),
    UNIQUE (workspace_id, root_dag_id, event_id)
  );
  CREATE INDEX IF NOT EXISTS dag_receipt_ledger_root_idx
    ON dag_receipt_ledger(workspace_id, root_dag_id, seq);
  `,
  `
  -- Versioned workspace signing keys. \`workspace_keys\` stays the active-key
  -- pointer; every key ever minted gets a row here so a retired key can still
  -- verify the receipts it signed and a revoked key cannot. Existing keys are
  -- backfilled as version 1.
  CREATE TABLE IF NOT EXISTS workspace_key_versions (
    id                     TEXT PRIMARY KEY,
    workspace_id           TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    version                INTEGER NOT NULL,
    public_key_pem         TEXT NOT NULL,
    private_key_ciphertext TEXT NOT NULL,
    key_fingerprint        TEXT NOT NULL,
    algorithm              TEXT NOT NULL,
    custody                TEXT NOT NULL DEFAULT 'local',
    status                 TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','retired','revoked')),
    created_at             TEXT NOT NULL,
    retired_at             TEXT,
    revoked_at             TEXT,
    UNIQUE (workspace_id, version),
    UNIQUE (workspace_id, key_fingerprint)
  );
  CREATE INDEX IF NOT EXISTS workspace_key_versions_workspace_idx
    ON workspace_key_versions(workspace_id, status, version);
  INSERT OR IGNORE INTO workspace_key_versions
    (id, workspace_id, version, public_key_pem, private_key_ciphertext, key_fingerprint, algorithm, custody, status, created_at)
  SELECT 'wkv_' || workspace_id, workspace_id, 1, public_key_pem, private_key_ciphertext, key_fingerprint, algorithm, 'local', 'active', created_at
  FROM workspace_keys;

  -- Passkey sign-in challenges: \`login\` joins \`register\` and \`step_up\`, and a
  -- login challenge may be unbound (discoverable credential) so \`user_id\` is
  -- nullable. Rebuild the table; existing rows are preserved.
  CREATE TABLE webauthn_challenges_v2 (
    token_hash TEXT PRIMARY KEY,
    user_id    TEXT REFERENCES users(id) ON DELETE CASCADE,
    purpose    TEXT NOT NULL CHECK (purpose IN ('register','step_up','login')),
    expires_at TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  INSERT INTO webauthn_challenges_v2 (token_hash, user_id, purpose, expires_at, created_at)
    SELECT token_hash, user_id, purpose, expires_at, created_at FROM webauthn_challenges;
  DROP TABLE webauthn_challenges;
  ALTER TABLE webauthn_challenges_v2 RENAME TO webauthn_challenges;
  CREATE INDEX IF NOT EXISTS webauthn_challenges_expires_idx ON webauthn_challenges(expires_at);
  CREATE INDEX IF NOT EXISTS webauthn_challenges_user_idx ON webauthn_challenges(user_id);
  `,
];

export function migrate(db: DatabaseSync): void {
  const row = db.prepare("PRAGMA user_version").get() as { user_version?: number } | undefined;
  const current = Number(row?.user_version ?? 0);
  if (current >= MIGRATIONS.length) return;
  const fkRow = db.prepare("PRAGMA foreign_keys").get() as { foreign_keys?: number } | undefined;
  const fkWasOn = Number(fkRow?.foreign_keys ?? 0) === 1;
  // Table-rebuild migrations rename and drop tables; foreign keys must be off
  // outside the transaction and legacy ALTER semantics keep dependent tables
  // pointing at the final table name. `PRAGMA foreign_key_check` guards commit.
  if (fkWasOn) db.exec("PRAGMA foreign_keys = OFF");
  db.exec("PRAGMA legacy_alter_table = ON");
  try {
    for (let version = current; version < MIGRATIONS.length; version += 1) {
      db.exec("BEGIN");
      try {
        db.exec(MIGRATIONS[version] as string);
        const violations = db.prepare("PRAGMA foreign_key_check").all();
        if (violations.length > 0) {
          throw new Error(`migration ${version + 1} failed foreign_key_check`);
        }
        db.exec(`PRAGMA user_version = ${version + 1}`);
        db.exec("COMMIT");
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    }
  } finally {
    db.exec("PRAGMA legacy_alter_table = OFF");
    if (fkWasOn) db.exec("PRAGMA foreign_keys = ON");
  }
}
