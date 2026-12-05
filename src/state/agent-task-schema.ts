/**
 * A2A-shaped task lifecycle schema (dirgha-M19).
 *
 * Three additive tables on the same local store the mailbox uses:
 *
 *  - `agent_tasks`         one row per task; `state` is the lifecycle state.
 *  - `agent_task_history`  one row per transition, append-only.
 *  - `agent_task_links`    task <-> mailbox message ids (request/input/reply).
 *  - `agent_task_receipts` one hash-chained receipt per transition.
 *
 * Message bodies stay in `agent_mail` (M14) and are never copied here, so a
 * receipt cannot leak a body it was never handed. Every statement is
 * `IF NOT EXISTS`: an existing database gains the tables without losing a row.
 */

export const AGENT_TASK_SCHEMA = `
  CREATE TABLE IF NOT EXISTS agent_tasks (
    id             TEXT PRIMARY KEY,
    from_session   TEXT NOT NULL,
    to_session     TEXT NOT NULL,
    skill_id       TEXT,
    state          TEXT NOT NULL,
    attempt        INTEGER NOT NULL DEFAULT 1,
    created_at     INTEGER NOT NULL,
    expires_at     INTEGER,
    updated_at     INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_agent_tasks_to
    ON agent_tasks(to_session, state, created_at);
  CREATE INDEX IF NOT EXISTS idx_agent_tasks_from
    ON agent_tasks(from_session, created_at);

  CREATE TABLE IF NOT EXISTS agent_task_history (
    task_id    TEXT NOT NULL,
    seq        INTEGER NOT NULL,
    from_state TEXT,
    to_state   TEXT NOT NULL,
    actor      TEXT NOT NULL,
    at         INTEGER NOT NULL,
    reason     TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (task_id, seq)
  );

  CREATE TABLE IF NOT EXISTS agent_task_links (
    task_id    TEXT NOT NULL,
    message_id TEXT NOT NULL,
    kind       TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (task_id, message_id)
  );
  CREATE INDEX IF NOT EXISTS idx_agent_task_links_task
    ON agent_task_links(task_id, created_at);

  CREATE TABLE IF NOT EXISTS agent_task_receipts (
    seq        INTEGER PRIMARY KEY AUTOINCREMENT,
    task_id    TEXT NOT NULL,
    from_state TEXT,
    to_state   TEXT NOT NULL,
    actor      TEXT NOT NULL,
    at         INTEGER NOT NULL,
    reason     TEXT NOT NULL DEFAULT '',
    prev_hash  TEXT NOT NULL,
    hash       TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_agent_task_receipts_task
    ON agent_task_receipts(task_id, seq);
`;
