from rail_fixtures import REPO, Env, expect
from dag_ctl import rail, runner_pool
def test_local_forge_single_slot_workdir_fencing_and_job_binding(tmp_path):
    with Env(tmp_path, 1) as e:
        R = "root-a"; reg, disp, comp, canc = runner_pool.register_runner, runner_pool.dispatch_job, runner_pool.complete_job, runner_pool.cancel_job
        car = e.build(admission="rehearsal"); att = "sha256:" + "a" * 64; lf = dict(root_dag_id=R, runner_id="local-forge", label="forge-local", workdir="/srv/forge/work/local-forge", local_forge=True)
        reg_ = reg(e.conn, **lf)
        assert reg_["capacity"] == 1 and reg_["local_forge"] is True and reg_["fencing_epoch"] == 1 and reg_["replayed"] is False and reg(e.conn, **lf)["replayed"] is True
        expect("local_forge_capacity", reg, e.conn, root_dag_id=R, runner_id="lf2", label="lf2", workdir="/w/lf2", capacity=2, local_forge=True); expect("local_forge_limit", reg, e.conn, root_dag_id=R, runner_id="lf2", label="lf2", workdir="/w/lf2", local_forge=True)
        expect("workdir_conflict", reg, e.conn, root_dag_id=R, runner_id="r2", label="r2", workdir="/srv/forge/work/local-forge"); expect("runner_label_taken", reg, e.conn, root_dag_id=R, runner_id="r3", label="forge-local", workdir="/w/r3")
        expect("runner_conflict", reg, e.conn, root_dag_id=R, runner_id="local-forge", label="other", workdir="/srv/forge/work/local-forge", local_forge=True)
        job = disp(e.conn, root_dag_id=R, car_id=car["car_id"], runner_id="local-forge", attempt=1, lease_epoch=1, attestation_sha256=att)
        assert job["state"] == "dispatched" and job["repo_ref"] == REPO and job["base_head"] == e.base and job["train_head"] == car["integrated_commit_git"] and job["workdir"] == "/srv/forge/work/local-forge" and job["label"] == "forge-local" and job["attempt"] == 1 and job["lease_epoch"] == 1
        assert job["job_digest"].startswith("sha256:") and len(job["job_digest"]) == 71 and job["intent_id"].startswith("sha256:") and e.conn.execute("SELECT COUNT(*) FROM outbox_intents WHERE effect_kind='dispatch_job' AND effect_status='prepared'").fetchone()[0] == 1 and e.conn.execute("SELECT COUNT(*) FROM durable_timers WHERE kind='worker_retry' AND subject_id=? AND state='scheduled'", (job["job_id"],)).fetchone()[0] == 1
        again = disp(e.conn, root_dag_id=R, car_id=car["car_id"], runner_id="local-forge", attempt=1, lease_epoch=1, attestation_sha256=att)
        assert again["replayed"] is True and again["job_id"] == job["job_id"] and e.conn.execute("SELECT COUNT(*) FROM runner_jobs").fetchone()[0] == 1
        expect("duplicate_job", disp, e.conn, root_dag_id=R, car_id=car["car_id"], runner_id="local-forge", attempt=1, lease_epoch=1, attestation_sha256="sha256:" + "c" * 64); expect("runner_capacity", disp, e.conn, root_dag_id=R, car_id=car["car_id"], runner_id="local-forge", attempt=2, lease_epoch=1, attestation_sha256=att)
        expect("stale_epoch", disp, e.conn, root_dag_id=R, car_id=car["car_id"], runner_id="local-forge", attempt=2, lease_epoch=9, attestation_sha256=att); expect("result_sha_mismatch", comp, e.conn, root_dag_id=R, job_id=job["job_id"], runner_id="local-forge", lease_epoch=1, result_sha="f" * 40)
        expect("runner_mismatch", comp, e.conn, root_dag_id=R, job_id=job["job_id"], runner_id="other", lease_epoch=1, result_sha=job["train_head"]); expect("workdir_mismatch", comp, e.conn, root_dag_id=R, job_id=job["job_id"], runner_id="local-forge", lease_epoch=1, result_sha=job["train_head"], workdir="/elsewhere")
        assert runner_pool.rotate_runner_epoch(e.conn, root_dag_id=R, runner_id="local-forge")["fencing_epoch"] == 2
        expect("stale_epoch", comp, e.conn, root_dag_id=R, job_id=job["job_id"], runner_id="local-forge", lease_epoch=1, result_sha=job["train_head"]); expect("stale_epoch", comp, e.conn, root_dag_id=R, job_id=job["job_id"], runner_id="local-forge", lease_epoch=2, result_sha=job["train_head"])
        cancelled = canc(e.conn, root_dag_id=R, job_id=job["job_id"], runner_id="local-forge", reason="epoch rotated")
        assert cancelled["job"]["state"] == "cancelled" and cancelled["cancel_intent_id"].startswith("sha256:") and cancelled["effect_status"] == "acknowledged" and e.conn.execute("SELECT effect_status FROM outbox_intents WHERE effect_kind='cancel_job'").fetchone()[0] == "acknowledged"
        expect("job_not_active", canc, e.conn, root_dag_id=R, job_id=job["job_id"], runner_id="local-forge")
        job2 = disp(e.conn, root_dag_id=R, car_id=car["car_id"], runner_id="local-forge", attempt=2, lease_epoch=2, attestation_sha256=att)
        assert job2["job_id"] != job["job_id"] and job2["attempt"] == 2
        expect("runner_mismatch", comp, e.conn, root_dag_id=R, job_id=job2["job_id"], runner_id="other", lease_epoch=2, result_sha=job2["train_head"])
        done = comp(e.conn, root_dag_id=R, job_id=job2["job_id"], runner_id="local-forge", lease_epoch=2, result_sha=job2["train_head"], workdir="/srv/forge/work/local-forge")
        assert done["state"] == "succeeded" and done["result_sha"] == job2["train_head"]; expect("job_not_active", comp, e.conn, root_dag_id=R, job_id=job2["job_id"], runner_id="local-forge", lease_epoch=2, result_sha=job2["train_head"])
        expect("runner_mismatch", canc, e.conn, root_dag_id=R, job_id=job2["job_id"], runner_id="other")
def test_workdir_fenced_multi_slot_runner_and_car_state_binding(tmp_path):
    with Env(tmp_path, 1) as e:
        R = "root-a"; reg, disp = runner_pool.register_runner, runner_pool.dispatch_job; car = e.build(admission="rehearsal"); att = "sha256:" + "b" * 64
        reg(e.conn, root_dag_id=R, runner_id="forge-1", label="forge-1", workdir="/w/forge-1", capacity=2)
        j1 = disp(e.conn, root_dag_id=R, car_id=car["car_id"], runner_id="forge-1", attempt=1, lease_epoch=1, attestation_sha256=att); assert j1["train_head"] == car["integrated_commit_git"]
        expect("workdir_fenced", disp, e.conn, root_dag_id=R, car_id=car["car_id"], runner_id="forge-1", attempt=2, lease_epoch=1, attestation_sha256=att)
        reg(e.conn, root_dag_id=R, runner_id="forge-2", label="forge-2", workdir="/w/forge-2", capacity=1)
        j2 = disp(e.conn, root_dag_id=R, car_id=car["car_id"], runner_id="forge-2", attempt=2, lease_epoch=1, attestation_sha256=att)
        assert j2["workdir"] == "/w/forge-2" and j2["train_head"] == car["integrated_commit_git"] and j2["job_id"] != j1["job_id"]
        rail.rollback_car(e.conn, root_dag_id=R, car_id=car["car_id"], reason="failed", failed_node="n0", evidence="sha256:" + "7" * 64)
        expect("car_state", disp, e.conn, root_dag_id=R, car_id=car["car_id"], runner_id="forge-1", attempt=3, lease_epoch=1, attestation_sha256=att); expect("car_not_found", disp, e.conn, root_dag_id=R, car_id="car-" + "0" * 24, runner_id="forge-1", attempt=3, lease_epoch=1, attestation_sha256=att)
