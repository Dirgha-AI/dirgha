import json, os, subprocess, sys
from pathlib import Path
ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "src"))
from dag_ctl import db, gitea, imports, rail
ENV = {**os.environ, "GIT_AUTHOR_NAME": "t", "GIT_AUTHOR_EMAIL": "t@t", "GIT_COMMITTER_NAME": "t", "GIT_COMMITTER_EMAIL": "t@t", "GIT_CONFIG_GLOBAL": "/dev/null", "GIT_CONFIG_SYSTEM": "/dev/null"}
REPO, REPO_UUID, IMAGE = "Dirgha-AI/arniko", "00000000-0000-4000-8000-000000000001", "a" * 64
KINDS, CHECKS = ("git-diff", "ci-fast", "arniko-sast"), ("lint", "typecheck", "unit", "drift", "secret-scan", "review-guard")
def git(cwd, *args):
    proc = subprocess.run(["git", *args], cwd=str(cwd), capture_output=True, text=True, env=ENV)
    assert proc.returncode == 0, (args, proc.stderr)
    return proc.stdout.strip()
def node_doc(node_id, path):
    return {"id": node_id, "title": "t", "kind": "build", "inputs": {}, "outputs": {}, "depends_on": [], "lease_scope_paths": [{"repo_id": REPO_UUID, "path": path}], "owner_kind": "crew", "priority": "P1", "wave": "A", "state": "queued", "expected_outputs": ["diff"], "execution": {"image_sha256": IMAGE, "argv": ["run"], "egress_allowlist": []}}
class Forge:
    def __init__(self, remote, work, repo=REPO): self.remote, self.work, self.repo, self.commits, self.pulls, self.runs, self.jobs = str(remote), str(work), repo, {}, [], [], {}
    def tree(self, sha): return git(self.work, "rev-parse", f"{sha}^{{tree}}")
    def add_pr(self, number, head, base): self.commits[head] = self.tree(head); self.pulls.append({"number": number, "head_sha": head, "base_sha": base})
    def add_run(self, run_id, head, workflow="gate.yml", jobs=None, status="completed", conclusion="success"):
        self.runs.append({"id": run_id, "head_sha": head, "path": f"{workflow}@refs/heads/train/batch-1", "status": status, "conclusion": conclusion}); self.jobs[run_id] = [{"id": run_id * 10 + i, "name": n, "head_sha": h or head, "conclusion": c} for i, (n, c, h) in enumerate(jobs if jobs is not None else [(n, "success", head) for n in CHECKS])]
    def client(self):
        def transport(method, path, body=None):
            prefix = f"/repos/{self.repo}"
            if path == f"{prefix}/branches/main": return 200, {"commit": {"id": git(self.remote, "rev-parse", "refs/heads/main")}}
            if path.startswith(f"{prefix}/git/commits/"):
                sha = path.rsplit("/", 1)[1]
                if sha not in self.commits:
                    try: self.commits[sha] = self.tree(sha)
                    except Exception: return 404, {}
                return 200, {"sha": sha, "commit": {"tree": {"sha": self.commits[sha]}}}
            if path.split("?")[0] == f"{prefix}/pulls": return 200, [{"number": p["number"], "head": {"sha": p["head_sha"]}, "base": {"sha": p["base_sha"]}} for p in self.pulls]
            if path.split("?")[0] == f"{prefix}/actions/runs": return 200, {"workflow_runs": list(self.runs)}
            if path.startswith(f"{prefix}/actions/runs/") and path.endswith("/jobs"): return 200, {"jobs": self.jobs.get(int(path.split("/")[-2]), [])}
            return 404, {}
        return gitea.GiteaClient(self.repo, transport=transport)
def seed(conn, node_id, head, *, root="root-a", evidence_result="pass", eligible=1, version=1):
    evs = []
    for kind in KINDS:
        eid = f"evidence-{kind}-{node_id}-{root}"
        conn.execute("INSERT OR REPLACE INTO evidence_envelopes(evidence_id,root_dag_id,node_id,node_version,kind,base_tree_sha256,head_git_commit,execution_key_sha256,producer_did,content_sha256,signature,signer_key_id,body_json,created_at_ms) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)", (eid, root, node_id, version, kind, "sha256:" + "b" * 64, head, "sha256:" + "c" * 64, "did:key:maker", "sha256:" + "d" * 64, "0" * 128, "k1", json.dumps({"kind": kind, "result": evidence_result}), 1)); evs.append(eid)
    conn.execute("INSERT OR REPLACE INTO reviews(review_id,root_dag_id,node_id,node_version,candidate_attempt_id,checker_attempt_id,maker_id,reviewer_id,maker_did,reviewer_did,head_git_commit,diff_evidence_id,ci_evidence_id,sast_evidence_id,verdict,findings_json,abstain_reason,signature,eligible,created_at_ms) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)", (f"review-{node_id}-{root}", root, node_id, version, f"att-m-{node_id}", f"att-c-{node_id}", f"maker-{node_id}", f"checker-{node_id}", f"did:key:m-{node_id}", f"did:key:c-{node_id}", head, evs[0], evs[1], evs[2], "approve", "[]", None, "0" * 128, eligible, 1))
class Env:
    def __init__(self, tmp_path, n=5, repo=REPO):
        self.tmp, self.repo, self.state = tmp_path, repo, tmp_path / "state"; assert db.migrate(self.state)["schema_version"] >= 5
        self.remote, self.work = tmp_path / "remote.git", tmp_path / "work"; git(tmp_path, "init", "--bare", "-q", str(self.remote)); self.work.mkdir(); git(self.work, "init", "-q", "-b", "main")
        (self.work / "README.md").write_text("base\n"); git(self.work, "add", "."); git(self.work, "commit", "-qm", "base")
        self.base = git(self.work, "rev-parse", "HEAD"); git(self.work, "remote", "add", "origin", str(self.remote)); git(self.work, "push", "-q", "origin", "main")
        self.heads = []
        for i in range(n):
            git(self.work, "checkout", "-q", "-b", f"pr{i}", self.base); (self.work / f"pkg{i}").mkdir(); (self.work / f"pkg{i}" / f"f{i}.py").write_text(f"x={i}\n"); git(self.work, "add", "."); git(self.work, "commit", "-qm", f"pr{i}"); self.heads.append(git(self.work, "rev-parse", "HEAD"))
        git(self.work, "checkout", "-q", "main"); self.forge = Forge(self.remote, self.work, repo); self.conn = db.open_db(self.state)
        for i, head in enumerate(self.heads):
            imports.import_node(self.conn, node_doc(f"n{i}", f"pkg{i}/")); self.forge.add_pr(i + 1, head, self.base); seed(self.conn, f"n{i}", head)
        self.owner = rail.acquire_rail_owner(self.conn, root_dag_id="root-a", repo=repo, owner="forge:rail"); self.nodes = [f"n{i}" for i in range(n)]
    def __enter__(self): return self
    def __exit__(self, *exc): self.conn.close()
    def build(self, nodes=None, admission="normal", **kw): return rail.build_car(self.conn, root_dag_id="root-a", repo=self.repo, base=self.base, expected_old_main=self.base, nodes=nodes or self.nodes, owner="forge:rail", fencing_epoch=self.owner["fencing_epoch"], git_dir=str(self.work), client=self.forge.client(), allowed_admission=admission, created_ms=1767225600000, **kw)
    def submit(self, car, **kw): return rail.gate_submit(self.conn, root_dag_id="root-a", car_id=car["car_id"], repo=self.repo, workflow="gate.yml", expected_tree=car["integrated_tree_git"], owner="forge:rail", fencing_epoch=self.owner["fencing_epoch"], git_dir=str(self.work), remote=str(self.remote), client=self.forge.client(), **kw)
    def event(self, car): return gitea.gate_event_digest(repo=self.repo, workflow="gate.yml", head_sha=car["integrated_commit_git"], tree_git=car["integrated_tree_git"])
    def watch(self, car, **kw): return rail.watch_car(self.conn, **{**dict(root_dag_id="root-a", car_id=car["car_id"], event_digest=self.event(car), expected_exact_head=car["integrated_commit_git"], client=self.forge.client(), required_checks=CHECKS), **kw})
    def publish(self, car, run_id, **kw): return rail.publish_car(self.conn, **{**dict(root_dag_id="root-a", car_id=car["car_id"], expected_old_main=self.base, expected_run_id=run_id, expected_tree=car["integrated_tree_git"], owner="forge:rail", fencing_epoch=self.owner["fencing_epoch"], git_dir=str(self.work), remote=str(self.remote), client=self.forge.client()), **kw})
    def reconcile(self, car): return rail.reconcile_car(self.conn, root_dag_id="root-a", car_id=car["car_id"], git_dir=str(self.work), remote=str(self.remote), client=self.forge.client())
    def run(self, car, run_id=9001, **kw): self.forge.add_run(run_id, car["integrated_commit_git"], **kw); return run_id
    def main(self): return git(self.remote, "rev-parse", "refs/heads/main")
def expect(code, fn, *args, **kw):
    import pytest
    from dag_ctl.db import DagError
    with pytest.raises(DagError) as exc: fn(*args, **kw)
    assert exc.value.code == code, (exc.value.code, exc.value.message, exc.value.details); return exc.value
def gated(e, car, run_id=9001, **kw): e.submit(car); e.run(car, run_id, **kw); return e.watch(car)["run_id"]
