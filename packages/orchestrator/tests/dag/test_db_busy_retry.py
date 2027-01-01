import sqlite3, threading, time
from pathlib import Path
import sys

import pytest

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "src"))

from dag_ctl import db  # noqa: E402


@pytest.fixture()
def state(tmp_path):
    state_dir = tmp_path / "state"
    assert db.migrate(state_dir)["schema_version"] >= 5
    return state_dir


def test_write_tx_retries_while_a_writer_holds_the_lock(state, monkeypatch):
    monkeypatch.setattr(db, "BUSY_RETRIES", 30)
    monkeypatch.setattr(db, "BUSY_BASE_DELAY_S", 0.01)
    holder = db.connect(state)
    holder.execute("BEGIN IMMEDIATE")
    holder.execute("INSERT INTO schema_meta(key, value) VALUES ('held', '1')")
    outcome = {}

    def writer():
        conn = db.connect(state)
        conn.execute("PRAGMA busy_timeout=10")
        try:
            with db.write_tx(conn):
                conn.execute("INSERT INTO schema_meta(key, value) VALUES ('writer', '2')")
            outcome["ok"] = True
        except Exception as exc:
            outcome["error"] = repr(exc)
        finally:
            conn.close()

    thread = threading.Thread(target=writer)
    thread.start()
    time.sleep(0.15)
    holder.execute("COMMIT")
    holder.close()
    thread.join(timeout=10)
    assert outcome == {"ok": True}
    conn = db.connect(state)
    values = dict(conn.execute("SELECT key, value FROM schema_meta").fetchall())
    conn.close()
    assert values["held"] == "1" and values["writer"] == "2"


def test_write_tx_fails_closed_after_retries_are_exhausted(state, monkeypatch):
    monkeypatch.setattr(db, "BUSY_RETRIES", 2)
    monkeypatch.setattr(db, "BUSY_BASE_DELAY_S", 0.005)
    holder = db.connect(state)
    holder.execute("BEGIN IMMEDIATE")
    holder.execute("INSERT INTO schema_meta(key, value) VALUES ('held', '1')")
    conn = db.connect(state)
    conn.execute("PRAGMA busy_timeout=5")
    with pytest.raises(sqlite3.OperationalError) as exc:
        with db.write_tx(conn):
            conn.execute("INSERT INTO schema_meta(key, value) VALUES ('blocked', '1')")
    assert db.is_busy_error(exc.value) is True
    conn.close()
    holder.execute("ROLLBACK")
    holder.close()
    conn = db.connect(state)
    assert conn.execute("SELECT COUNT(*) FROM schema_meta WHERE key='blocked'").fetchone()[0] == 0
    conn.close()
