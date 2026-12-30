//! `dirgha-dbplan` — a migration planner for SQLite stores. Migrations run on
//! an in-memory scratch database and are diffed against the live schema; the
//! plan (target, history, SQL, risks, diff) is hashed into an approval hash
//! that `apply` requires, and `ensure_current` refuses startup while pending.

pub mod classify;
pub mod cli;

use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::time::Duration;

use rusqlite::{params, Connection, OpenFlags};
use serde::Serialize;
use sha2::{Digest, Sha256};
use thiserror::Error;

use classify::{classify_migration, is_transaction_control, Risk, StatementRisk};

pub const PLANNER_VERSION: &str = "dirgha-dbplan/1";
pub const HISTORY_TABLE: &str = "dirgha_migration_history";

#[derive(Debug, Error)]
pub enum DbPlanError {
    #[error("io: {0}")] Io(String),
    #[error("MIGRATION_EDITED: {version} was applied with checksum {applied}, file checksum is {found}")]
    MigrationEdited { version: String, applied: String, found: String },
    #[error("MIGRATION_MISSING: applied migration {version} has no file in {dir}")]
    MigrationMissing { version: String, dir: String },
    #[error("MIGRATION_FAILED: {version}: {message}")] MigrationFailed { version: String, message: String },
    #[error("APPROVAL_MISMATCH: expected {expected}, current plan hash is {actual}")]
    ApprovalMismatch { expected: String, actual: String },
    #[error("MIGRATION_PENDING: {count} migration(s) pending; approve with `dirgha db plan --approve {hash}`")]
    MigrationPending { count: usize, hash: String },
    #[error("SCHEMA_DRIFT: live schema differs from migrations ({added} added, {removed} removed, {changed} changed)")]
    SchemaDrift { added: usize, removed: usize, changed: usize },
}
impl DbPlanError {
    pub fn code(&self) -> &'static str {
        match self {
            DbPlanError::Io(_) => "io",
            DbPlanError::MigrationEdited { .. } => "migration_edited",
            DbPlanError::MigrationMissing { .. } => "migration_missing",
            DbPlanError::MigrationFailed { .. } => "migration_failed",
            DbPlanError::ApprovalMismatch { .. } => "approval_mismatch",
            DbPlanError::MigrationPending { .. } => "migration_pending",
            DbPlanError::SchemaDrift { .. } => "schema_drift",
        }
    }
}
#[derive(Debug, Clone)]
pub struct MigrationFile { pub version: String, pub path: PathBuf, pub sql: String, pub checksum: String }

#[derive(Debug, Clone, Serialize)]
pub struct HistoryRow { pub version: String, pub checksum: String }

#[derive(Debug, Clone, Serialize)]
pub struct PendingMigration {
    pub version: String,
    pub path: String,
    pub checksum: String,
    pub sql: String,
    pub risk: Risk,
    pub statements: Vec<StatementRisk>,
}
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
pub struct SchemaDiff { pub added: Vec<String>, pub removed: Vec<String>, pub changed: Vec<String> }

impl SchemaDiff {
    pub fn is_empty(&self) -> bool { self.added.is_empty() && self.removed.is_empty() && self.changed.is_empty() }
}
#[derive(Debug, Clone, Serialize)]
pub struct Plan {
    pub target: String,
    pub applied: Vec<HistoryRow>,
    pub pending: Vec<PendingMigration>,
    pub risks: BTreeMap<String, usize>,
    pub schema_diff: SchemaDiff,
    pub drift: bool,
    pub approval_hash: String,
}
#[derive(Debug, Clone, Serialize)]
pub struct ApplyReport { pub applied: Vec<String> }

fn io_error(context: impl std::fmt::Display, error: impl std::fmt::Display) -> DbPlanError {
    DbPlanError::Io(format!("{context}: {error}"))
}
fn sqlite_error(error: impl std::fmt::Display) -> DbPlanError { io_error("sqlite", error) }
fn sha256_hex(bytes: &[u8]) -> String { hex::encode(Sha256::digest(bytes)) }

fn absolute_path(path: &Path) -> PathBuf {
    std::fs::canonicalize(path).unwrap_or_else(|_| {
        if path.is_absolute() {
            path.to_path_buf()
        } else {
            std::env::current_dir().unwrap_or_else(|_| PathBuf::from(".")).join(path)
        }
    })
}
/// Load `*.sql` migrations from a directory, sorted by file name.
pub fn load_migrations(dir: &Path) -> Result<Vec<MigrationFile>, DbPlanError> {
    let mut files = Vec::new();
    for entry in std::fs::read_dir(dir).map_err(|e| io_error(dir.display(), e))? {
        let path = entry.map_err(|e| io_error(dir.display(), e))?.path();
        let is_sql = path.extension().and_then(|e| e.to_str()).is_some_and(|e| e.eq_ignore_ascii_case("sql"));
        if !path.is_file() || !is_sql {
            continue;
        }
        let version = path.file_stem().and_then(|s| s.to_str()).ok_or_else(|| io_error(path.display(), "not UTF-8"))?.to_string();
        let bytes = std::fs::read(&path).map_err(|e| io_error(path.display(), e))?;
        let sql = String::from_utf8(bytes.clone()).map_err(|_| io_error(path.display(), "not UTF-8"))?;
        files.push(MigrationFile { version, path, sql, checksum: sha256_hex(&bytes) });
    }
    files.sort_by(|a, b| a.version.cmp(&b.version));
    Ok(files)
}

fn read_history(conn: &Connection) -> Result<Vec<HistoryRow>, DbPlanError> {
    let count_sql = "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = ?1";
    let exists: i64 = conn.query_row(count_sql, params![HISTORY_TABLE], |row| row.get(0)).map_err(sqlite_error)?;
    if exists == 0 {
        return Ok(Vec::new());
    }
    let mut stmt = conn.prepare(&format!("SELECT version, checksum FROM {HISTORY_TABLE} ORDER BY version")).map_err(sqlite_error)?;
    stmt.query_map([], |row| Ok(HistoryRow { version: row.get(0)?, checksum: row.get(1)? }))
        .map_err(sqlite_error)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(sqlite_error)
}

fn normalize_sql(sql: &str) -> String {
    sql.split_whitespace().collect::<Vec<_>>().join(" ").trim_end_matches(';').trim().to_string()
}

fn dump_schema(conn: &Connection) -> Result<BTreeMap<(String, String), String>, DbPlanError> {
    let sql = format!(
        "SELECT type, name, COALESCE(sql, '') FROM sqlite_master WHERE type IN ('table', 'index', 'view', 'trigger') \
         AND name NOT LIKE 'sqlite_%' AND name != '{HISTORY_TABLE}' ORDER BY type, name"
    );
    let mut stmt = conn.prepare(&sql).map_err(sqlite_error)?;
    stmt.query_map([], |row| {
        let (kind, name, body): (String, String, String) = (row.get(0)?, row.get(1)?, row.get(2)?);
        Ok(((kind, name), normalize_sql(&body)))
    })
    .map_err(sqlite_error)?
    .collect::<Result<BTreeMap<_, _>, _>>()
    .map_err(sqlite_error)
}

fn diff_schema(live: &BTreeMap<(String, String), String>, scratch: &BTreeMap<(String, String), String>) -> SchemaDiff {
    let label = |(kind, name): &(String, String)| format!("{kind}:{name}");
    let mut diff = SchemaDiff::default();
    for (key, scratch_sql) in scratch {
        match live.get(key) {
            None => diff.added.push(label(key)),
            Some(live_sql) if live_sql != scratch_sql => diff.changed.push(label(key)),
            _ => {}
        }
    }
    for key in live.keys() {
        if !scratch.contains_key(key) {
            diff.removed.push(label(key));
        }
    }
    diff
}

fn approval_payload(
    db: &str, history: &[HistoryRow], pending: &[PendingMigration], diff: &SchemaDiff, live: &BTreeMap<(String, String), String>,
) -> serde_json::Value {
    let statement = |s: &StatementRisk| serde_json::json!({ "risk": s.risk.as_str(), "statement": s.statement });
    serde_json::json!({
        "planner": PLANNER_VERSION,
        "sqlite": rusqlite::version(),
        "target": db,
        "live_schema": live.iter().map(|((k, n), sql)| serde_json::json!([k, n, sql])).collect::<Vec<_>>(),
        "history": history.iter().map(|h| serde_json::json!([h.version, h.checksum])).collect::<Vec<_>>(),
        "pending": pending.iter().map(|m| serde_json::json!({
            "version": m.version, "checksum": m.checksum, "sql": m.sql, "risk": m.risk.as_str(),
            "statements": m.statements.iter().map(statement).collect::<Vec<_>>(),
        })).collect::<Vec<_>>(),
        "schema_diff": diff,
    })
}

/// Build a plan for `db_path` from the migrations in `migrations_dir`.
pub fn plan(db_path: &Path, migrations_dir: &Path) -> Result<Plan, DbPlanError> {
    let files = load_migrations(migrations_dir)?;
    let target = absolute_path(db_path).display().to_string();

    let (history, live_schema) = if db_path.exists() {
        let conn = Connection::open_with_flags(db_path, OpenFlags::SQLITE_OPEN_READ_ONLY)
            .map_err(|e| io_error(db_path.display(), e))?;
        (read_history(&conn)?, dump_schema(&conn)?)
    } else {
        (Vec::new(), BTreeMap::new())
    };

    let by_version: BTreeMap<&str, &MigrationFile> = files.iter().map(|f| (f.version.as_str(), f)).collect();
    for row in &history {
        let Some(file) = by_version.get(row.version.as_str()) else {
            return Err(DbPlanError::MigrationMissing { version: row.version.clone(), dir: migrations_dir.display().to_string() });
        };
        if file.checksum != row.checksum {
            return Err(DbPlanError::MigrationEdited {
                version: row.version.clone(), applied: row.checksum.clone(), found: file.checksum.clone(),
            });
        }
    }
    let applied: BTreeSet<&str> = history.iter().map(|h| h.version.as_str()).collect();

    let mut pending = Vec::new();
    let mut risks: BTreeMap<String, usize> = BTreeMap::new();
    for file in files.iter().filter(|f| !applied.contains(f.version.as_str())) {
        let (overall, statements) = classify_migration(&file.sql);
        if let Some(statement) = statements.iter().find(|s| is_transaction_control(&s.statement)) {
            return Err(DbPlanError::MigrationFailed {
                version: file.version.clone(),
                message: format!("transaction control is not allowed inside a migration: {}", statement.statement),
            });
        }
        for statement in &statements {
            *risks.entry(statement.risk.as_str().to_string()).or_insert(0) += 1;
        }
        pending.push(PendingMigration {
            version: file.version.clone(),
            path: file.path.display().to_string(),
            checksum: file.checksum.clone(),
            sql: file.sql.clone(),
            risk: overall,
            statements,
        });
    }

    let scratch = Connection::open_in_memory().map_err(sqlite_error)?;
    scratch.execute_batch("BEGIN").map_err(sqlite_error)?;
    for file in &files {
        if let Err(error) = scratch.execute_batch(&file.sql) {
            let _ = scratch.execute_batch("ROLLBACK");
            return Err(DbPlanError::MigrationFailed { version: file.version.clone(), message: error.to_string() });
        }
    }
    let scratch_schema = dump_schema(&scratch)?;
    let _ = scratch.execute_batch("ROLLBACK");

    let schema_diff = diff_schema(&live_schema, &scratch_schema);
    let drift = pending.is_empty() && !schema_diff.is_empty();
    let payload = approval_payload(&target, &history, &pending, &schema_diff, &live_schema);
    let approval_hash = sha256_hex(&serde_json::to_vec(&payload).map_err(|e| io_error("plan", e))?);

    Ok(Plan {
        target,
        applied: history,
        pending,
        risks,
        schema_diff,
        drift,
        approval_hash,
    })
}

/// Apply the pending migrations, but only when `approve_hash` matches the current plan.
pub fn apply(db_path: &Path, migrations_dir: &Path, approve_hash: &str) -> Result<ApplyReport, DbPlanError> {
    let current = plan(db_path, migrations_dir)?;
    if current.approval_hash != approve_hash {
        return Err(DbPlanError::ApprovalMismatch {
            expected: approve_hash.to_string(),
            actual: current.approval_hash,
        });
    }
    if current.pending.is_empty() {
        let diff = &current.schema_diff;
        if !diff.is_empty() {
            return Err(DbPlanError::SchemaDrift { added: diff.added.len(), removed: diff.removed.len(), changed: diff.changed.len() });
        }
        return Ok(ApplyReport { applied: Vec::new() });
    }

    let conn = Connection::open(db_path).map_err(|e| io_error(db_path.display(), e))?;
    conn.busy_timeout(Duration::from_secs(5)).map_err(|e| io_error(db_path.display(), e))?;
    conn.execute_batch("BEGIN IMMEDIATE").map_err(|e| io_error(db_path.display(), e))?;
    let outcome = (|| -> Result<(), (String, String)> {
        conn.execute_batch(&format!(
            "CREATE TABLE IF NOT EXISTS {HISTORY_TABLE} (version TEXT PRIMARY KEY, checksum TEXT NOT NULL, \
             applied_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')))"
        ))
        .map_err(|e| ("history".to_string(), e.to_string()))?;
        for migration in &current.pending {
            conn.execute_batch(&migration.sql).map_err(|e| (migration.version.clone(), e.to_string()))?;
            conn.execute(
                &format!("INSERT INTO {HISTORY_TABLE} (version, checksum) VALUES (?1, ?2)"),
                params![migration.version, migration.checksum],
            )
            .map_err(|e| (migration.version.clone(), e.to_string()))?;
        }
        conn.execute_batch("COMMIT").map_err(|e| ("commit".to_string(), e.to_string()))
    })();
    if let Err((version, message)) = outcome {
        let _ = conn.execute_batch("ROLLBACK");
        return Err(DbPlanError::MigrationFailed { version, message });
    }
    Ok(ApplyReport { applied: current.pending.iter().map(|m| m.version.clone()).collect() })
}

/// Startup guard: succeed only when no migration is pending and the live schema matches.
pub fn ensure_current(db_path: &Path, migrations_dir: &Path) -> Result<Plan, DbPlanError> {
    let current = plan(db_path, migrations_dir)?;
    if !current.pending.is_empty() {
        return Err(DbPlanError::MigrationPending { count: current.pending.len(), hash: current.approval_hash });
    }
    let diff = &current.schema_diff;
    if !diff.is_empty() {
        return Err(DbPlanError::SchemaDrift { added: diff.added.len(), removed: diff.removed.len(), changed: diff.changed.len() });
    }
    Ok(current)
}
