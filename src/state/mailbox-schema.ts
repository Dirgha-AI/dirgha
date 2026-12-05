/**
 * Durable inter-session mailbox schema.
 *
 * The row is the contract: a message is written once, delivered at most once,
 * and read once. `delivered_at IS NULL` is the only "undelivered" state, and
 * the claim is a guarded UPDATE, so two readers racing for one message cannot
 * both win.
 *
 * Kept in its own module so `state/db.ts` (which owns the connection) and
 * `state/mailbox.ts` (which owns the semantics) share one DDL string instead
 * of drifting apart. Additive only: every statement is IF NOT EXISTS.
 */

export const MAILBOX_SCHEMA = `
  CREATE TABLE IF NOT EXISTS agent_mail (
    id           TEXT PRIMARY KEY,
    from_session TEXT NOT NULL,
    to_session   TEXT NOT NULL,
    body         TEXT NOT NULL,
    created_at   INTEGER NOT NULL,
    delivered_at INTEGER,
    read_at      INTEGER,
    attempt      INTEGER NOT NULL DEFAULT 0
  );
  -- The inbox scan is "oldest undelivered for this session". The partial
  -- predicate keeps delivered mail out of the index walk as a session ages.
  CREATE INDEX IF NOT EXISTS idx_agent_mail_inbox
    ON agent_mail(to_session, delivered_at, created_at);
  CREATE INDEX IF NOT EXISTS idx_agent_mail_outbox
    ON agent_mail(from_session, created_at);
`;
