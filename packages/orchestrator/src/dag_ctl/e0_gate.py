"""Runnable E0 proving gate: nine identity-bound expected-result scenarios.

Each scenario runs against its own migrated state directory and records
expected/observed assertions. Any mismatch raises; any red is a HOLD.
"""
import os
import subprocess
from pathlib import Path

from . import db, e0, imports
from .db import DagError

REPO = "00000000-0000-4000-8000-000000000001"
BRIEF = "sha256:b3b8aaf97dbe50feb517554592ef51f3ea99125bf22da9eb092a73ac20dc046f"
IMAGE = "a" * 64


def node_doc(node_id, path="arniko/parity/errors/", **overrides):
    doc = {
        "id": node_id, "title": f"E0 gate fixture {node_id}", "kind": "build",
        "inputs": {"brief": BRIEF}, "outputs": {}, "depends_on": [],
        "lease_scope_paths": [{"repo_id": REPO, "path": path}], "owner_kind": "crew",
        "priority": "P1", "wave": "A", "state": "queued",
        "expected_outputs": ["diff"],
        "execution": {"image_sha256": IMAGE, "argv": ["e0-gate", node_id], "egress_allowlist": []},
    }
    doc.update(overrides)
    return doc


class Assertions:
    def __init__(self):
        self.items = []

    def expect(self, name, expected, observed):
        passed = expected == observed
        self.items.append({"assertion": name, "expected": expected, "observed": observed, "passed": passed})
        if not passed:
            raise AssertionError(f"{name}: expected {expected!r}, observed {observed!r}")

    def expect_error(self, name, code, fn, *args, **kwargs):
        try:
            fn(*args, **kwargs)
        except DagError as exc:
            self.expect(name, code, exc.code)
            return exc
        self.expect(name, code, "no_error")
        return None


def _result(gate, subject, assertions):
    return {"gate": gate, "passed": True, "subject": subject, "assertions": assertions.items}


def gate_1_duplicate_claim(state_dir, workspace):
    a = Assertions()
    conn = db.open_db(state_dir)
    try:
        imports.import_node(conn, node_doc("dup.node"))
        first = e0.claim_checked(conn, owner_kind="crew", worker_id="maker.w1", node_id="dup.node",
                                 ttl_s=120, idempotency_key="claim-key-1")
        a.expect("first_claim_owner", "crew:maker.w1", first["owner"])
        a.expect("first_claim_fresh_did", True, first["worker_did"].startswith("did:key:z") and len(first["worker_did"]) > 20)
        a.expect("first_claim_epoch", 1, first["fence_token"])
        replay = e0.claim_checked(conn, owner_kind="crew", worker_id="maker.w1", node_id="dup.node",
                                  ttl_s=120, idempotency_key="claim-key-1")
        a.expect("duplicate_key_noop_replayed", True, replay.get("replayed") is True)
        a.expect("duplicate_key_same_lease", first["lease_id"], replay["lease_id"])
        a.expect("duplicate_key_same_epoch", first["fence_token"], replay["fence_token"])
        a.expect("duplicate_key_same_did", first["worker_did"], replay["worker_did"])
        a.expect_error("second_worker_rejected", "duplicate_lease", e0.claim_checked, conn,
                       owner_kind="crew", worker_id="maker.w2", node_id="dup.node", ttl_s=120,
                       idempotency_key="claim-key-2")
        a.expect_error("conflicting_key_body_rejected", "idempotency_conflict", e0.claim_checked, conn,
                       owner_kind="crew", worker_id="maker.w2", node_id="dup.node", ttl_s=120,
                       idempotency_key="claim-key-1")
        active = conn.execute("SELECT COUNT(*) FROM leases WHERE status='active'").fetchone()[0]
        a.expect("exactly_one_active_lease", 1, active)
        total = conn.execute("SELECT COUNT(*) FROM leases").fetchone()[0]
        a.expect("exactly_one_lease_row", 1, total)
        subject = {"node_id": "dup.node", "lease_id": first["lease_id"], "fence_token": first["fence_token"],
                   "worker_did": first["worker_did"]}
    finally:
        conn.close()
    return _result("duplicate_claim_rejection", subject, a)


def gate_2_stale_epoch(state_dir, workspace):
    a = Assertions()
    conn = db.open_db(state_dir)
    try:
        imports.import_node(conn, node_doc("stale.node"))
        first = e0.claim_checked(conn, owner_kind="crew", worker_id="maker.w1", node_id="stale.node", ttl_s=120)
        conn.execute("UPDATE leases SET heartbeat_at_ms=acquired_at_ms, expires_at_ms=acquired_at_ms+1 WHERE lease_id=?",
                     (first["lease_id"],))
        second = e0.claim_checked(conn, owner_kind="crew", worker_id="maker.w2", node_id="stale.node", ttl_s=120)
        a.expect("reclaim_new_epoch", True, second["fence_token"] > first["fence_token"])
        a.expect("reclaim_new_did", True, second["worker_did"] != first["worker_did"])
        a.expect_error("stale_epoch_renew_rejected", "stale_epoch", e0.lease_renew, conn,
                       second["lease_id"], first["fence_token"], ttl_s=120)
        a.expect_error("stale_epoch_release_rejected", "stale_epoch", e0.lease_release, conn,
                       second["lease_id"], first["fence_token"])
        a.expect_error("stale_epoch_tool_rejected", "stale_epoch", e0.authorize_tool, conn,
                       lease_id=second["lease_id"], fence_token=first["fence_token"],
                       did=second["worker_did"], tool="python")
        renewed = e0.lease_renew(conn, second["lease_id"], second["fence_token"], ttl_s=180)
        a.expect("current_epoch_renew_allowed", second["fence_token"], renewed["fence_token"])
        a.expect("renew_extends_ttl", 180, renewed["ttl_s"])
        released = e0.lease_release(conn, second["lease_id"], second["fence_token"])
        a.expect("current_epoch_release", "released", released["status"])
        a.expect_error("released_lease_renew_rejected", "lease_not_active", e0.lease_renew, conn,
                       second["lease_id"], second["fence_token"], ttl_s=120)
        subject = {"lease_id": second["lease_id"], "current_epoch": second["fence_token"],
                   "stale_epoch": first["fence_token"], "worker_did": second["worker_did"]}
    finally:
        conn.close()
    return _result("stale_epoch_rejection", subject, a)


def gate_3_no_lease_tool_denial(state_dir, workspace):
    a = Assertions()
    conn = db.open_db(state_dir)
    try:
        imports.import_node(conn, node_doc("tools.node", path="arniko/parity/errors/"))
        for tool in e0.TOOLS:
            a.expect_error(f"no_lease_denies_{tool}", "no_lease", e0.authorize_tool, conn,
                           lease_id=None, fence_token=None, did="did:key:zUnleased", tool=tool)
        lease = e0.claim_checked(conn, owner_kind="crew", worker_id="maker.w1", node_id="tools.node", ttl_s=120)
        for tool in e0.TOOLS:
            allowed = e0.authorize_tool(conn, lease_id=lease["lease_id"], fence_token=lease["fence_token"],
                                        did=lease["worker_did"], tool=tool)
            a.expect(f"leased_allows_{tool}", True, allowed["allowed"])
        a.expect("leased_allows_scoped_path", True, e0.authorize_tool(
            conn, lease_id=lease["lease_id"], fence_token=lease["fence_token"], did=lease["worker_did"],
            tool="file", path="arniko/parity/errors/errors.py")["allowed"])
        a.expect_error("out_of_scope_path_denied", "path_not_leased", e0.authorize_tool, conn,
                       lease_id=lease["lease_id"], fence_token=lease["fence_token"], did=lease["worker_did"],
                       tool="file", path="arniko/other/escape.py")
        a.expect_error("wrong_identity_denied", "identity_mismatch", e0.authorize_tool, conn,
                       lease_id=lease["lease_id"], fence_token=lease["fence_token"], did="did:key:zImpostor",
                       tool="python")
        a.expect_error("unknown_tool_denied", "tool_not_allowed", e0.authorize_tool, conn,
                       lease_id=lease["lease_id"], fence_token=lease["fence_token"], did=lease["worker_did"],
                       tool="shell")
        e0.lease_release(conn, lease["lease_id"], lease["fence_token"])
        for tool in e0.TOOLS:
            a.expect_error(f"released_lease_denies_{tool}", "lease_not_active", e0.authorize_tool, conn,
                           lease_id=lease["lease_id"], fence_token=lease["fence_token"],
                           did=lease["worker_did"], tool=tool)
        subject = {"node_id": "tools.node", "lease_id": lease["lease_id"], "worker_did": lease["worker_did"]}
    finally:
        conn.close()
    return _result("no_lease_tool_denial", subject, a)


def gate_4_checker_abstain(state_dir, workspace):
    a = Assertions()
    conn = db.open_db(state_dir)
    try:
        for node_id in ("chk.abstain", "chk.absent", "chk.approve", "chk.reject"):
            imports.import_node(conn, node_doc(node_id, path=f"arniko/parity/{node_id.replace('.', '-')}/"))
        e0.register_pool(conn, pool_id="capy.checker", kind="capy", box_id="box-capy")

        abstain_lease = e0.claim_checked(conn, owner_kind="crew", worker_id="maker.abstain", node_id="chk.abstain", ttl_s=120)
        assignment = e0.assign_checker(conn, node_id="chk.abstain", pool_id="capy.checker",
                                       maker_owner=abstain_lease["owner"], maker_did=abstain_lease["worker_did"])
        a.expect("checker_did_independent", True, assignment["checker_did"] != assignment["maker_did"])
        a.expect_error("self_review_rejected", "self_review", e0.record_verdict, conn,
                       assignment_id=assignment["assignment_id"], checker_did=assignment["maker_did"],
                       checker_owner=assignment["maker_owner"], verdict="approve")
        a.expect_error("wrong_checker_identity_rejected", "checker_identity_mismatch", e0.record_verdict, conn,
                       assignment_id=assignment["assignment_id"], checker_did=e0.new_did(),
                       checker_owner="capy:other", verdict="approve")
        e0.record_verdict(conn, assignment_id=assignment["assignment_id"], checker_did=assignment["checker_did"],
                          checker_owner="capy:checker-abstain", verdict="abstain")
        decided = e0.checker_decision(conn, "chk.abstain")
        a.expect("abstain_fails_closed", {"decision": "hold", "reason": "abstain"},
                 {"decision": decided["decision"], "reason": decided["reason"]})
        absent = e0.checker_decision(conn, "chk.absent")
        a.expect("absent_verdict_fails_closed", {"decision": "hold", "reason": "absent_verdict"},
                 {"decision": absent["decision"], "reason": absent["reason"]})

        approve_lease = e0.claim_checked(conn, owner_kind="crew", worker_id="maker.approve", node_id="chk.approve", ttl_s=120)
        approve_assignment = e0.assign_checker(conn, node_id="chk.approve", pool_id="capy.checker",
                                               maker_owner=approve_lease["owner"], maker_did=approve_lease["worker_did"])
        e0.record_verdict(conn, assignment_id=approve_assignment["assignment_id"],
                          checker_did=approve_assignment["checker_did"], checker_owner="capy:checker-approve",
                          verdict="approve")
        approved = e0.checker_decision(conn, "chk.approve")
        a.expect("independent_approve_allowed", "approved", approved["decision"])

        reject_lease = e0.claim_checked(conn, owner_kind="crew", worker_id="maker.reject", node_id="chk.reject", ttl_s=120)
        reject_assignment = e0.assign_checker(conn, node_id="chk.reject", pool_id="capy.checker",
                                              maker_owner=reject_lease["owner"], maker_did=reject_lease["worker_did"])
        e0.record_verdict(conn, assignment_id=reject_assignment["assignment_id"],
                          checker_did=reject_assignment["checker_did"], checker_owner="capy:checker-reject",
                          verdict="reject")
        rejected = e0.checker_decision(conn, "chk.reject")
        a.expect("reject_fails_closed", {"decision": "hold", "reason": "reject"},
                 {"decision": rejected["decision"], "reason": rejected["reason"]})
        subject = {"checker_did": assignment["checker_did"], "maker_did": assignment["maker_did"],
                   "approve_verdict_id": approved["verdict_id"]}
    finally:
        conn.close()
    return _result("independent_checker_abstain_fail_closed", subject, a)


def gate_5_disk_floor(state_dir, workspace):
    a = Assertions()
    floor = e0.FLOOR_BYTES
    a.expect("floor_is_exact_10gib", 10737418240, floor)
    a.expect_error("floor_minus_one_refused", "disk_below_floor", e0.disk_preflight, floor - 1)
    a.expect("floor_exact_passes", True, e0.disk_preflight(floor)["passed"])
    a.expect_error("negative_reading_rejected", "invalid_disk_reading", e0.disk_preflight, -1)
    conn = db.open_db(state_dir)
    try:
        imports.import_node(conn, node_doc("disk.node"))
        a.expect_error("claim_below_floor_refused", "disk_below_floor", e0.claim_checked, conn,
                       owner_kind="crew", worker_id="maker.disk", node_id="disk.node", ttl_s=120,
                       free_bytes=floor - 1)
        a.expect("no_lease_after_refusal", 0,
                 conn.execute("SELECT COUNT(*) FROM leases WHERE node_id='disk.node'").fetchone()[0])
        lease = e0.claim_checked(conn, owner_kind="crew", worker_id="maker.disk", node_id="disk.node",
                                 ttl_s=120, free_bytes=floor)
        a.expect("claim_at_floor_passes", True, bool(lease["lease_id"]))
        subject = {"floor_bytes": floor, "refused_free_bytes": floor - 1, "lease_id": lease["lease_id"],
                   "worker_did": lease["worker_did"]}
    finally:
        conn.close()
    return _result("disk_10gib_floor", subject, a)


def gate_6_multi_pool_checker(state_dir, workspace):
    a = Assertions()
    conn = db.open_db(state_dir)
    try:
        imports.import_node(conn, node_doc("pool.node"))
        lease = e0.claim_checked(conn, owner_kind="crew", worker_id="maker.pool", node_id="pool.node", ttl_s=120)
        e0.register_pool(conn, pool_id="capy.checker", kind="capy", box_id="box-capy")
        e0.register_pool(conn, pool_id="headless.checker", kind="headless", box_id="box-headless",
                         route="opencode/deepseek-v4.1-flash-free", wake_authorized=True)
        e0.register_pool(conn, pool_id="readonly.box", kind="box", box_id="box-ro", read_only=True)
        a.expect_error("headless_requires_route", "route_required", e0.register_pool, conn,
                       pool_id="headless.noroute", kind="headless", box_id="box-nr", wake_authorized=True)
        e0.register_pool(conn, pool_id="headless.nowake", kind="headless", box_id="box-nw",
                         route="opencode/test", wake_authorized=False)
        a.expect_error("headless_requires_authorized_wake", "wake_not_authorized", e0.assign_checker, conn,
                       node_id="pool.node", pool_id="headless.nowake",
                       maker_owner=lease["owner"], maker_did=lease["worker_did"])
        e0.register_pool(conn, pool_id="writable.box", kind="box", box_id="box-rw", read_only=False)
        a.expect_error("second_box_must_be_read_only", "checker_box_not_read_only", e0.assign_checker, conn,
                       node_id="pool.node", pool_id="writable.box",
                       maker_owner=lease["owner"], maker_did=lease["worker_did"])
        checker_dids, exercised = [], []
        for pool_id in ("capy.checker", "headless.checker", "readonly.box"):
            assignment = e0.assign_checker(conn, node_id="pool.node", pool_id=pool_id,
                                           maker_owner=lease["owner"], maker_did=lease["worker_did"])
            a.expect(f"{pool_id}_fresh_did", True,
                     assignment["checker_did"] != lease["worker_did"] and assignment["checker_did"] not in checker_dids)
            checker_dids.append(assignment["checker_did"])
            exercised.append(assignment["pool_kind"])
            e0.record_verdict(conn, assignment_id=assignment["assignment_id"],
                              checker_did=assignment["checker_did"], checker_owner=f"{pool_id}:checker",
                              verdict="approve")
        a.expect("three_pool_kinds_exercised", ["capy", "headless", "box"], exercised)
        a.expect("distinct_checker_dids", 3, len(set(checker_dids)))
        a.expect("pool_exercise_approved", "approved", e0.checker_decision(conn, "pool.node")["decision"])
        subject = {"maker_did": lease["worker_did"], "checker_dids": checker_dids,
                   "pools": ["capy.checker", "headless.checker", "readonly.box"]}
    finally:
        conn.close()
    return _result("multi_pool_checker_exercise", subject, a)


def _seed_repo(repo):
    def git(*args):
        return e0._git(repo, *args)

    repo.mkdir(parents=True, exist_ok=True)
    git("init", "-q", "-b", "main")
    (repo / "README.md").write_text("e0 rail fixture\n", encoding="utf-8")
    git("add", "-A")
    git("commit", "-q", "-m", "base")
    return git, git("rev-parse", "main")


def _branch_commit(repo, git, branch, files):
    git("checkout", "-q", "-b", branch, "main")
    for name, content in files.items():
        target = repo / name
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(content, encoding="utf-8")
    git("add", "-A")
    git("commit", "-q", "-m", f"{branch} change")
    sha = git("rev-parse", "HEAD")
    git("checkout", "-q", "main")
    return sha


def gate_7_merge_car(state_dir, workspace):
    a = Assertions()
    repo = Path(workspace) / "rail-repo"
    git, base = _seed_repo(repo)
    pr_a = _branch_commit(repo, git, "pr-a", {"a.txt": "alpha\n"})
    pr_b = _branch_commit(repo, git, "pr-b", {"b.txt": "beta\n"})
    conn = db.open_db(state_dir)
    try:
        car = e0.build_merge_car(conn, repo, "main", [pr_a, pr_b], car_id="car-disjoint")
        a.expect("disjoint_car_integrated", True, car["integrated_commit"] != base)
        a.expect("car_member_count", 2, len(car["members"]))
        published = e0.publish_merge_car(conn, repo, "car-disjoint", gate_result="pass")
        a.expect("disjoint_car_published", True, published["published"])
        a.expect("main_ff_to_integrated", car["integrated_commit"], git("rev-parse", "main"))
        ancestor = subprocess.run(["git", "-C", str(repo), "merge-base", "--is-ancestor", base, car["integrated_commit"]])
        a.expect("main_fast_forwarded", 0, ancestor.returncode)
        a.expect("pr_a_file_on_main", "alpha", git("show", "main:a.txt"))
        a.expect("pr_b_file_on_main", "beta", git("show", "main:b.txt"))

        overlap_a = _branch_commit(repo, git, "pr-overlap-a", {"shared.txt": "one\n"})
        git("checkout", "-q", "-b", "pr-overlap-b", base)
        (repo / "shared.txt").write_text("two\n", encoding="utf-8")
        git("add", "-A")
        git("commit", "-q", "-m", "overlap b")
        overlap_b = git("rev-parse", "HEAD")
        git("checkout", "-q", "main")
        a.expect_error("overlapping_prs_serialized", "overlapping_car", e0.build_merge_car, conn,
                       repo, "main", [overlap_a, overlap_b], car_id="car-overlap")

        pr_red = _branch_commit(repo, git, "pr-red", {"red.txt": "red\n"})
        red_car = e0.build_merge_car(conn, repo, "main", [pr_red], car_id="car-red")
        main_before = git("rev-parse", "main")
        red_result = e0.publish_merge_car(conn, repo, "car-red", gate_result="fail")
        a.expect("red_car_not_published", False, red_result["published"])
        a.expect("red_car_state", "rolled_back", red_result["state"])
        a.expect("red_car_leaves_main_unchanged", main_before, git("rev-parse", "main"))
        a.expect("red_car_state_stored", "rolled_back",
                 conn.execute("SELECT state FROM e0_merge_cars WHERE car_id='car-red'").fetchone()["state"])

        pr_late = _branch_commit(repo, git, "pr-late", {"late.txt": "late\n"})
        late_car = e0.build_merge_car(conn, repo, "main", [pr_late], car_id="car-late")
        (repo / "advance.txt").write_text("advanced\n", encoding="utf-8")
        git("add", "-A")
        git("commit", "-q", "-m", "advance main")
        advanced_main = git("rev-parse", "main")
        a.expect_error("stale_main_refused", "stale_main", e0.publish_merge_car, conn,
                       repo, "car-late", gate_result="pass")
        a.expect("stale_main_unchanged", advanced_main, git("rev-parse", "main"))
        subject = {"base": base, "car_id": "car-disjoint", "integrated": car["integrated_commit"],
                   "red_integrated": red_car["integrated_commit"], "advanced_main": advanced_main}
    finally:
        conn.close()
    return _result("disjoint_car_ff_and_red_rollback", subject, a)


def gate_8_restart_replay(state_dir, workspace):
    a = Assertions()
    conn = db.open_db(state_dir)
    request = {"head": "sha256:" + "a" * 64, "base": "sha256:" + "b" * 64, "branch": "e0/restart"}
    try:
        intent = e0.prepare_intent(conn, idempotency_key="effect:push:1", effect_key="git_push:restart",
                                   request=request)
        a.expect("intent_prepared", "prepared", intent["status"])
        dup = e0.prepare_intent(conn, idempotency_key="effect:push:1", effect_key="git_push:restart", request=request)
        a.expect("same_key_body_deduplicated", True, dup.get("deduplicated") is True and dup["intent_id"] == intent["intent_id"])
        a.expect_error("same_key_different_body_conflict", "idempotency_conflict", e0.prepare_intent, conn,
                       idempotency_key="effect:push:1", effect_key="git_push:restart", request={**request, "head": "changed"})
        dispatched = e0.dispatch_intent(conn, intent["intent_id"])
        a.expect("dispatched_once", (1, "dispatched"), (dispatched["send_count"], dispatched["status"]))
        unknown = e0.record_provider_result(conn, intent["intent_id"], "unknown")
        a.expect("provider_unknown_recorded", "unknown", unknown["status"])
        a.expect_error("unknown_effect_holds_retry", "effect_unknown_hold", e0.dispatch_intent, conn, intent["intent_id"])
        timer = e0.schedule_timer(conn, timer_id="timer-restart", kind="effect_readback",
                                  subject_id=intent["intent_id"], due_at_ms=100, payload={"intent_id": intent["intent_id"]},
                                  expected_epoch=7)
        a.expect("timer_scheduled", "scheduled", timer["state"])
        receipt = e0.append_receipt(conn, event="restart.probe", subject_id="e0-restart", body={"epoch": 7},
                                    event_id="evt-restart-probe-1")
        chain_before = e0.verify_receipt_chain(conn)
        a.expect("chain_valid_before_restart", True, chain_before["valid"])
        snapshot = {
            "intent": dict(conn.execute("SELECT intent_id,status,send_count,request_sha256,updated_at_ms FROM e0_outbox_intents WHERE intent_id=?",
                                        (intent["intent_id"],)).fetchone()),
            "timer": dict(conn.execute("SELECT timer_id,state,due_at_ms,expected_epoch FROM e0_durable_timers WHERE timer_id='timer-restart'").fetchone()),
            "receipt_seq": receipt["chain_seq"], "head_seq": chain_before["head_seq"],
        }
    finally:
        conn.close()

    conn = db.open_db(state_dir)
    try:
        intent_after = dict(conn.execute("SELECT intent_id,status,send_count,request_sha256,updated_at_ms FROM e0_outbox_intents WHERE intent_id=?",
                                         (intent["intent_id"],)).fetchone())
        timer_after = dict(conn.execute("SELECT timer_id,state,due_at_ms,expected_epoch FROM e0_durable_timers WHERE timer_id='timer-restart'").fetchone())
        a.expect("intent_state_survives_restart", snapshot["intent"], intent_after)
        a.expect("timer_state_survives_restart", snapshot["timer"], timer_after)
        replay_prepare = e0.prepare_intent(conn, idempotency_key="effect:push:1", effect_key="git_push:restart", request=request)
        a.expect("prepare_replay_after_restart", True,
                 replay_prepare.get("deduplicated") is True and replay_prepare["intent_id"] == intent["intent_id"])
        a.expect("intent_count_after_replay", 1,
                 conn.execute("SELECT COUNT(*) FROM e0_outbox_intents WHERE idempotency_key='effect:push:1'").fetchone()[0])
        replay_receipt = e0.append_receipt(conn, event="restart.probe", subject_id="e0-restart", body={"epoch": 7},
                                           event_id="evt-restart-probe-1")
        a.expect("receipt_replay_noop", True, replay_receipt.get("replayed") is True and replay_receipt["chain_seq"] == snapshot["receipt_seq"])
        a.expect("receipt_head_unchanged_by_replay", snapshot["head_seq"], e0.verify_receipt_chain(conn)["head_seq"])
        sweeper = e0.acquire_sweeper(conn, "timer-sweeper", "sweeper.restart", at_ms=100, ttl_ms=30000)
        swept = e0.sweep_once(conn, "timer-sweeper", "sweeper.restart", sweeper["fencing_epoch"], at_ms=100)
        a.expect("due_timer_applied_after_restart", 1, swept["count"])
        a.expect("timer_applied_state", "applied",
                 conn.execute("SELECT state FROM e0_durable_timers WHERE timer_id='timer-restart'").fetchone()["state"])
        a.expect("sweep_replay_applies_nothing", 0,
                 e0.sweep_once(conn, "timer-sweeper", "sweeper.restart", sweeper["fencing_epoch"], at_ms=100)["count"])
        chain_after = e0.verify_receipt_chain(conn)
        a.expect("chain_valid_after_restart", True, chain_after["valid"])
        a.expect("chain_extended_monotonically", True, chain_after["head_seq"] > snapshot["head_seq"])
        sweep_intents = conn.execute("SELECT COUNT(*) FROM e0_outbox_intents WHERE idempotency_key='sweep:timer-restart'").fetchone()[0]
        a.expect("sweep_intent_single", 1, sweep_intents)
        subject = {"intent_id": intent["intent_id"], "timer_id": "timer-restart",
                   "head_seq_before": snapshot["head_seq"], "head_seq_after": chain_after["head_seq"]}
    finally:
        conn.close()
    return _result("outbox_timer_receipt_restart_replay", subject, a)


def gate_9_sweeper_and_owner_locks(state_dir, workspace):
    a = Assertions()
    conn = db.open_db(state_dir)
    try:
        one = e0.acquire_sweeper(conn, "timer-sweeper", "sweeper.one", at_ms=1000, ttl_ms=5000)
        a.expect("first_sweeper_epoch", (1, True), (one["fencing_epoch"], one["acquired"]))
        e0.schedule_timer(conn, timer_id="t1", kind="lease_expiry", subject_id="node-1", due_at_ms=1000,
                          payload={"node_id": "node-1"}, expected_epoch=1)
        a.expect_error("second_sweeper_rejected_while_held", "sweeper_lease_held", e0.acquire_sweeper, conn,
                       "timer-sweeper", "sweeper.two", at_ms=1000, ttl_ms=5000)
        applied = e0.sweep_once(conn, "timer-sweeper", "sweeper.one", one["fencing_epoch"], at_ms=1000)
        a.expect("due_timer_swept_once", (1, "t1"), (applied["count"], applied["applied"][0]["timer_id"] if applied["applied"] else None))
        a.expect("second_sweep_empty", 0,
                 e0.sweep_once(conn, "timer-sweeper", "sweeper.one", one["fencing_epoch"], at_ms=1000)["count"])
        two = e0.acquire_sweeper(conn, "timer-sweeper", "sweeper.two", at_ms=20000, ttl_ms=5000)
        a.expect("takeover_increments_epoch", True, two["fencing_epoch"] > one["fencing_epoch"])
        a.expect_error("old_sweeper_epoch_rejected", "stale_sweeper", e0.sweep_once, conn,
                       "timer-sweeper", "sweeper.one", one["fencing_epoch"], at_ms=20001)
        e0.schedule_timer(conn, timer_id="t2", kind="worker_retry", subject_id="node-2", due_at_ms=20000,
                          payload={"node_id": "node-2"}, expected_epoch=2)
        applied_two = e0.sweep_once(conn, "timer-sweeper", "sweeper.two", two["fencing_epoch"], at_ms=20000)
        a.expect("new_sweeper_epoch_applies_due", (1, "t2"),
                 (applied_two["count"], applied_two["applied"][0]["timer_id"] if applied_two["applied"] else None))
        a.expect_error("expired_unreplaced_sweeper_rejected", "sweeper_lease_expired", e0.sweep_once, conn,
                       "timer-sweeper", "sweeper.two", two["fencing_epoch"], at_ms=60000)

        imports.import_node(conn, node_doc("hot.a", path="sandboxes/box-a/"))
        imports.import_node(conn, node_doc("hot.b", path="sandboxes/box-b/"))
        lease_a = e0.claim_checked(conn, owner_kind="crew", worker_id="maker.a", node_id="hot.a", ttl_s=120)
        lease_b = e0.claim_checked(conn, owner_kind="crew", worker_id="maker.b", node_id="hot.b", ttl_s=120)
        a.expect("disjoint_sandbox_leases_coexist", True, lease_a["lease_id"] != lease_b["lease_id"])
        hot_path = "arniko/shared/hot.py"
        owner_key, normalized = e0.owner_key_for(hot_path)
        locks_a = e0.acquire_owner_locks(conn, lease_a["lease_id"], lease_a["fence_token"], [hot_path])
        a.expect("hot_owner_key_matches", [{"owner_key": owner_key, "normalized_path": normalized}], locks_a["owner_keys"])
        a.expect_error("same_hot_file_owner_conflict", "owner_conflict", e0.acquire_owner_locks, conn,
                       lease_b["lease_id"], lease_b["fence_token"], [hot_path])
        a.expect_error("stale_epoch_cannot_release_lock", "stale_epoch", e0.release_owner_locks, conn,
                       lease_a["lease_id"], lease_a["fence_token"] + 100)
        released = e0.release_owner_locks(conn, lease_a["lease_id"], lease_a["fence_token"])
        a.expect("owner_lock_released", 1, released["released"])
        locks_b = e0.acquire_owner_locks(conn, lease_b["lease_id"], lease_b["fence_token"], [hot_path])
        a.expect("hot_file_lock_transfers_after_release", owner_key, locks_b["owner_keys"][0]["owner_key"])
        e0.lease_release(conn, lease_b["lease_id"], lease_b["fence_token"])
        a.expect("lease_release_clears_owner_locks", 0,
                 conn.execute("SELECT COUNT(*) FROM owner_file_locks").fetchone()[0])
        subject = {"sweeper_name": "timer-sweeper", "epochs": [one["fencing_epoch"], two["fencing_epoch"]],
                   "owner_key": owner_key, "leases": [lease_a["lease_id"], lease_b["lease_id"]]}
    finally:
        conn.close()
    return _result("fenced_sweeper_and_owner_file_locks", subject, a)


GATES = (
    ("duplicate_claim_rejection", gate_1_duplicate_claim),
    ("stale_epoch_rejection", gate_2_stale_epoch),
    ("no_lease_tool_denial", gate_3_no_lease_tool_denial),
    ("independent_checker_abstain_fail_closed", gate_4_checker_abstain),
    ("disk_10gib_floor", gate_5_disk_floor),
    ("multi_pool_checker_exercise", gate_6_multi_pool_checker),
    ("disjoint_car_ff_and_red_rollback", gate_7_merge_car),
    ("outbox_timer_receipt_restart_replay", gate_8_restart_replay),
    ("fenced_sweeper_and_owner_file_locks", gate_9_sweeper_and_owner_locks),
)


def run_all(main_state_dir, workspace):
    workspace = Path(workspace)
    workspace.mkdir(parents=True, exist_ok=True)
    conn = db.open_db(main_state_dir)
    results = []
    try:
        for name, scenario in GATES:
            gate_workspace = workspace / name
            gate_workspace.mkdir(parents=True, exist_ok=True)
            gate_state = gate_workspace / "state"
            db.migrate(str(gate_state))
            result = scenario(gate_state, gate_workspace)
            if not result["passed"]:
                raise AssertionError(f"E0 gate {name} did not pass")
            e0.append_receipt(conn, event="e0.gate.passed", subject_id=name,
                              body={"gate": name, "assertion_count": len(result["assertions"]),
                                    "subject": result["subject"]},
                              event_id=f"e0-gate-passed-{name}")
            results.append(result)
        chain = e0.verify_receipt_chain(conn)
        if not chain["valid"] or chain["head_seq"] != len(GATES):
            raise AssertionError(f"E0 gate receipt chain invalid: {chain}")
    finally:
        conn.close()
    return {"passed": all(r["passed"] for r in results), "gate_count": len(results),
            "gates": results, "receipt_chain": chain}
