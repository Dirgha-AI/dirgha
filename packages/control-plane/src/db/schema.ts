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
];

export function migrate(db: DatabaseSync): void {
  const row = db.prepare("PRAGMA user_version").get() as { user_version?: number } | undefined;
  const current = Number(row?.user_version ?? 0);
  for (let version = current; version < MIGRATIONS.length; version += 1) {
    db.exec("BEGIN");
    try {
      db.exec(MIGRATIONS[version] as string);
      db.exec(`PRAGMA user_version = ${version + 1}`);
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }
}
