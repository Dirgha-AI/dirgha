import json, re, urllib.error, urllib.parse, urllib.request
from pathlib import Path
from .db import fail
from .models import canonical_sha256
REPO_RE, COMMIT_RE = re.compile(r"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$"), re.compile(r"^[0-9a-f]{40}$")
def load_gate_contract(path):
    doc, key = {"workflow": None, "required_checks": []}, None
    for raw in Path(path).read_text(encoding="utf-8").splitlines():
        clean = raw.split("#", 1)[0].rstrip(); s = clean.strip()
        if s.startswith("- ") and key == "required_checks": doc["required_checks"].append(s[2:].strip().strip("\"'"))
        elif ":" in clean:
            k, v = [x.strip() for x in clean.split(":", 1)]; key = k
            if k == "workflow": doc["workflow"] = v.strip("\"'")
    if not doc["workflow"]: fail("invalid_gate_contract", "gate contract must declare workflow")
    return doc
def gate_event_digest(*, repo, workflow, head_sha, tree_git): return "sha256:" + canonical_sha256({"repo": repo, "workflow": workflow, "head_sha": head_sha, "tree_git": tree_git})
def _default_transport(base_url, token):
    if not (base := (base_url or "").rstrip("/")): fail("gitea_config_missing", "Gitea base URL is required")
    def transport(method, path, body=None):
        data = None if body is None else json.dumps(body).encode("utf-8")
        headers = {"Accept": "application/json", **({"Authorization": f"token {token}"} if token else {}), **({"Content-Type": "application/json"} if data is not None else {})}
        try:
            with urllib.request.urlopen(urllib.request.Request(base + "/api/v1" + path, data=data, headers=headers, method=method), timeout=20) as resp: return resp.status, json.loads(resp.read().decode("utf-8") or "{}")
        except urllib.error.HTTPError as exc: return exc.code, {}
        except (urllib.error.URLError, OSError, ValueError) as exc: fail("gitea_unreachable", f"Gitea request {method} {path} failed: {exc}")
    return transport
class GiteaClient:
    def __init__(self, repo, *, base_url=None, token=None, transport=None):
        if not isinstance(repo, str) or not REPO_RE.match(repo): fail("invalid_repo", "repo must be owner/name", repo=repo)
        self.repo, self.transport = repo, transport or _default_transport(base_url, token)
    def _get(self, path, query=None, not_found="gitea_http_error"):
        if query: path = f"{path}?{urllib.parse.urlencode(query)}"
        status, payload = self.transport("GET", path, None)
        if status == 404 and not_found != "gitea_http_error": fail(not_found, f"Gitea GET {path} returned 404")
        if status != 200: fail("gitea_http_error", f"Gitea GET {path} returned {status}")
        return payload
    def _repo(self, suffix): return f"/repos/{self.repo}{suffix}"
    def branch_head(self, branch="main"):
        if not COMMIT_RE.match(str(sha := (self._get(self._repo(f"/branches/{urllib.parse.quote(branch, safe='')}")).get("commit") or {}).get("id"))): fail("gitea_bad_response", "branch response missing commit id", branch=branch)
        return sha
    def commit(self, sha):
        if not isinstance(sha, str) or not COMMIT_RE.match(sha): fail("invalid_commit", "commit must be 40-char lowercase hex")
        payload = self._get(self._repo(f"/git/commits/{sha}"), not_found="revision_missing"); tree = ((payload.get("commit") or {}).get("tree") or {}).get("sha")
        if payload.get("sha") != sha or not isinstance(tree, str) or not COMMIT_RE.match(tree): fail("revision_missing", f"Gitea commit {sha} is missing or has no tree")
        return {"sha": sha, "tree": tree}
    def open_pulls(self):
        if not isinstance(payload := self._get(self._repo("/pulls"), {"state": "open"}), list): fail("gitea_bad_response", "pulls response is not a list")
        out = [{"number": p.get("number"), "head_sha": (p.get("head") or {}).get("sha"), "base_sha": (p.get("base") or {}).get("sha")} for p in payload]
        if any(not COMMIT_RE.match(str(p["head_sha"])) or not COMMIT_RE.match(str(p["base_sha"])) for p in out): fail("gitea_bad_response", "pull is missing exact head/base sha")
        return out
    def observe_gate(self, exact_sha, *, workflow="gate.yml", expected_tree=None, required_checks=(), run_id=None):
        if not COMMIT_RE.match(str(exact_sha)): fail("invalid_commit", "exact_sha must be 40-char lowercase hex")
        if not isinstance(runs := self._get(self._repo("/actions/runs"), {"limit": 50}).get("workflow_runs"), list): fail("gitea_bad_response", "workflow_runs is missing")
        matches = [r for r in runs if r.get("head_sha") == exact_sha and str(r.get("path") or "").split("@", 1)[0] == workflow and (run_id is None or str(r.get("id")) == str(run_id))]
        if not matches: fail("gate_run_missing", f"no observed {workflow} run for exact sha {exact_sha}")
        if len(matches) > 1: fail("gate_run_ambiguous", f"{len(matches)} observed {workflow} runs bind {exact_sha}; one integrated head needs one run identity")
        if (run := matches[0]).get("status") != "completed": fail("gate_incomplete", f"{workflow} run {run.get('id')} is {run.get('status')!r}")
        commit = self.commit(exact_sha)
        if expected_tree is not None and commit["tree"] != expected_tree: fail("gate_tree_mismatch", "integrated commit tree does not match the expected tree")
        jobs = self._get(self._repo(f"/actions/runs/{run['id']}/jobs")).get("jobs")
        if not isinstance(jobs, list) or not jobs: fail("gate_identity_missing", f"{workflow} run {run.get('id')} has no observed job/check identity")
        if any(j.get("head_sha") != exact_sha for j in jobs): fail("gate_identity_mismatch", "gate job is bound to a different sha")
        checks = [{"id": str(j.get("id")), "name": j.get("name") or "", "conclusion": j.get("conclusion") or ""} for j in jobs]
        missing = [name for name in required_checks if name not in {c["name"] for c in checks}]
        if missing: fail("gate_check_missing", f"{workflow} run {run.get('id')} is missing required checks: {missing}")
        if run.get("conclusion") != "success" or any(c["conclusion"] != "success" for c in checks): fail("gate_failed", f"{workflow} run {run.get('id')} did not pass", conclusion=run.get("conclusion"))
        return {"run_id": str(run["id"]), "head_sha": exact_sha, "tree_git": commit["tree"], "workflow": workflow, "status": "pass", "checks": checks}
