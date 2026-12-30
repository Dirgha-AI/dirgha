import re, sqlite3, sys
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
import pytest
ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "src"))
from dag_ctl import db, imports, intents, queue, timers
from dag_ctl.db import DagError, session
REPO, IMAGE = "00000000-0000-4000-8000-000000000001", "a" * 64
def add(conn, node_id, path, **kw):
    doc = {"id": node_id, "title": "t", "kind": "build", "inputs": {}, "outputs": {}, "depends_on": [], "lease_scope_paths": [{"repo_id": REPO, "path": path}], "owner_kind": "crew", "priority": "P1", "wave": "A", "state": "queued", "expected_outputs": ["diff"], "execution": {"image_sha256": IMAGE, "argv": ["run"], "egress_allowlist": []}}
    doc.update(kw); imports.import_node(conn, doc)
def put(conn, node_id, q="maker", root="r", path=None, **kw):
    add(conn, node_id, path or f"{node_id}/", **kw); queue.enqueue(conn, root_dag_id=root, node_id=node_id, queue_name=q)
def rows(state, sql, params=()):
    c = sqlite3.connect(str(state / "db")); c.row_factory = sqlite3.Row
    try: return [dict(r) for r in c.execute(sql, params).fetchall()]
    finally: c.close()
def expect(code, fn, *args, **kw):
    with pytest.raises(DagError) as exc: fn(*args, **kw)
    assert exc.value.code == code, (exc.value.code, exc.value.message)
def claim(conn, root="r", q="maker", worker="w", **kw):
    return queue.claim_next(conn, root_dag_id=root, queue_name=q, owner_kind="crew", worker_id=worker, **kw)
@pytest.fixture()
def state(tmp_path):
    d = tmp_path / "state"; assert db.migrate(d)["schema_version"] == 4; return d
def test_queue_priority_wave_fifo_restart_and_separate_queues(state):
    with session(state) as conn:
        queue.ensure_root(conn, "root-a", max_active=10)
        for nid, kw in [("p2", {"priority": "P2"}), ("p1b", {"wave": "B"}), ("p0", {"priority": "P0"}), ("p1a", {}), ("p1c", {}), ("rev", {"kind": "review", "execution": None}), ("fix", {"kind": "research"})]:
            put(conn, nid, "checker" if nid == "rev" else "fixture" if nid == "fix" else "maker", "root-a", **kw)
        expect("duplicate_queue_entry", queue.enqueue, conn, root_dag_id="root-a", node_id="p0", queue_name="maker")
        expect("queue_kind_mismatch", queue.enqueue, conn, root_dag_id="root-a", node_id="rev", queue_name="maker"); expect("duplicate_queue_entry", queue.enqueue, conn, root_dag_id="root-a", node_id="fix", queue_name="maker")
        assert [claim(conn, "root-a", worker=f"w{i}")["node_id"] for i in range(5)] == ["p0", "p1a", "p1c", "p1b", "p2"]
        expect("no_ready_entry", claim, conn, "root-a")
    with session(state) as conn:
        assert claim(conn, "root-a", "checker", "c1")["node_id"] == "rev" and claim(conn, "root-a", "fixture", "f1")["node_id"] == "fix"
        assert rows(state, "SELECT COUNT(*) n FROM receipt_log")[0]["n"] == 7 and rows(state, "SELECT COUNT(*) n FROM queue_entries WHERE status='inflight'")[0]["n"] == 7
def test_queue_concurrency_wip_budget_hold_and_fencing(state):
    with session(state) as conn: put(conn, "one")
    def try_claim(_):
        with session(state) as conn:
            try: return claim(conn)["lease_id"]
            except DagError as exc: return exc.code
    with ThreadPoolExecutor(max_workers=6) as pool: results = list(pool.map(try_claim, range(6)))
    assert sum(1 for r in results if r.startswith("lease-")) == 1 and results.count("no_ready_entry") == 5
    with session(state) as conn:
        for i in range(7): put(conn, f"n{i}")
        put(conn, "rev", "checker", kind="review", execution=None)
        leases = [claim(conn) for _ in range(4)]; claim(conn, q="checker", worker="c1")
        expect("wip_limit", claim, conn)
        expect("stale_fence", queue.release_claim, conn, leases[0]["lease_id"], fence_token=999); queue.release_claim(conn, leases[0]["lease_id"], fence_token=leases[0]["fence_token"])
        assert claim(conn)["node_id"] == "n4"
        c = sqlite3.connect(str(state / "db")); c.execute("UPDATE leases SET acquired_at_ms=0, heartbeat_at_ms=0, expires_at_ms=1 WHERE lease_id=?", (leases[1]["lease_id"],)); c.commit(); c.close()
        assert claim(conn)["node_id"] == "n1" and rows(state, "SELECT COUNT(*) n FROM queue_entries WHERE status='available'")[0]["n"] == 2
        queue.set_hold(conn, "r", "audit"); expect("root_held", claim, conn); queue.set_hold(conn, "r", None)
        queue.ensure_root(conn, "budget", token_budget=10); add(conn, "b1", "b1/"); queue.enqueue(conn, root_dag_id="budget", node_id="b1", queue_name="maker", budget_reserve=11)
        expect("blocked_budget", claim, conn, "budget")
def test_pg_skip_locked_partitions_and_sqlite_checks():
    pg = (ROOT / "migrations/pg/0002_queue_evidence.sql").read_text(); sql = queue.PG_CLAIM_SQL
    for needle in ("PARTITION BY LIST (priority)", "queue_p0", "queue_p3", "FOR UPDATE SKIP LOCKED", "queue_name = :queue_name", "status = 'available'", "ready_at_ms <= :now", "admission_epoch = c.admission_epoch", "admission_epoch + 1", "q.claimed_lease_id IS NOT DISTINCT FROM c.claimed_lease_id", "n.version = lq.node_version", "n.state = 'queued'", "ENABLE ROW LEVEL SECURITY", "current_setting(''app.org_id'', true)", "data BYTEA", "allowed_types_json JSONB"):
        assert needle in pg or needle in sql, needle
    assert "ORDER BY CASE priority WHEN 'P0' THEN 0 WHEN 'P1' THEN 1 WHEN 'P2' THEN 2 ELSE 3 END" in sql and "fifo_seq, node_id" in sql and ":queue_name" in sql and "%s" not in sql and "{" not in sql
    lite = (ROOT / "migrations/0002_queue_evidence.sql").read_text()
    assert set(re.findall(r"CREATE TABLE (\w+)", lite)) <= set(re.findall(r"CREATE TABLE (\w+)", pg))
    for needle in ("CHECK(bytes > 0 AND bytes <= 1048576)", "CHECK(maker_did <> reviewer_did)", "UNIQUE(root_dag_id, idempotency_key)", "UNIQUE(root_dag_id, issuer, nonce)", "append-only receipt"):
        assert needle in lite, needle
class Adapter(intents.EffectAdapter):
    def __init__(self, outcome="acknowledged", observed="indeterminate"): self.outcome, self.observed, self.sends = outcome, observed, []
    def send(self, intent): self.sends.append(intent["intent_id"]); return {"outcome": self.outcome, "observation_sha256": "sha256:" + "1" * 64}
    def observe(self, intent): return {"outcome": self.observed, "observation_sha256": "sha256:" + "2" * 64}
def test_outbox_idempotency_conflict_unknown_reconcile_and_receipts(state):
    with session(state) as conn:
        kw = dict(root_dag_id="r", node_id="n1", node_version=1, effect_domain="gitea", effect_kind="git_push", effect_key="head-abc", request={"head": "a" * 40}, actor_did="did:key:svc")
        a = intents.prepare_intent(conn, **kw); assert a["effect_status"] == "prepared" and a["replayed"] is False
        b = intents.prepare_intent(conn, **kw); assert b["intent_id"] == a["intent_id"] and b["replayed"] is True
        expect("idempotency_conflict", intents.prepare_intent, conn, **{**kw, "request": {"head": "b" * 40}}); assert rows(state, "SELECT COUNT(*) n FROM outbox_intents")[0]["n"] == 1
        expect("intent_held", intents.dispatch_intent, conn, "r", a["intent_id"], Adapter("acknowledged"))
        ok = intents.prepare_intent(conn, **{**kw, "effect_key": "head-ok"}); adapter = Adapter("acknowledged"); done = intents.dispatch_intent(conn, "r", ok["intent_id"], adapter)
        assert done["effect_status"] == "acknowledged" and done["send_attempts"] == 1 and len(adapter.sends) == 1
        assert intents.dispatch_intent(conn, "r", ok["intent_id"], adapter)["effect_status"] == "acknowledged" and len(adapter.sends) == 1
        u = intents.prepare_intent(conn, **{**kw, "effect_key": "head-def"}); unknown = intents.dispatch_intent(conn, "r", u["intent_id"], Adapter("unknown"))
        assert unknown["effect_status"] == "unknown" and unknown["last_error_class"] == "provider_unknown"
        expect("effect_unknown_hold", intents.dispatch_intent, conn, "r", u["intent_id"], Adapter("acknowledged")); obs = Adapter("unknown", "indeterminate"); assert intents.reconcile_intent(conn, "r", u["intent_id"], obs)["effect_status"] == "unknown"
        obs.observed = "acknowledged"; assert intents.reconcile_intent(conn, "r", u["intent_id"], obs)["effect_status"] == "acknowledged"
        chain = rows(state, "SELECT seq, prev_sha256, body_sha256 FROM receipt_log ORDER BY seq")
        assert [r["seq"] for r in chain] == list(range(1, len(chain) + 1)) and all(chain[i]["prev_sha256"] == chain[i - 1]["body_sha256"] for i in range(1, len(chain)))
        intents.prepare_intent(conn, **{**kw, "effect_key": "r1", "receipt_event_id": "evt-fixed"}); expect("receipt_conflict", intents.prepare_intent, conn, **{**kw, "effect_key": "r2", "receipt_event_id": "evt-fixed"})
        assert rows(state, "SELECT COUNT(*) n FROM outbox_intents WHERE effect_key='r2'")[0]["n"] == 0
    with pytest.raises(sqlite3.Error): rows(state, "UPDATE receipt_log SET body_json='{}'")
    with pytest.raises(sqlite3.Error): rows(state, "DELETE FROM receipt_log")
def test_timers_due_batch_fenced_sweeper_and_idempotent_outbox(state):
    now = 1_000_000
    with session(state) as conn:
        t1 = timers.schedule_timer(conn, root_dag_id="r", kind="car_timeout", subject_id="n1", subject_version=1, effect_key="e1", due_at_ms=now, payload={"car": "c1"})
        assert timers.schedule_timer(conn, root_dag_id="r", kind="car_timeout", subject_id="n1", subject_version=1, effect_key="e1", due_at_ms=now, payload={"car": "c1"})["timer_id"] == t1["timer_id"]
        expect("timer_conflict", timers.schedule_timer, conn, root_dag_id="r", kind="car_timeout", subject_id="n1", subject_version=1, effect_key="e1", due_at_ms=now, payload={"car": "other"})
        t2 = timers.schedule_timer(conn, root_dag_id="r", kind="effect_readback", subject_id="n1", subject_version=1, effect_key="e2", due_at_ms=now + 10, payload={"intent": "i1"})
        t3 = timers.schedule_timer(conn, root_dag_id="r", kind="lease_expiry", subject_id="n1", subject_version=1, effect_key="e3", due_at_ms=now + 500, payload={"lease": "l1"})
        assert timers.acquire_sweeper(conn, root_dag_id="r", owner="sweeper-a", ttl_ms=100, at_ms=now)["fencing_epoch"] == 1
        expect("sweeper_lease_held", timers.acquire_sweeper, conn, root_dag_id="r", owner="sweeper-b", ttl_ms=100, at_ms=now + 1)
        first = timers.sweep_once(conn, root_dag_id="r", owner="sweeper-a", fencing_epoch=1, limit=1, at_ms=now + 10); assert first["applied"] == [t1["timer_id"]] and first["count"] == 1
        second = timers.sweep_once(conn, root_dag_id="r", owner="sweeper-a", fencing_epoch=1, limit=10, at_ms=now + 10); assert second["applied"] == [t2["timer_id"]] and t3["timer_id"] not in second["applied"]
        assert timers.sweep_once(conn, root_dag_id="r", owner="sweeper-a", fencing_epoch=1, limit=10, at_ms=now + 10)["count"] == 0
        assert rows(state, "SELECT COUNT(*) n FROM outbox_intents")[0]["n"] == 2
        expect("stale_sweeper", timers.sweep_once, conn, root_dag_id="r", owner="sweeper-a", fencing_epoch=1, limit=10, at_ms=now + 100); assert timers.acquire_sweeper(conn, root_dag_id="r", owner="sweeper-b", ttl_ms=1000, at_ms=now + 100)["fencing_epoch"] == 2
        expect("stale_sweeper", timers.sweep_once, conn, root_dag_id="r", owner="sweeper-a", fencing_epoch=1, limit=10, at_ms=now + 101); expect("stale_sweeper", timers.sweep_once, conn, root_dag_id="r", owner="sweeper-b", fencing_epoch=1, limit=10, at_ms=now + 101)
        assert timers.sweep_once(conn, root_dag_id="r", owner="sweeper-b", fencing_epoch=2, limit=10, at_ms=now + 500)["applied"] == [t3["timer_id"]]
        expect("invalid_batch", timers.sweep_once, conn, root_dag_id="r", owner="sweeper-b", fencing_epoch=2, limit=0, at_ms=now + 500)
        assert rows(state, "SELECT COUNT(*) n FROM outbox_intents")[0]["n"] == 3
