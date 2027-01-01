import re, sqlite3, time
from contextlib import closing, contextmanager
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
MIGRATIONS_DIR = ROOT / "migrations"
BUSY_TIMEOUT_MS = 5000
BUSY_RETRIES, BUSY_BASE_DELAY_S = 5, 0.05
LOCAL_ACTOR = "local:operator"
_MIGRATION_RE = re.compile(r"^(\d{4})_[a-z0-9_]+\.sql$")

class DagError(Exception):
    def __init__(self, code, message, details=None):
        super().__init__(message)
        self.code, self.message, self.details = code, message, details or {}

def fail(code, message, **details):
    raise DagError(code, message, details)

def now_ms(conn):
    return int(conn.execute("SELECT CAST(unixepoch('subsec') * 1000 AS INTEGER)").fetchone()[0])

def connect(state_dir, *, must_exist=True):
    path = Path(state_dir) / "db"
    if must_exist and not path.is_file(): fail("db_not_initialized", f"database not found at {path}; run `dag db init`")
    path.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(str(path), timeout=BUSY_TIMEOUT_MS / 1000.0, isolation_level=None)
    conn.row_factory = sqlite3.Row
    for pragma in ("PRAGMA busy_timeout={}".format(BUSY_TIMEOUT_MS), "PRAGMA foreign_keys=ON", "PRAGMA journal_mode=WAL"):
        _with_busy_retry(lambda statement=pragma: conn.execute(statement))
    return conn

def is_busy_error(exc):
    return isinstance(exc, sqlite3.OperationalError) and any(token in str(exc).lower() for token in ("locked", "busy"))

def _with_busy_retry(call):
    for attempt in range(BUSY_RETRIES):
        try:
            return call()
        except sqlite3.OperationalError as exc:
            if not is_busy_error(exc) or attempt == BUSY_RETRIES - 1: raise
            time.sleep(BUSY_BASE_DELAY_S * (2 ** attempt))

def _begin_immediate(conn):
    _with_busy_retry(lambda: conn.execute("BEGIN IMMEDIATE"))

@contextmanager
def write_tx(conn):
    _begin_immediate(conn)
    try:
        yield conn
        conn.execute("COMMIT")
    except BaseException:
        if conn.in_transaction: conn.execute("ROLLBACK")
        raise

def _migrations():
    files = sorted(p for p in MIGRATIONS_DIR.glob("*.sql") if _MIGRATION_RE.match(p.name))
    if not files: fail("no_migrations", f"no migrations found in {MIGRATIONS_DIR}")
    return [(int(_MIGRATION_RE.match(p.name).group(1)), p) for p in files]

def schema_version(conn):
    try:
        row = conn.execute("SELECT value FROM schema_meta WHERE key='schema_version'").fetchone()
    except sqlite3.OperationalError:
        row = None
    if row is None: fail("db_uninitialized", "schema_meta has no schema_version; run `dag db init`")
    if not str(row[0]).isdigit(): fail("schema_invalid", "schema_version is not an integer")
    current, latest = int(row[0]), _migrations()[-1][0]
    if current > latest: fail("schema_too_new", f"database schema {current} is newer than supported {latest}", current=current, supported=latest)
    if current < latest: fail("schema_outdated", f"database schema {current} is older than {latest}; run `dag db migrate`", current=current, latest=latest)
    return current

def migrate(state_dir):
    Path(state_dir).mkdir(parents=True, exist_ok=True)
    conn = connect(state_dir, must_exist=False)
    try:
        conn.execute("CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at_ms INTEGER NOT NULL)")
        applied = {int(r[0]) for r in conn.execute("SELECT version FROM schema_migrations")}
        pending = [(v, p) for v, p in _migrations() if v not in applied]
        for version, path in pending:
            try:
                conn.executescript(f"BEGIN IMMEDIATE;\n{path.read_text(encoding='utf-8')}\nINSERT INTO schema_migrations(version, name, applied_at_ms) VALUES ({version}, '{path.name}', {now_ms(conn)});\nCOMMIT;")
            except sqlite3.Error as exc:
                if conn.in_transaction: conn.execute("ROLLBACK")
                fail("migration_failed", f"migration {path.name} failed: {exc}")
        conn.execute("INSERT INTO schema_meta(key, value) VALUES ('schema_version', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", (str(_migrations()[-1][0]),))
        return {"schema_version": schema_version(conn), "applied": [p.name for _, p in pending]}
    finally:
        conn.close()

def open_db(state_dir):
    conn = connect(state_dir)
    try:
        schema_version(conn)
    except BaseException:
        conn.close()
        raise
    return conn

@contextmanager
def session(state_dir):
    with closing(open_db(state_dir)) as conn:
        yield conn

def _cmd_migrate(args):
    return migrate(args.state_dir)

def _cmd_check(args):
    with session(args.state_dir) as conn:
        integrity = [r[0] for r in conn.execute("PRAGMA integrity_check")]
        fk = [dict(r) for r in conn.execute("PRAGMA foreign_key_check")]
        if integrity != ["ok"] or fk: fail("db_corrupt", "database integrity check failed", integrity=integrity, foreign_key_violations=fk)
        counts = {t: conn.execute(f"SELECT COUNT(*) FROM {t}").fetchone()[0] for t in ("nodes", "edges", "leases", "lease_paths", "node_events")}
        return {"schema_version": schema_version(conn), "integrity": "ok", "counts": counts}

def register(subparsers):
    parser = subparsers.add_parser("db", help="database lifecycle")
    sub = parser.add_subparsers(dest="db_command", required=True)
    sub.add_parser("init", help="create the state database and apply migrations").set_defaults(handler=_cmd_migrate)
    sub.add_parser("migrate", help="apply pending immutable migrations").set_defaults(handler=_cmd_migrate)
    sub.add_parser("check", help="verify schema version and integrity").set_defaults(handler=_cmd_check)
