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
