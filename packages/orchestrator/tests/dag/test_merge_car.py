import json
import pytest
from rail_fixtures import CHECKS, REPO, REPO_UUID, ROOT, Env, expect, gated, git, seed
from dag_ctl import gitea, intents, protected_ref, queue, rail
def test_five_and_six_member_cars_one_integrated_head_and_one_gate_run(tmp_path):
    for n in (5, 6):
        with Env(tmp_path / f"n{n}", n) as e:
            car = e.build(); G, T = car["integrated_commit_git"], car["integrated_tree_git"]
            assert car["schema"] == "dirgha.car-manifest/v1" and car["batch_no"] == 1 and car["allowed_admission"] == "normal" and len(car["members"]) == n and [m["ordinal"] for m in car["members"]] == list(range(1, n + 1)) and car["disjointness"]["decision"] == "disjoint" and car["disjointness"]["actual_overlaps"] == [] and car["disjointness"]["semantic_overlaps"] == []
            assert e.conn.execute("SELECT COUNT(*) FROM merge_cars").fetchone()[0] == 1 and e.conn.execute("SELECT COUNT(*) FROM merge_car_members").fetchone()[0] == n
            assert git(e.work, "rev-parse", "train/batch-1") == G and git(e.work, "rev-parse", f"{G}^{{tree}}") == T and T != git(e.work, "rev-parse", f"{e.base}^{{tree}}")
            sub = e.submit(car)
            assert sub["ci_result"] == "running" and sub["train_branch"] == "train/batch-1" and git(e.remote, "rev-parse", "refs/heads/train/batch-1") == G and e.conn.execute("SELECT COUNT(*) FROM durable_timers WHERE kind='car_timeout' AND state='scheduled'").fetchone()[0] == 1
            run_id = e.run(car, 9001); w = e.watch(car)
            assert w["run_id"] == "9001" and w["head_sha"] == G and w["tree_git"] == T and w["ci_result"] == "pass" and len(w["checks"]) == len(CHECKS) and e.conn.execute("SELECT COUNT(*) FROM gate_runs WHERE car_id=? AND head_sha=? AND tree_git=?", (car["car_id"], G, T)).fetchone()[0] == 1 and e.conn.execute("SELECT COUNT(*) FROM durable_timers WHERE kind='car_timeout' AND state='cancelled'").fetchone()[0] == 1
            pub = e.publish(car, run_id)
            assert pub["merged_commit_git"] == G and e.main() == G and pub["replayed"] is False and tuple(e.conn.execute("SELECT merged_commit_git, ci_result, gate_run_id FROM merge_cars WHERE car_id=?", (car["car_id"],)).fetchone()) == (G, "pass", "9001")
            assert e.conn.execute("SELECT COUNT(*) FROM nodes WHERE state='merged'").fetchone()[0] == n and [r[0] for r in e.conn.execute("SELECT effect_status FROM outbox_intents WHERE effect_domain='rail' ORDER BY effect_kind")] == ["acknowledged"] * 3
            again = e.publish(car, run_id); chain = e.conn.execute("SELECT seq, prev_sha256, body_sha256 FROM receipt_log ORDER BY seq").fetchall()
            assert again["replayed"] is True and e.conn.execute("SELECT COUNT(*) FROM outbox_intents WHERE effect_kind='ff_main'").fetchone()[0] == 1 and [r[0] for r in chain] == list(range(1, len(chain) + 1)) and all(chain[i][1] == chain[i - 1][2] for i in range(1, len(chain)))
            expect("already_merged", e.submit, car); expect("already_merged", e.watch, car)
def test_rehearsal_and_normal_size_rules(tmp_path):
    with Env(tmp_path, 3) as e:
        expect("car_size_invalid", e.build, e.nodes[:3], "normal"); expect("car_size_invalid", e.build, e.nodes[:3], "rehearsal"); expect("duplicate_member", e.build, e.nodes[:1] * 2, "rehearsal")
        one, two = e.build(e.nodes[:1], "rehearsal"), e.build(e.nodes[:2], "rehearsal")
        assert one["allowed_admission"] == "rehearsal" and len(one["members"]) == 1 and two["batch_no"] == 2 and len(two["members"]) == 2 and one["integrated_commit_git"] != two["integrated_commit_git"] and one["integrated_tree_git"] != two["integrated_tree_git"]
        assert e.build(e.nodes[:1], "rehearsal")["replayed"] is True and e.build(e.nodes[:2], "rehearsal")["replayed"] is True and e.conn.execute("SELECT COUNT(*) FROM merge_cars").fetchone()[0] == 2
        run_id = e.run(one, 9100); e.submit(one); e.watch(one)
        assert e.publish(one, run_id)["merged_commit_git"] == one["integrated_commit_git"]
def test_disjointness_shared_file_scope_and_hot_key_refused(tmp_path):
    with Env(tmp_path, 5) as e:
        err = expect("car_overlap", e.build, hot_keys={"n0": ["changelog"], "n1": ["changelog"]})
        assert "shared_hot_key" in err.details["reason_codes"] and any("hot_key:changelog" in s for s in err.details["semantic_overlaps"])
        scope = lambda paths: json.dumps([{"repo_id": REPO_UUID, "path": p} for p in paths])
        e.conn.execute("UPDATE nodes SET lease_scope_paths_json=? WHERE id='n0'", (scope(["pkg0/", "pkg1/"]),))
        assert "shared_file_or_scope" in expect("car_overlap", e.build).details["reason_codes"]
        e.conn.execute("UPDATE nodes SET lease_scope_paths_json=? WHERE id='n0'", (scope(["pkg0/"]),))
        git(e.work, "checkout", "-q", "-b", "dup", e.base)
        for p in ("pkg0", "pkg1"): (e.work / p).mkdir(exist_ok=True); (e.work / p / "shared.py").write_text("y=1\n")
        git(e.work, "add", "."); git(e.work, "commit", "-qm", "dup"); dup = git(e.work, "rev-parse", "HEAD"); git(e.work, "checkout", "-q", "main")
        e.conn.execute("UPDATE nodes SET lease_scope_paths_json=? WHERE id='n1'", (scope(["pkg0/", "pkg1/"]),))
        e.forge.pulls = [p for p in e.forge.pulls if p["number"] != 2] + [{"number": 9, "head_sha": dup, "base_sha": e.base}]; seed(e.conn, "n1", dup)
        err = expect("car_overlap", e.build)
        assert any("pkg0/shared.py" in s or "pkg1/shared.py" in s for s in err.details["actual_overlaps"]) and e.conn.execute("SELECT COUNT(*) FROM merge_cars").fetchone()[0] == 0
def test_approval_evidence_scope_and_limits_refused(tmp_path):
    with Env(tmp_path, 5) as e:
        ev = "evidence-ci-fast-n0-root-a"
        e.conn.execute("UPDATE evidence_envelopes SET body_json=? WHERE evidence_id=?", (json.dumps({"kind": "ci-fast", "result": "fail"}), ev)); expect("evidence_not_passing", e.build)
        e.conn.execute("UPDATE evidence_envelopes SET body_json=? WHERE evidence_id=?", (json.dumps({"kind": "ci-fast", "result": "pass"}), ev))
        saved = e.forge.pulls[0]["head_sha"]; e.forge.pulls[0]["head_sha"] = "f" * 40; expect("pr_revision_missing", e.build); e.forge.pulls[0]["head_sha"] = saved
        sc = lambda path: json.dumps([{"repo_id": REPO_UUID, "path": path}])
        e.conn.execute("UPDATE nodes SET lease_scope_paths_json=? WHERE id='n0'", (sc("other/"),)); expect("out_of_scope_change", e.build); e.conn.execute("UPDATE nodes SET lease_scope_paths_json=? WHERE id='n0'", (sc("pkg0/"),))
        expect("file_limit_exceeded", e.build, max_files=0); expect("line_limit_exceeded", e.build, lt_lines=1)
        e.conn.execute("UPDATE reviews SET eligible=0 WHERE node_id='n0'"); expect("approval_missing", e.build); e.conn.execute("UPDATE reviews SET eligible=1 WHERE node_id='n0'")
        car = e.build(); run_id = gated(e, car)
        e.conn.execute("UPDATE reviews SET eligible=0 WHERE node_id='n1'"); expect("approval_changed", e.publish, car, run_id); e.conn.execute("UPDATE reviews SET eligible=1 WHERE node_id='n1'")
        e.forge.pulls[1]["head_sha"] = "e" * 40; expect("pr_revision_missing", e.publish, car, run_id); assert e.main() == e.base
def test_red_missing_identity_changed_sha_and_stale_epoch_cannot_publish(tmp_path):
    with Env(tmp_path, 5) as e:
        car = e.build(); e.submit(car); G = car["integrated_commit_git"]
        expect("changed_sha", e.watch, car, expected_exact_head="a" * 40); expect("event_digest_mismatch", rail.watch_car, e.conn, root_dag_id="root-a", car_id=car["car_id"], event_digest="sha256:" + "0" * 64, expected_exact_head=G, client=e.forge.client())
        expect("gate_run_missing", e.watch, car); expect("gate_not_passed", e.publish, car, "9001")
        e.run(car, 9001); w = e.watch(car); expect("changed_tree", e.publish, car, w["run_id"], expected_tree="b" * 40); expect("gate_not_passed", e.publish, car, "9999")
        with Env(tmp_path / "red", 5) as e2:
            c2 = e2.build(); e2.submit(c2); e2.run(c2, 9100, jobs=[(name, "failure" if name == "lint" else "success", c2["integrated_commit_git"]) for name in CHECKS])
            expect("gate_failed", e2.watch, c2); assert e2.conn.execute("SELECT ci_result FROM merge_cars WHERE car_id=?", (c2["car_id"],)).fetchone()[0] == "fail" and e2.main() == e2.base
            expect("gate_not_passed", e2.publish, c2, "9100")
        for mode, code in (("nojobs", "gate_identity_missing"), ("wrongsha", "gate_identity_mismatch"), ("ambiguous", "gate_run_ambiguous")):
            with Env(tmp_path / mode, 5) as e3:
                c3 = e3.build(); e3.submit(c3)
                if mode == "nojobs": e3.forge.add_run(9200, c3["integrated_commit_git"], jobs=[])
                elif mode == "wrongsha": e3.run(c3, 9200, jobs=[("lint", "success", "c" * 40)])
                else: e3.run(c3, 9200); e3.run(c3, 9201)
                expect(code, e3.watch, c3); assert e3.main() == e3.base
        expect("rail_owner_held", rail.acquire_rail_owner, e.conn, root_dag_id="root-a", repo=REPO, owner="forge:other")
        new = rail.acquire_rail_owner(e.conn, root_dag_id="root-a", repo=REPO, owner="forge:rail", at_ms=e.owner["valid_until_ms"] + 1000)
        assert new["fencing_epoch"] == e.owner["fencing_epoch"] + 1; expect("stale_epoch", e.publish, car, w["run_id"]); assert e.main() == e.base
def test_expected_old_refusal_and_rollback_rebuild(tmp_path):
    with Env(tmp_path, 6) as e:
        car = e.build(); run_id = gated(e, car)
        git(e.work, "checkout", "-q", "-b", "concurrent", e.base); (e.work / "concurrent.txt").write_text("moved\n"); git(e.work, "add", "."); git(e.work, "commit", "-qm", "concurrent")
        moved = git(e.work, "rev-parse", "HEAD"); git(e.work, "push", "-q", "origin", "concurrent:main"); git(e.work, "checkout", "-q", "main"); assert e.main() == moved
        expect("expected_old_main_mismatch", e.publish, car, run_id); assert e.main() == moved and tuple(e.conn.execute("SELECT merged_commit_git, ci_result FROM merge_cars WHERE car_id=?", (car["car_id"],)).fetchone()) == (None, "fail")
        rb = rail.rollback_car(e.conn, root_dag_id="root-a", car_id=car["car_id"], reason="gate red on member", failed_node="n0", evidence="sha256:" + "9" * 64, owner="forge:rail", fencing_epoch=e.owner["fencing_epoch"])
        assert rb["ci_result"] == "abandoned" and rb["effect_status"] == "acknowledged" and e.conn.execute("SELECT effect_status FROM outbox_intents WHERE effect_kind='rollback'").fetchone()[0] == "acknowledged" and rb["remaining_nodes"] == ["n1", "n2", "n3", "n4", "n5"] and tuple(e.conn.execute("SELECT ci_result, failure_owner_pr FROM merge_cars WHERE car_id=?", (car["car_id"],)).fetchone()) == ("abandoned", "n0") and e.conn.execute("SELECT COUNT(*) FROM rail_rollbacks WHERE car_id=?", (car["car_id"],)).fetchone()[0] == 1
        expect("car_abandoned", e.publish, car, run_id); expect("car_abandoned", e.submit, car)
    with Env(tmp_path / "rebuild", 6) as e2:
        c1 = e2.build(); r1 = gated(e2, c1)
        rb2 = rail.rollback_car(e2.conn, root_dag_id="root-a", car_id=c1["car_id"], reason="failed", failed_node="n0", evidence="sha256:" + "8" * 64, owner="forge:rail", fencing_epoch=e2.owner["fencing_epoch"])
        c2 = e2.build(rb2["remaining_nodes"])
        assert c2["batch_no"] == 2 and c2["car_id"] != c1["car_id"] and c2["integrated_commit_git"] != c1["integrated_commit_git"] and len(c2["members"]) == 5
        e2.submit(c2); expect("gate_not_passed", e2.publish, c2, r1); e2.run(c2, 9002); w2 = e2.watch(c2); pub = e2.publish(c2, w2["run_id"])
        assert pub["merged_commit_git"] == c2["integrated_commit_git"] and e2.main() == c2["integrated_commit_git"]
        expect("already_merged", rail.rollback_car, e2.conn, root_dag_id="root-a", car_id=c2["car_id"], reason="x", failed_node="n1", evidence="sha256:" + "7" * 64)
def test_crash_between_intent_and_request_no_duplicate_and_unknown_holds(tmp_path, monkeypatch):
    with Env(tmp_path / "crash", 5) as e:
        car = e.build(); run_id = gated(e, car); G = car["integrated_commit_git"]; calls = []; real_cas = protected_ref.cas_fast_forward
        def counted(*a, **kw): calls.append(1); return real_cas(*a, **kw)
        monkeypatch.setattr(protected_ref, "cas_fast_forward", counted)
        real_dispatch, crashed = intents.dispatch_intent, {"done": False}
        def crash_once(conn, root, intent_id, adapter):
            if not crashed["done"]: crashed["done"] = True; raise RuntimeError("crash after intent commit, before provider request")
            return real_dispatch(conn, root, intent_id, adapter)
        monkeypatch.setattr(intents, "dispatch_intent", crash_once)
        with pytest.raises(RuntimeError): e.publish(car, run_id)
        assert e.main() == e.base and calls == [] and e.conn.execute("SELECT effect_status FROM outbox_intents WHERE effect_kind='ff_main'").fetchone()[0] == "prepared" and e.conn.execute("SELECT COUNT(*) FROM outbox_intents WHERE effect_kind='ff_main'").fetchone()[0] == 1
        monkeypatch.setattr(intents, "dispatch_intent", real_dispatch); pub = e.publish(car, run_id)
        assert pub["merged_commit_git"] == G and calls == [1] and e.main() == G and e.conn.execute("SELECT COUNT(*) FROM outbox_intents WHERE effect_kind='ff_main'").fetchone()[0] == 1
        monkeypatch.setattr(protected_ref, "cas_fast_forward", real_cas)
    with Env(tmp_path / "unknown", 5) as e:
        car = e.build(); run_id = gated(e, car); G = car["integrated_commit_git"]; calls = []; real_cas = protected_ref.cas_fast_forward
        def apply_then_timeout(*a, **kw): calls.append(1); real_cas(*a, **kw); raise TimeoutError("provider applied, response lost")
        monkeypatch.setattr(protected_ref, "cas_fast_forward", apply_then_timeout)
        expect("effect_unknown_hold", e.publish, car, run_id)
        assert e.main() == G and calls == [1] and e.conn.execute("SELECT effect_status FROM outbox_intents WHERE effect_kind='ff_main'").fetchone()[0] == "unknown" and e.conn.execute("SELECT COUNT(*) FROM durable_timers WHERE kind='effect_readback' AND state='scheduled'").fetchone()[0] == 1
        expect("effect_unknown_hold", e.publish, car, run_id); assert calls == [1]
        rec = e.reconcile(car); assert rec["reconciled"][0]["effect_kind"] == "ff_main" and rec["reconciled"][0]["effect_status"] == "acknowledged"
        pub = e.publish(car, run_id); assert pub["merged_commit_git"] == G and calls == [1] and e.main() == G and e.conn.execute("SELECT merged_commit_git FROM merge_cars WHERE car_id=?", (car["car_id"],)).fetchone()[0] == G
def test_rls_tenant_root_scope_and_migrations(tmp_path):
    pg = (ROOT / "migrations/pg/0003_rail.sql").read_text()
    for table in ("merge_cars", "merge_car_members", "gate_runs", "rail_rollbacks", "runner_registrations", "runner_jobs"): assert f"CREATE TABLE {table} (" in pg
    for needle in ("ENABLE ROW LEVEL SECURITY", "CREATE POLICY tenant_root_scope", "current_setting(''app.org_id'', true)", "current_setting(''app.tenant_id'', true)", "current_setting(''app.repo_id'', true)", "current_setting(''app.root_dag_id'', true)", "org_id TEXT NOT NULL", "tenant_id TEXT NOT NULL", "repo_id TEXT NOT NULL", "root_dag_id TEXT NOT NULL", "one_local_forge_runner", "runner_job_one_active_workdir"): assert needle in pg, needle
    lite = (ROOT / "migrations/0003_rail.sql").read_text()
    for needle in ("UNIQUE(root_dag_id, car_id)", "CHECK(workflow = 'gate.yml')", "CHECK(local_forge = 0 OR capacity = 1)", "UNIQUE(base_git_commit, integrated_tree_git)", "UNIQUE(car_id, pr_head)", "json_valid"): assert needle in lite, needle
    schema = json.loads((ROOT / "schemas/car-manifest.schema.json").read_text()); assert schema["$id"] == "dirgha/car-manifest-v1.schema.json" and "integrated_tree_git" in schema["required"]
    contract = gitea.load_gate_contract(ROOT / "fixtures/gate-contract.yml"); assert contract["workflow"] == "gate.yml" and contract["required_checks"] == list(CHECKS)
    with Env(tmp_path, 5) as e:
        e.conn.execute("UPDATE reviews SET eligible=0 WHERE root_dag_id='root-a' AND node_id='n0'"); seed(e.conn, "n0", e.heads[0], root="root-b")
        err = expect("cross_root_approval", e.build); assert err.details["approval_root"] == "root-b"
        queue.set_hold(e.conn, "root-a", "audit"); expect("root_held", e.build)
