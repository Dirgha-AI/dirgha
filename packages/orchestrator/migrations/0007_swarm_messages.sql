CREATE TABLE swarm_messages (
    root_dag_id TEXT NOT NULL CHECK(length(root_dag_id) > 0),
    seq INTEGER NOT NULL CHECK(seq > 0),
    message_id TEXT NOT NULL CHECK(length(message_id) > 0),
    sender TEXT NOT NULL CHECK(length(sender) > 0),
    recipient TEXT NOT NULL CHECK(length(recipient) > 0),
    worker TEXT,
    body TEXT NOT NULL CHECK(length(body) > 0),
    body_sha256 TEXT NOT NULL CHECK(length(body_sha256) = 71 AND substr(body_sha256, 1, 7) = 'sha256:'),
    chars INTEGER NOT NULL CHECK(chars > 0),
    sent_at_ms INTEGER NOT NULL,
    receipt_seq INTEGER NOT NULL CHECK(receipt_seq > 0),
    PRIMARY KEY(root_dag_id, seq),
    UNIQUE(root_dag_id, message_id)
);
CREATE INDEX swarm_messages_recipient ON swarm_messages(root_dag_id, recipient, seq);
CREATE TRIGGER swarm_messages_no_update BEFORE UPDATE ON swarm_messages BEGIN SELECT RAISE(ABORT, 'append-only swarm_message'); END;
CREATE TRIGGER swarm_messages_no_delete BEFORE DELETE ON swarm_messages BEGIN SELECT RAISE(ABORT, 'append-only swarm_message'); END;

CREATE TABLE swarm_send_budgets (
    root_dag_id TEXT NOT NULL CHECK(length(root_dag_id) > 0),
    role TEXT NOT NULL CHECK(length(role) > 0),
    sends_used INTEGER NOT NULL DEFAULT 0 CHECK(sends_used >= 0),
    reads_used INTEGER NOT NULL DEFAULT 0 CHECK(reads_used >= 0),
    updated_at_ms INTEGER NOT NULL,
    PRIMARY KEY(root_dag_id, role)
);
