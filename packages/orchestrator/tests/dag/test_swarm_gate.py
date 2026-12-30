import json
import os
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "src"))
from dag_ctl import db, swarm_gate  # noqa: E402
from dag_ctl.db import DagError, session  # noqa: E402

ROOT_ID = "swarm-demo"
SCOPE = ["out/**", "docs/*.md"]
DENY = ["**/.env", "**/.env.*", "**/secrets*", ".git/**"]


def expect(code, fn, *args, **kw):
    with pytest.raises(DagError) as exc:
        fn(*args, **kw)
    assert exc.value.code == code, (exc.value.code, exc.value.message)
    return exc.value


@pytest.fixture()
def state(tmp_path):
    d = tmp_path / "state"
    db.migrate(d)
    return d


def counts(conn):
    return (conn.execute("SELECT COUNT(*) FROM swarm_gate_decisions").fetchone()[0],
            conn.execute("SELECT COUNT(*) FROM receipt_log").fetchone()[0])


def edit(conn, path, content="hello\n", **kw):
    opts = dict(node_id="n01", role="maker", path=path, scope=SCOPE, deny_paths=DENY, content=content)
    opts.update(kw)
    return swarm_gate.validate_edit(conn, ROOT_ID, **opts)


def test_glob_match_rules():
    gm = swarm_gate.glob_match
    assert gm("**/.env", ".env") and gm("**/.env", "a/b/.env")
    assert gm("out/**", "out/n01.txt") and gm("out/**", "out/a/b.txt") and not gm("out/**", "outfile/x")
    assert gm("out/*.txt", "out/a.txt") and not gm("out/*.txt", "out/a/b.txt")
    assert gm("a/?/c", "a/b/c") and not gm("a/?/c", "a/bc/c")
    assert gm("docs/*.md", "docs/guide.md") and not gm("docs/*.md", "docs/sub/guide.md")
    assert not gm("**/.env", "a/b/.env.local")
    expect("validation_error", gm, 1, "x")


def test_allow_decision_records_row_and_receipt(state):
    with session(state) as conn:
        d = edit(conn, "out/n01.txt", "hello\n", at_ms=1000)
        assert d["schema"] == "dirgha.swarm-gate/v1" and d["decision"] == "allow"
        assert d["reason"] == "allowed" and d["path"] == "out/n01.txt" and d["bytes"] == 6
        assert d["sha256"].startswith("sha256:") and len(d["sha256"]) == 71
        assert d["node_id"] == "n01" and d["role"] == "maker" and d["root_dag_id"] == ROOT_ID and d["at_ms"] == 1000
        assert counts(conn) == (1, 1)
        row = dict(conn.execute("SELECT * FROM swarm_gate_decisions").fetchone())
        assert row["decision"] == "allow" and row["reason"] == "allowed" and row["content_sha256"] == d["sha256"]
        rec = dict(conn.execute("SELECT * FROM receipt_log").fetchone())
        assert rec["event_id"] == f"gate:{d['decision_id']}"
        body = json.loads(rec["body_json"])["body"]
        assert body["event"] == "swarm_gate_decision" and body["decision"] == "allow"
        assert body["content_sha256"] == d["sha256"] and body["bytes"] == 6


def test_each_deny_reason_and_ordering(state, tmp_path):
    with session(state) as conn:
        cases = [
            ("invalid_path", "../etc/passwd", {}),
            ("invalid_path", "/abs/path.txt", {}),
            ("invalid_path", "out/a\\b.txt", {}),
            ("invalid_path", "out//x.txt", {}),
            ("out_of_scope", "other/x.txt", {}),
            ("denied_path", "out/.env", {}),
            ("denied_path", ".git/config", {"scope": [".git/**"]}),
            ("too_large", "out/big.txt", {"content": "123456", "max_bytes": 5}),
            ("too_large", "out/big2.txt", {"content": None, "new_bytes": 2_000_000}),
            ("secret_detected", "out/key.txt", {"content": "token ghp_" + "a" * 36}),
            ("secret_detected", "out/pem.txt", {"content": "-----BEGIN " + "OPENSSH PRIVATE KEY-----\nabc"}),
            ("secret_detected", "out/aws.txt", {"content": "AKIA" + "ABCDEFGHIJKLMNOP"}),
            ("secret_detected", "out/sk.txt", {"content": "sk-" + "x" * 24}),
            ("secret_detected", "out/slack.txt", {"content": "xox" + "b-1234567890-abc"}),
            ("secret_detected", "out/pat.txt", {"content": "github_pat_" + "b" * 24}),
        ]
        for expected, path, kw in cases:
            content = kw.pop("content", "safe\n")
            d = edit(conn, path, content, **kw)
            assert (d["decision"], d["reason"]) == ("deny", expected), (path, d)
        # scope is checked before deny-list
        d = edit(conn, ".git/config")
        assert d["reason"] == "out_of_scope"
        # secrets=False skips the scan
        assert edit(conn, "out/key.txt", "ghp_" + "a" * 36, secrets=False)["decision"] == "allow"
        assert counts(conn) == (len(cases) + 2, len(cases) + 2)


def test_symlink_escape_rejects_real_symlink_and_allows_inside(state, tmp_path):
    wt = tmp_path / "wt"
    (wt / "out").mkdir(parents=True)
    outside = tmp_path / "outside"
    outside.mkdir()
    os.symlink(outside, wt / "out" / "link")
    os.symlink(wt / "out" / "n01.txt", wt / "out" / "inner-link")
    with session(state) as conn:
        d = edit(conn, "out/link/evil.txt", content="x\n", worktree_root=wt)
        assert (d["decision"], d["reason"]) == ("deny", "symlink_escape")
        d = edit(conn, "out/inner-link", content="x\n", worktree_root=wt)
        assert (d["decision"], d["reason"]) == ("deny", "symlink_escape")
        d = edit(conn, "out/n01.txt", content="x\n", worktree_root=wt)
        assert d["decision"] == "allow"
        assert counts(conn) == (3, 3)


def test_apply_edit_writes_only_on_allow_and_raises_on_deny(state, tmp_path):
    wt = tmp_path / "wt"
    wt.mkdir()
    with session(state) as conn:
        res = swarm_gate.apply_edit(conn, ROOT_ID, node_id="n01", role="maker", path="out/deep/n01.txt",
                                    content="hello\n", scope=SCOPE, deny_paths=DENY, worktree_root=wt, at_ms=5)
        assert res["written"] is True and res["decision"] == "allow"
        assert (wt / "out/deep/n01.txt").read_text() == "hello\n"
        assert counts(conn) == (1, 1)
        err = expect("edit_denied", swarm_gate.apply_edit, conn, ROOT_ID, node_id="n01", role="maker",
                     path="out/.env", content="SECRET=1\n", scope=SCOPE, deny_paths=DENY, worktree_root=wt)
        assert err.details["reason"] == "denied_path" and err.details["path"] == "out/.env"
        assert not (wt / "out/.env").exists()
        err = expect("edit_denied", swarm_gate.apply_edit, conn, ROOT_ID, node_id="n01", role="maker",
                     path="other/x.txt", content="x", scope=SCOPE, deny_paths=DENY, worktree_root=wt)
        assert err.details["reason"] == "out_of_scope"
        assert not (wt / "other").exists()
        # denied decisions are still recorded; failed writes change nothing
        assert counts(conn) == (3, 3)
        expect("validation_error", swarm_gate.apply_edit, conn, ROOT_ID, node_id="n01", role="maker",
               path="out/x.txt", content=123, scope=SCOPE, deny_paths=DENY, worktree_root=wt)
        assert counts(conn) == (3, 3)


def red_green(conn, base, head, argv, **kw):
    return swarm_gate.red_green(conn, ROOT_ID, node_id="n01", argv=argv, base_dir=base, head_dir=head, **kw)


def test_red_green_pass_green_on_base_red_on_head(state, tmp_path):
    probe = [sys.executable, "-c", "import pathlib,sys; print('probe'); sys.exit(0 if pathlib.Path('ok.txt').exists() else 1)"]
    base = tmp_path / "base"
    head = tmp_path / "head"
    base.mkdir()
    head.mkdir()
    with session(state) as conn:
        (head / "ok.txt").write_text("ok")
        ok = red_green(conn, base, head, probe)
        assert ok["passed"] is True and ok["reason"] == "pass" and ok["verdict"] == "pass"
        assert ok["base_exit"] == 1 and ok["head_exit"] == 0
        assert ok["base_output_sha256"].startswith("sha256:") and ok["head_output_sha256"].startswith("sha256:")
        assert isinstance(ok["duration_ms"], int) and ok["duration_ms"] >= 0
        (base / "ok.txt").write_text("ok")
        gb = red_green(conn, base, head, probe)
        assert gb["passed"] is False and gb["reason"] == "green_on_base" and gb["base_exit"] == 0 and gb["head_exit"] == 0
        (base / "ok.txt").unlink()
        (head / "ok.txt").unlink()
        rh = red_green(conn, base, head, probe)
        assert rh["passed"] is False and rh["reason"] == "red_on_head" and rh["base_exit"] == 1 and rh["head_exit"] == 1
        rows = [dict(r) for r in conn.execute("SELECT * FROM swarm_checks ORDER BY at_ms, check_id")]
        assert len(rows) == 3 and all(r["check_type"] == "red_green" for r in rows)
        assert [r["verdict"] for r in rows] == ["pass", "fail", "fail"]
        receipts = [json.loads(r["body_json"]) for r in conn.execute("SELECT * FROM receipt_log ORDER BY seq")]
        assert len(receipts) == 3
        bodies = [r["body"] for r in receipts]
        assert all(b["event"] == "swarm_check" and b["check_type"] == "red_green" for b in bodies)
        assert [b["reason"] for b in bodies] == ["pass", "green_on_base", "red_on_head"]
        assert receipts[0]["event_id"] == f"check:{rows[0]['check_id']}"


def test_check_red_green_cli_requires_root_or_spec(state, tmp_path):
    from types import SimpleNamespace
    from dag_ctl import swarm_cmd_gate
    args = SimpleNamespace(state_dir=str(state), node="n01", worktree=str(tmp_path), base=str(tmp_path),
                           argv="python3 -c pass", spec=None, root=None, timeout_s=10, worker=None)
    expect("validation_error", swarm_cmd_gate._cmd_check_red_green, args)
    with session(state) as conn:
        assert counts(conn) == (0, 0)


def test_red_green_check_timeout_and_exec_error(state, tmp_path):
    base = tmp_path / "base"
    head = tmp_path / "head"
    base.mkdir()
    head.mkdir()
    sleeper = [sys.executable, "-c", "import time; time.sleep(5)"]
    with session(state) as conn:
        to = red_green(conn, base, head, sleeper, timeout_s=1)
        assert to["passed"] is False and to["reason"] == "check_timeout"
        assert to["base_exit"] is None and to["head_exit"] is None
        ex = red_green(conn, base, head, ["/nonexistent/dirgha-binary-xyz"])
        assert ex["passed"] is False and ex["reason"] == "exec_error"
        expect("validation_error", red_green, conn, base, head, [])
        rows = [dict(r) for r in conn.execute("SELECT * FROM swarm_checks")]
        assert len(rows) == 2 and all(r["verdict"] == "fail" for r in rows)
        assert conn.execute("SELECT COUNT(*) FROM receipt_log").fetchone()[0] == 2
