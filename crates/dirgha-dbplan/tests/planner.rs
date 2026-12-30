use std::fs;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use dirgha_dbplan::classify::{classify_migration, classify_statement, split_statements, Risk};
use dirgha_dbplan::{apply, cli, ensure_current, plan, DbPlanError};

fn temp_root(tag: &str) -> PathBuf {
    let nanos = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
    let dir = std::env::temp_dir().join(format!("dirgha-dbplan-{tag}-{}-{nanos}", std::process::id()));
    fs::create_dir_all(&dir).unwrap();
    dir
}
fn write_migrations(dir: &Path, files: &[(&str, &str)]) {
    fs::create_dir_all(dir).unwrap();
    for (name, sql) in files {
        fs::write(dir.join(name), sql).unwrap();
    }
}
fn fixture(tag: &str) -> (PathBuf, PathBuf, PathBuf) {
    let root = temp_root(tag);
    let migrations = root.join("migrations");
    write_migrations(
        &migrations,
        &[
            ("0001_init.sql", "CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT NOT NULL);"),
            (
                "0002_pinned.sql",
                "ALTER TABLE notes ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0;\nCREATE INDEX notes_pinned ON notes(pinned);",
            ),
        ],
    );
    let db = root.join("store.db");
    (root, db, migrations)
}
#[test]
fn classifies_common_migration_statements() {
    let risk = |sql: &str| classify_statement(sql).risk;
    assert_eq!(risk("CREATE TABLE posts (id INTEGER PRIMARY KEY)"), Risk::Safe);
    assert_eq!(risk("CREATE UNIQUE INDEX idx ON posts(slug)"), Risk::Safe);
    assert_eq!(risk("ALTER TABLE posts ADD COLUMN title TEXT"), Risk::Caution);
    assert_eq!(risk("ALTER TABLE posts RENAME TO articles"), Risk::Caution);
    assert_eq!(risk("ALTER TABLE posts DROP COLUMN legacy"), Risk::Destructive);
    assert_eq!(risk("UPDATE posts SET title = 'x'"), Risk::Destructive);
    assert_eq!(risk("DELETE FROM posts WHERE id = 1"), Risk::Destructive);
    assert_eq!(risk("DROP TABLE posts"), Risk::Destructive);
    assert_eq!(risk("PRAGMA journal_mode = WAL"), Risk::Unknown);
}
#[test]
fn keeps_trigger_bodies_together() {
    let sql = "CREATE TABLE t (id INTEGER); CREATE TRIGGER t_ai AFTER INSERT ON t BEGIN \
               UPDATE t SET id = CASE WHEN id IS NULL THEN 1 ELSE id END WHERE id = NEW.id; END; \
               CREATE INDEX t_id ON t(id);";
    let statements = split_statements(sql);
    assert_eq!(statements.len(), 3, "{statements:?}");
    assert!(statements[1].starts_with("CREATE TRIGGER"));
    assert_eq!(classify_migration(sql), (Risk::Safe, classify_migration(sql).1));
    assert_eq!(classify_migration(sql).1.len(), 3);
}
#[test]
fn plan_then_apply_requires_the_matching_approval_hash() {
    let (root, db, migrations) = fixture("approve");
    let first = plan(&db, &migrations).unwrap();
    assert_eq!(first.pending.len(), 2);
    assert_eq!(first.approval_hash.len(), 64);
    assert_eq!(first.risks.get("safe"), Some(&2));
    assert_eq!(first.risks.get("caution"), Some(&1));
    assert!(first.schema_diff.added.contains(&"table:notes".to_string()));
    assert!(!first.drift);

    let mismatch = apply(&db, &migrations, "0000").unwrap_err();
    assert!(matches!(mismatch, DbPlanError::ApprovalMismatch { .. }));
    assert_eq!(mismatch.code(), "approval_mismatch");
    assert!(!db.exists(), "a refused approval must not touch the database");

    let report = apply(&db, &migrations, &first.approval_hash).unwrap();
    assert_eq!(report.applied, vec!["0001_init".to_string(), "0002_pinned".to_string()]);
    let second = plan(&db, &migrations).unwrap();
    assert!(second.pending.is_empty());
    assert!(second.schema_diff.is_empty());
    assert!(!second.drift);
    assert!(second.applied.iter().any(|row| row.version == "0002_pinned"));
    assert_ne!(second.approval_hash, first.approval_hash, "history is part of the hash");
    assert!(ensure_current(&db, &migrations).is_ok());
    let _ = fs::remove_dir_all(root);
}

#[test]
fn startup_guard_and_plan_refuse_pending_edited_drifted_and_broken_databases() {
    let (root, db, migrations) = fixture("guards");
    assert_eq!(ensure_current(&db, &migrations).unwrap_err().code(), "migration_pending");
    let first = plan(&db, &migrations).unwrap();
    apply(&db, &migrations, &first.approval_hash).unwrap();

    let conn = rusqlite::Connection::open(&db).unwrap();
    conn.execute_batch("CREATE TABLE manual (id INTEGER PRIMARY KEY);").unwrap();
    drop(conn);
    let drifted = plan(&db, &migrations).unwrap();
    assert!(drifted.drift);
    assert_eq!(drifted.schema_diff.removed, vec!["table:manual".to_string()]);
    assert_eq!(ensure_current(&db, &migrations).unwrap_err().code(), "schema_drift");
    assert_eq!(apply(&db, &migrations, &drifted.approval_hash).unwrap_err().code(), "schema_drift");

    fs::write(
        migrations.join("0001_init.sql"),
        "CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT NOT NULL, extra TEXT);",
    )
    .unwrap();
    assert_eq!(plan(&db, &migrations).unwrap_err().code(), "migration_edited");
    let _ = fs::remove_dir_all(root);

    let broken = temp_root("broken");
    let broken_migrations = broken.join("migrations");
    write_migrations(&broken_migrations, &[("0001_bad.sql", "CREATE TABL nope (id INTEGER);")]);
    let error = plan(&broken.join("store.db"), &broken_migrations).unwrap_err();
    assert_eq!(error.code(), "migration_failed");
    assert!(error.to_string().contains("0001_bad"));
    assert_eq!(plan(&broken.join("store.db"), &broken.join("nope")).unwrap_err().code(), "io");
    let _ = fs::remove_dir_all(broken);

    let tx = temp_root("tx");
    let tx_migrations = tx.join("migrations");
    write_migrations(&tx_migrations, &[("0001_tx.sql", "CREATE TABLE a (id INTEGER);\nCOMMIT;\nCREATE TABLE b (id INTEGER);")]);
    let error = plan(&tx.join("store.db"), &tx_migrations).unwrap_err();
    assert_eq!(error.code(), "migration_failed");
    assert!(error.to_string().contains("transaction control"));
    let _ = fs::remove_dir_all(tx);
}

#[test]
fn cli_plan_check_and_approve_round_trip() {
    let (root, db, migrations) = fixture("cli");
    let db = db.to_string_lossy().to_string();
    let dir = migrations.to_string_lossy().to_string();
    let run = |args: &[&str]| -> (i32, serde_json::Value) {
        cli::execute(&args.iter().map(|s| s.to_string()).collect::<Vec<_>>())
    };

    let (code, out) = run(&["plan", "--db", &db, "--dir", &dir, "--json"]);
    assert_eq!((code, out["ok"].as_bool()), (0, Some(true)));
    assert_eq!(out["schema_version"], 1);
    assert_eq!(out["data"]["pending_count"], 2);
    let hash = out["data"]["approval_hash"].as_str().unwrap().to_string();

    let (code, out) = run(&["check", "--db", &db, "--dir", &dir]);
    assert_eq!((code, out["code"].as_str()), (1, Some("migration_pending")));

    let (code, out) = run(&["plan", "--db", &db, "--dir", &dir, "--approve", "deadbeef"]);
    assert_eq!((code, out["code"].as_str()), (1, Some("approval_mismatch")));

    let (code, out) = run(&["plan", "--db", &db, "--dir", &dir, "--approve", &hash]);
    assert_eq!((code, out["code"].as_str()), (0, Some("ok")));
    assert_eq!(out["data"]["applied"].as_array().unwrap().len(), 2);

    let (_, out) = run(&["plan", "--db", &db, "--dir", &dir]);
    assert_eq!(out["data"]["pending_count"], 0);
    assert_eq!(run(&["check", "--db", &db, "--dir", &dir]).0, 0);
    assert_eq!(run(&["frobnicate"]).0, 2);
    let _ = fs::remove_dir_all(root);
}
