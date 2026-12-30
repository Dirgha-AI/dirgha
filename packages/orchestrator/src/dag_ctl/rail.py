import json, re
from pathlib import Path
from jsonschema import Draft202012Validator
from . import gitea, intents, paths as pathmod, protected_ref, timers
from .db import DagError, fail, now_ms, write_tx
from .models import canonical_sha256
from .queue import ensure_root
CAR_VALIDATOR = Draft202012Validator(json.loads((Path(__file__).resolve().parents[2] / "schemas" / "car-manifest.schema.json").read_text(encoding="utf-8")))
COMMIT_RE, OWNER_RE = re.compile(r"^[0-9a-f]{40}$"), re.compile(r"^[a-z0-9][a-z0-9:._-]{0,79}$")
SIZES = {"normal": (5, 6), "rehearsal": (1, 2), "emergency": (1, 6)}
MEMBER_KEYS = ("ordinal", "node_id", "node_version", "pr_number", "pr_head", "pr_base", "tree_git", "files", "scopes", "hot_keys", "loc", "scope_digest", "evidence_digest", "review_id", "evidence_ids")
def schedule_timer_tx(conn, *, root_dag_id, kind, subject_id, subject_version, effect_key, due_at_ms, payload, expected_epoch=0, attempt_fence=1):
    if kind not in timers.TIMER_KINDS: fail("invalid_timer_kind", f"kind must be one of {list(timers.TIMER_KINDS)}", kind=kind)
    payload_sha256 = "sha256:" + canonical_sha256(payload)
    timer_id = "timer-" + canonical_sha256({"root": root_dag_id, "kind": kind, "subject_id": subject_id, "subject_version": subject_version, "effect_key": effect_key})[:24]
    existing = conn.execute("SELECT * FROM durable_timers WHERE root_dag_id=? AND timer_id=?", (root_dag_id, timer_id)).fetchone()
    if existing is not None and existing["payload_sha256"] != payload_sha256: fail("timer_conflict", f"timer {timer_id} exists with a different payload")
    if existing is not None: return timer_id
    conn.execute("INSERT INTO durable_timers(timer_id,root_dag_id,kind,subject_id,subject_version,effect_key,due_at_ms,payload_json,payload_sha256,expected_epoch,attempt_fence,state) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)", (timer_id, root_dag_id, kind, subject_id, subject_version, effect_key, due_at_ms, json.dumps(payload, sort_keys=True), payload_sha256, expected_epoch, attempt_fence, "scheduled"))
    return timer_id
def _require_root(conn, root_dag_id):
    root = ensure_root(conn, root_dag_id)
    if root["hold_reason"] is not None: fail("root_held", f"root {root_dag_id} is held: {root['hold_reason']}", root_dag_id=root_dag_id)
    return root
def acquire_rail_owner(conn, *, root_dag_id, repo, owner, ttl_ms=60000, at_ms=None):
    if not isinstance(owner, str) or not OWNER_RE.match(owner): fail("invalid_owner", "owner must match ^[a-z0-9][a-z0-9:._-]{0,79}$")
    name = f"rail:{repo}"
    with write_tx(conn):
        _require_root(conn, root_dag_id); now = now_ms(conn) if at_ms is None else at_ms
        row = conn.execute("SELECT * FROM coordination_leases WHERE root_dag_id=? AND name=?", (root_dag_id, name)).fetchone()
        if row is not None and row["valid_until_ms"] > now and row["owner"] != owner: fail("rail_owner_held", f"rail {repo} is held by {row['owner']}", owner=row["owner"], valid_until_ms=row["valid_until_ms"])
        epoch, version = (1, 1) if row is None else (row["fencing_epoch"] + 1, row["version"] + 1)
        conn.execute("INSERT INTO coordination_leases(root_dag_id,name,owner,fencing_epoch,valid_until_ms,version) VALUES (?,?,?,?,?,?) ON CONFLICT(root_dag_id,name) DO UPDATE SET owner=excluded.owner, fencing_epoch=excluded.fencing_epoch, valid_until_ms=excluded.valid_until_ms, version=excluded.version", (root_dag_id, name, owner, epoch, now + ttl_ms, version))
        receipt = intents.append_receipt(conn, root_dag_id, f"rail:{repo}:owner:{owner}:{epoch}", {"event": "rail_owner_acquired", "repo": repo, "owner": owner, "fencing_epoch": epoch}); return {"root_dag_id": root_dag_id, "repo": repo, "name": name, "owner": owner, "fencing_epoch": epoch, "valid_until_ms": now + ttl_ms, "version": version, "receipt_seq": receipt["seq"]}
def require_rail_owner(conn, *, root_dag_id, repo, owner, fencing_epoch, at_ms=None):
    row = conn.execute("SELECT * FROM coordination_leases WHERE root_dag_id=? AND name=?", (root_dag_id, f"rail:{repo}")).fetchone()
    if row is None: fail("rail_owner_missing", f"no rail owner is registered for {repo}")
    if row["owner"] != owner: fail("rail_owner_mismatch", f"rail {repo} is owned by {row['owner']}, not {owner}")
    if row["fencing_epoch"] != fencing_epoch: fail("stale_epoch", f"rail {repo} epoch {fencing_epoch} is stale", current=row["fencing_epoch"], got=fencing_epoch)
    if row["valid_until_ms"] <= (now_ms(conn) if at_ms is None else at_ms): fail("rail_owner_expired", f"rail {repo} lease expired")
    return dict(row)
def _readback_timer(conn, root_dag_id, car_id, intent_id, fencing_epoch, readback_ms):
    with write_tx(conn): return schedule_timer_tx(conn, root_dag_id=root_dag_id, kind="effect_readback", subject_id=car_id, subject_version=1, effect_key=f"{car_id}:readback:{intent_id[-16:]}", due_at_ms=now_ms(conn) + readback_ms, payload={"car_id": car_id, "intent_id": intent_id}, expected_epoch=fencing_epoch, attempt_fence=1)
class PushTrainAdapter(intents.EffectAdapter):
    name, supports_idempotency = "git_push_train", True
    def __init__(self, git_dir, remote, branch, commit): self.git_dir, self.remote, self.branch, self.commit = git_dir, remote, branch, commit
    def _ack(self): return {"outcome": "acknowledged", "observation_sha256": "sha256:" + canonical_sha256({"branch": self.branch, "commit": self.commit})}
    def send(self, intent):
        try: protected_ref.push_branch(self.git_dir, self.remote, self.branch, self.commit); return self._ack()
        except DagError as exc:
            if exc.code == "push_rejected": return {"outcome": "rejected", "error_class": exc.code}
            raise
    def observe(self, intent): return self._ack() if protected_ref.ls_remote(self.git_dir, self.remote, f"refs/heads/{self.branch}") == self.commit else {"outcome": "rejected", "error_class": "push_not_applied"}
class GateSubmitAdapter(intents.EffectAdapter):
    name, supports_idempotency = "gitea_gate_submit", True
    def __init__(self, client, *, exact_sha, expected_tree, workflow): self.client, self.exact_sha, self.expected_tree, self.workflow = client, exact_sha, expected_tree, workflow
    def send(self, intent):
        try: commit = self.client.commit(self.exact_sha)
        except DagError as exc:
            if exc.code == "revision_missing": return {"outcome": "rejected", "error_class": exc.code}
            raise
        if commit["tree"] != self.expected_tree: return {"outcome": "rejected", "error_class": "tree_mismatch"}
        return {"outcome": "acknowledged", "observation_sha256": "sha256:" + canonical_sha256({"head_sha": self.exact_sha, "tree_git": commit["tree"], "workflow": self.workflow})}
    observe = send
class FastForwardAdapter(intents.EffectAdapter):
    name, supports_idempotency = "protected_main_cas", True
    def __init__(self, git_dir, *, remote, branch, expected_old, new_commit, tree_git): self.git_dir, self.remote, self.branch, self.expected_old, self.new_commit, self.tree_git = git_dir, remote, branch, expected_old, new_commit, tree_git
    def _ack(self): return {"outcome": "acknowledged", "observation_sha256": "sha256:" + canonical_sha256({"branch": self.branch, "old": self.expected_old, "new": self.new_commit, "tree_git": self.tree_git})}
    def send(self, intent):
        try: protected_ref.cas_fast_forward(self.git_dir, remote=self.remote, branch=self.branch, expected_old=self.expected_old, new_commit=self.new_commit); return self._ack()
        except DagError as exc:
            if exc.code in ("expected_old_main_mismatch", "non_fast_forward", "cas_push_rejected", "cas_readback_mismatch"): return {"outcome": "rejected", "error_class": exc.code}
            raise
    def observe(self, intent):
        current = protected_ref.ls_remote(self.git_dir, self.remote, f"refs/heads/{self.branch}")
        return self._ack() if current == self.new_commit else ({"outcome": "rejected", "error_class": "not_applied"} if current == self.expected_old else {"outcome": "unknown", "error_class": "concurrent_main"})
class _AckAdapter(intents.EffectAdapter):
    name, supports_idempotency = "local_record", True
    def __init__(self, observation): self.observation = "sha256:" + canonical_sha256(observation)
    def send(self, intent): return {"outcome": "acknowledged", "observation_sha256": self.observation}
    observe = send
def _approved_member(conn, *, root_dag_id, node_id, node_version, base, git_dir, client, hot_keys, max_files, lt_lines):
    node = conn.execute("SELECT * FROM nodes WHERE id=?", (node_id,)).fetchone()
    if node is None: fail("node_not_found", f"node {node_id} does not exist", node_id=node_id)
    review = conn.execute("SELECT * FROM reviews WHERE root_dag_id=? AND node_id=? AND node_version=? AND verdict='approve' AND eligible=1 ORDER BY created_at_ms DESC LIMIT 1", (root_dag_id, node_id, node_version)).fetchone()
    if review is None:
        other = conn.execute("SELECT root_dag_id FROM reviews WHERE node_id=? AND node_version=? AND verdict='approve' AND eligible=1 AND root_dag_id<>? LIMIT 1", (node_id, node_version, root_dag_id)).fetchone()
        fail("cross_root_approval" if other is not None else "approval_missing", f"node {node_id} v{node_version} has no eligible exact-head approval under root {root_dag_id}", node_id=node_id, approval_root=other["root_dag_id"] if other is not None else None)
    head = review["head_git_commit"]
    evidence_ids = [review["diff_evidence_id"], review["ci_evidence_id"], review["sast_evidence_id"]]
    rows = conn.execute(f"SELECT evidence_id, kind, node_id, node_version, head_git_commit, body_json FROM evidence_envelopes WHERE root_dag_id=? AND evidence_id IN ({','.join('?' * len(evidence_ids))})", (root_dag_id, *evidence_ids)).fetchall()
    by_kind = {r["kind"]: r for r in rows}
    if set(by_kind) != {"git-diff", "ci-fast", "arniko-sast"} or len(rows) != 3: fail("evidence_missing", f"node {node_id} approval evidence is incomplete", node_id=node_id)
    for kind, row in by_kind.items():
        if row["node_id"] != node_id or row["node_version"] != node_version or row["head_git_commit"] != head: fail("evidence_mismatch", f"{kind} evidence is not bound to the approved node/head", node_id=node_id)
        if json.loads(row["body_json"]).get("result") != "pass": fail("evidence_not_passing", f"{kind} evidence result is not pass", node_id=node_id)
    try: scopes = list(dict.fromkeys(pathmod.normalize_path(raw["path"])[0] for raw in json.loads(node["lease_scope_paths_json"])))
    except (pathmod.PathError, KeyError, TypeError, ValueError) as exc: fail("invalid_scope", f"node {node_id} has an invalid declared scope: {exc}", node_id=node_id)
    changed = protected_ref.verify_candidate(git_dir, base, head, max_files=max_files, lt_lines=lt_lines)
    for path in changed["files"]:
        if not any(pathmod.overlap("rail", path, "rail", scope) for scope in scopes): fail("out_of_scope_change", f"changed path {path} is outside node {node_id} declared scopes", node_id=node_id, path=path)
    matches = [p for p in client.open_pulls() if p["head_sha"] == head]
    if len(matches) != 1: fail("pr_revision_missing" if not matches else "pr_ambiguous", f"open PRs resolving to approved exact head {head} for node {node_id}: {len(matches)}", node_id=node_id)
    tree = protected_ref.tree_of(git_dir, head)
    if client.commit(head)["tree"] != tree: fail("revision_tree_mismatch", "forge commit tree differs from the trusted checkout", node_id=node_id)
    return {"node_id": node_id, "node_version": node_version, "pr_number": matches[0]["number"], "pr_head": head, "pr_base": base, "tree_git": tree, "files": changed["files"], "scopes": scopes, "hot_keys": sorted(set(hot_keys)), "loc": changed["loc"], "scope_digest": "sha256:" + canonical_sha256({"scopes": scopes, "hot_keys": sorted(set(hot_keys)), "files": changed["files"]}), "evidence_digest": "sha256:" + canonical_sha256({"review_id": review["review_id"], "head": head, "evidence_ids": sorted(evidence_ids)}), "review_id": review["review_id"], "evidence_ids": evidence_ids}
def _check_disjoint(members):
    actual, semantic = [], []
    for i in range(len(members)):
        for j in range(i + 1, len(members)):
            a, b = members[i], members[j]
            actual += [f"{a['node_id']}:{pa}~{b['node_id']}:{pb}" for pa in sorted(set(a["files"]) | set(a["scopes"])) for pb in sorted(set(b["files"]) | set(b["scopes"])) if pathmod.overlap("rail", pa, "rail", pb)]
            semantic += [f"hot_key:{k}:{a['node_id']}~{b['node_id']}" for k in sorted(set(a["hot_keys"]) & set(b["hot_keys"]))]
    reasons = ([] if not actual else ["shared_file_or_scope"]) + ([] if not semantic else ["shared_hot_key"])
    return {"decision": "disjoint" if not actual and not semantic else "overlap", "actual_overlaps": actual, "semantic_overlaps": semantic, "reason_codes": reasons}
def _member_doc(m): return {**{k: m[k] for k in ("ordinal", "node_id", "node_version", "pr_number", "pr_head", "pr_base", "tree_git", "loc", "scope_digest", "evidence_digest", "review_id")}, "files": json.loads(m["files_json"]), "scopes": json.loads(m["scopes_json"]), "hot_keys": json.loads(m["hot_keys_json"]), "evidence_ids": json.loads(m["evidence_ids_json"])}
def _load_car(conn, root_dag_id, car_id):
    car = conn.execute("SELECT * FROM merge_cars WHERE root_dag_id=? AND car_id=?", (root_dag_id, car_id)).fetchone()
    if car is None: fail("car_not_found", f"car {car_id} does not exist", car_id=car_id)
    return dict(car), [dict(m) for m in conn.execute("SELECT * FROM merge_car_members WHERE car_id=? ORDER BY ordinal", (car_id,)).fetchall()]
def _car_manifest(car, members): return {"schema": "dirgha.car-manifest/v1", **{k: car[k] for k in ("car_id", "root_dag_id", "repo", "batch_no", "allowed_admission", "owner", "base_git_commit", "expected_old_main_git", "integrated_commit_git", "integrated_tree_git", "execution_key", "gate_workflow", "gate_run_id", "ci_result")}, "members": [_member_doc(m) for m in members], "disjointness": json.loads(car["disjointness_json"])}
def build_car(conn, *, root_dag_id, repo, base, expected_old_main, nodes, owner, fencing_epoch, git_dir, client, allowed_admission="normal", hot_keys=None, max_files=15, lt_lines=800, created_ms=None, actor_did="did:key:service:rail"):
    if not all(isinstance(v, str) and COMMIT_RE.match(v) for v in (base, expected_old_main)): fail("invalid_commit", "base and expected_old_main must be 40-char lowercase hex")
    if base != expected_old_main: fail("base_mismatch", "car base must equal expected-old main for a fast-forward rail")
    if allowed_admission not in SIZES: fail("invalid_admission", "allowed_admission must be normal, rehearsal or emergency")
    member_nodes = list(nodes or []); low, high = SIZES.get(allowed_admission, (0, 0))
    if not (low <= len(member_nodes) <= high): fail("car_size_invalid", f"{allowed_admission} car requires {low}..{high} disjoint approved PRs, got {len(member_nodes)}", allowed_admission=allowed_admission, count=len(member_nodes))
    if len(set(member_nodes)) != len(member_nodes): fail("duplicate_member", "car members must be distinct nodes")
    _require_root(conn, root_dag_id); require_rail_owner(conn, root_dag_id=root_dag_id, repo=repo, owner=owner, fencing_epoch=fencing_epoch)
    if client.branch_head("main") != expected_old_main: fail("expected_old_main_mismatch", "Gitea main does not match expected-old main")
    base_tree = protected_ref.tree_of(git_dir, base)
    members = []
    for ordinal, node_id in enumerate(member_nodes, 1):
        member = _approved_member(conn, root_dag_id=root_dag_id, node_id=node_id, node_version=1, base=base, git_dir=git_dir, client=client, hot_keys=(hot_keys or {}).get(node_id, []), max_files=max_files, lt_lines=lt_lines); member["ordinal"] = ordinal; members.append(member)
    disjoint = _check_disjoint(members)
    if disjoint["decision"] != "disjoint": fail("car_overlap", "merge car members are not disjoint", **disjoint)
    heads = [m["pr_head"] for m in members]
    car_id = "car-" + canonical_sha256({"root": root_dag_id, "repo": repo, "base": base, "expected_old_main": expected_old_main, "heads": heads, "admission": allowed_admission})[:24]
    if conn.execute("SELECT 1 FROM merge_cars WHERE car_id=?", (car_id,)).fetchone() is not None:
        car, stored = _load_car(conn, root_dag_id, car_id); return {**_car_manifest(car, stored), "replayed": True}
    batch_no = conn.execute("SELECT COALESCE(MAX(batch_no), 0) + 1 FROM merge_cars WHERE root_dag_id=? AND repo=?", (root_dag_id, repo)).fetchone()[0]
    branch, created = f"train/batch-{batch_no}", int(created_ms if created_ms is not None else now_ms(conn)); integrated = protected_ref.integrate(git_dir, base=base, heads=heads, branch=branch, car_id=car_id, created_ms=created)
    execution_key = "sha256:" + canonical_sha256({"base_tree": base_tree, "integrated_tree": integrated["tree"], "integrated_commit": integrated["commit"], "heads": heads})
    manifest = {"schema": "dirgha.car-manifest/v1", "car_id": car_id, "root_dag_id": root_dag_id, "repo": repo, "batch_no": batch_no, "allowed_admission": allowed_admission, "owner": owner, "base_git_commit": base, "expected_old_main_git": expected_old_main, "integrated_commit_git": integrated["commit"], "integrated_tree_git": integrated["tree"], "execution_key": execution_key, "gate_workflow": "gate.yml", "gate_run_id": None, "ci_result": "queued", "members": [{k: m[k] for k in MEMBER_KEYS} for m in members], "disjointness": disjoint}
    if [e.message for e in CAR_VALIDATOR.iter_errors(manifest)]: fail("validation_error", "car manifest failed schema validation")
    manifest_sha = "sha256:" + canonical_sha256(manifest)
    with write_tx(conn):
        conn.execute("INSERT INTO merge_cars(car_id,root_dag_id,repo,batch_no,allowed_admission,base_git_commit,integrated_tree_git,integrated_commit_git,expected_old_main_git,execution_key,gate_workflow,gate_run_id,ci_result,failure_owner_pr,merged_commit_git,owner,manifest_sha256,disjointness_json,created_at_ms,updated_at_ms) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)", (car_id, root_dag_id, repo, batch_no, allowed_admission, base, integrated["tree"], integrated["commit"], expected_old_main, execution_key, "gate.yml", None, "queued", None, None, owner, manifest_sha, json.dumps(disjoint, sort_keys=True), created, created))
        for m in manifest["members"]: conn.execute("INSERT INTO merge_car_members(car_id,root_dag_id,ordinal,node_id,node_version,pr_number,pr_head,pr_base,tree_git,files_json,scopes_json,hot_keys_json,loc,scope_digest,evidence_digest,review_id,evidence_ids_json) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)", (car_id, root_dag_id, m["ordinal"], m["node_id"], m["node_version"], m["pr_number"], m["pr_head"], m["pr_base"], m["tree_git"], json.dumps(m["files"]), json.dumps(m["scopes"]), json.dumps(m["hot_keys"]), m["loc"], m["scope_digest"], m["evidence_digest"], m["review_id"], json.dumps(m["evidence_ids"])))
        receipt = intents.append_receipt(conn, root_dag_id, f"car:{car_id}:built", {"event": "car_built", "car_id": car_id, "repo": repo, "batch_no": batch_no, "base_git_commit": base, "integrated_commit_git": integrated["commit"], "integrated_tree_git": integrated["tree"], "members": heads, "allowed_admission": allowed_admission})
    return {**manifest, "receipt_seq": receipt["seq"], "replayed": False}
def verify_car(conn, *, root_dag_id, car_id, git_dir, client=None, max_files=15, lt_lines=800):
    car, stored = _load_car(conn, root_dag_id, car_id)
    base, commit = protected_ref.resolve(git_dir, car["base_git_commit"]), protected_ref.resolve(git_dir, car["integrated_commit_git"])
    tree = protected_ref.tree_of(git_dir, commit)
    if commit != car["integrated_commit_git"] or tree != car["integrated_tree_git"]: fail("integrated_tree_mismatch", "trusted checkout integrated commit/tree does not match the car", car_id=car_id)
    if not protected_ref.is_ancestor(git_dir, base, commit): fail("base_not_ancestor", "integrated commit does not descend from base", car_id=car_id)
    docs = [_member_doc(m) for m in stored]
    for m, doc in zip(stored, docs):
        if (c := protected_ref.verify_candidate(git_dir, base, m["pr_head"], max_files=max_files, lt_lines=lt_lines))["files"] != doc["files"] or c["loc"] != doc["loc"]: fail("member_diff_changed", f"member {m['node_id']} diff no longer matches the car")
        if (review := conn.execute("SELECT * FROM reviews WHERE review_id=? AND root_dag_id=?", (m["review_id"], root_dag_id)).fetchone()) is None or not review["eligible"] or review["verdict"] != "approve" or review["head_git_commit"] != m["pr_head"]: fail("approval_changed", f"member {m['node_id']} approval is no longer eligible at the exact head")
        ids = [review["diff_evidence_id"], review["ci_evidence_id"], review["sast_evidence_id"]]
        if "sha256:" + canonical_sha256({"review_id": review["review_id"], "head": review["head_git_commit"], "evidence_ids": sorted(ids)}) != m["evidence_digest"] or sorted(ids) != sorted(doc["evidence_ids"]): fail("evidence_changed", f"member {m['node_id']} evidence binding changed")
        for eid in ids:
            if (row := conn.execute("SELECT node_id, node_version, head_git_commit, body_json FROM evidence_envelopes WHERE root_dag_id=? AND evidence_id=?", (root_dag_id, eid)).fetchone()) is None or row["node_id"] != m["node_id"] or row["node_version"] != m["node_version"] or row["head_git_commit"] != m["pr_head"] or json.loads(row["body_json"]).get("result") != "pass": fail("evidence_changed", f"member {m['node_id']} evidence is no longer bound and passing")
        if client is not None:
            if len(matches := [p for p in client.open_pulls() if p["head_sha"] == m["pr_head"]]) != 1: fail("pr_revision_missing" if not matches else "pr_ambiguous", f"member {m['node_id']} PR does not uniquely resolve to the approved head")
            if client.commit(m["pr_head"])["tree"] != m["tree_git"]: fail("revision_tree_mismatch", f"member {m['node_id']} forge tree changed")
    disjoint = _check_disjoint(docs)
    if disjoint["decision"] != "disjoint": fail("car_overlap", "car members are no longer disjoint", **disjoint)
    return {"car_id": car_id, "base_git_commit": base, "integrated_commit_git": commit, "integrated_tree_git": tree, "members": len(stored), "verified": True}
def gate_submit(conn, *, root_dag_id, car_id, repo, workflow, expected_tree, owner, fencing_epoch, git_dir, remote, client, timeout_ms=3600000, readback_ms=300000, actor_did="did:key:service:rail"):
    _require_root(conn, root_dag_id); car, members = _load_car(conn, root_dag_id, car_id)
    if car["repo"] != repo: fail("repo_mismatch", "car repo does not match", car_id=car_id)
    if expected_tree != car["integrated_tree_git"]: fail("tree_mismatch", "expected tree does not match the car integrated tree", car_id=car_id)
    if car["merged_commit_git"] is not None: fail("already_merged", "car is already merged", car_id=car_id)
    if car["ci_result"] == "abandoned": fail("car_abandoned", "car was rolled back/abandoned", car_id=car_id)
    require_rail_owner(conn, root_dag_id=root_dag_id, repo=repo, owner=owner, fencing_epoch=fencing_epoch)
    branch, exact_sha = f"train/batch-{car['batch_no']}", car["integrated_commit_git"]
    push = intents.prepare_intent(conn, root_dag_id=root_dag_id, node_id=car_id, node_version=1, effect_domain="rail", effect_kind="push_train", effect_key=f"{car_id}:train", request={"car_id": car_id, "repo": repo, "branch": branch, "commit": exact_sha, "tree_git": expected_tree}, actor_did=actor_did, expected_epoch=fencing_epoch, attempt_fence=1, provider_key=repo)
    if push["effect_status"] == "prepared": push = intents.dispatch_intent(conn, root_dag_id, push["intent_id"], PushTrainAdapter(git_dir, remote, branch, exact_sha))
    if push["effect_status"] == "unknown": return {"car_id": car_id, "status": "unknown", "intent_id": push["intent_id"], "timer_id": _readback_timer(conn, root_dag_id, car_id, push["intent_id"], fencing_epoch, readback_ms)}
    if push["effect_status"] != "acknowledged": fail("push_train_failed", "train ref push did not land; rebuild the car", car_id=car_id, effect_status=push["effect_status"])
    gate = intents.prepare_intent(conn, root_dag_id=root_dag_id, node_id=car_id, node_version=1, effect_domain="rail", effect_kind="gate_submit", effect_key=f"{car_id}:gate", request={"car_id": car_id, "repo": repo, "workflow": workflow, "expected_tree": expected_tree, "integrated_commit_git": exact_sha, "owner": owner}, actor_did=actor_did, expected_epoch=fencing_epoch, attempt_fence=1, provider_key=repo)
    if gate["effect_status"] == "prepared": gate = intents.dispatch_intent(conn, root_dag_id, gate["intent_id"], GateSubmitAdapter(client, exact_sha=exact_sha, expected_tree=expected_tree, workflow=workflow))
    if gate["effect_status"] == "unknown": return {"car_id": car_id, "status": "unknown", "intent_id": gate["intent_id"], "timer_id": _readback_timer(conn, root_dag_id, car_id, gate["intent_id"], fencing_epoch, readback_ms)}
    if gate["effect_status"] != "acknowledged": fail("gate_submit_failed", "gate submission binding failed on the forge", car_id=car_id, effect_status=gate["effect_status"])
    with write_tx(conn):
        require_rail_owner(conn, root_dag_id=root_dag_id, repo=repo, owner=owner, fencing_epoch=fencing_epoch); now = now_ms(conn)
        conn.execute("UPDATE merge_cars SET ci_result='running', updated_at_ms=? WHERE root_dag_id=? AND car_id=? AND ci_result IN ('queued','running')", (now, root_dag_id, car_id)); timer_id = schedule_timer_tx(conn, root_dag_id=root_dag_id, kind="car_timeout", subject_id=car_id, subject_version=1, effect_key=f"{car_id}:gate", due_at_ms=now + timeout_ms, payload={"car_id": car_id, "integrated_commit_git": exact_sha, "integrated_tree_git": expected_tree, "workflow": workflow}, expected_epoch=fencing_epoch, attempt_fence=1)
        receipt = intents.append_receipt(conn, root_dag_id, f"car:{car_id}:gate_submitted", {"event": "gate_submitted", "car_id": car_id, "repo": repo, "workflow": workflow, "integrated_commit_git": exact_sha, "integrated_tree_git": expected_tree, "train_branch": branch, "timeout_timer_id": timer_id})
    return {"car_id": car_id, "integrated_commit_git": exact_sha, "integrated_tree_git": expected_tree, "workflow": workflow, "train_branch": branch, "ci_result": "running", "push_intent_id": push["intent_id"], "gate_intent_id": gate["intent_id"], "timeout_timer_id": timer_id, "receipt_seq": receipt["seq"]}
def watch_car(conn, *, root_dag_id, car_id, event_digest, expected_exact_head, client, required_checks=(), owner=None, fencing_epoch=None):
    _require_root(conn, root_dag_id); car, members = _load_car(conn, root_dag_id, car_id)
    if car["merged_commit_git"] is not None: fail("already_merged", "car is already merged", car_id=car_id)
    if car["ci_result"] == "abandoned": fail("car_abandoned", "car was rolled back/abandoned", car_id=car_id)
    if expected_exact_head != car["integrated_commit_git"]: fail("changed_sha", "expected exact head does not match the car integrated commit", car_id=car_id)
    if event_digest != gitea.gate_event_digest(repo=car["repo"], workflow=car["gate_workflow"], head_sha=car["integrated_commit_git"], tree_git=car["integrated_tree_git"]): fail("event_digest_mismatch", "gate event digest does not bind the exact integrated SHA/tree", car_id=car_id)
    if owner is not None or fencing_epoch is not None: require_rail_owner(conn, root_dag_id=root_dag_id, repo=car["repo"], owner=owner, fencing_epoch=fencing_epoch)
    if car["ci_result"] == "queued": fail("gate_not_submitted", "car has no submitted train push/gate binding", car_id=car_id)
    try: observed = client.observe_gate(car["integrated_commit_git"], workflow=car["gate_workflow"], expected_tree=car["integrated_tree_git"], required_checks=tuple(required_checks))
    except DagError as exc:
        if exc.code in ("gate_failed", "gate_tree_mismatch", "gate_identity_mismatch", "gate_check_missing", "gate_run_ambiguous"):
            with write_tx(conn):
                conn.execute("UPDATE merge_cars SET ci_result='fail', updated_at_ms=? WHERE root_dag_id=? AND car_id=? AND merged_commit_git IS NULL", (now_ms(conn), root_dag_id, car_id))
                intents.append_receipt(conn, root_dag_id, f"car:{car_id}:gate_failed:{exc.code}", {"event": "gate_failed", "car_id": car_id, "code": exc.code, "head_sha": car["integrated_commit_git"]})
        raise
    existing = conn.execute("SELECT * FROM gate_runs WHERE root_dag_id=? AND car_id=?", (root_dag_id, car_id)).fetchone()
    if existing is not None and (existing["run_id"] != observed["run_id"] or existing["head_sha"] != observed["head_sha"] or existing["tree_git"] != observed["tree_git"]): fail("gate_run_changed", "a different observed gate run is already bound to this car", car_id=car_id)
    with write_tx(conn):
        now = now_ms(conn)
        if existing is None: conn.execute("INSERT INTO gate_runs(root_dag_id,car_id,repo,workflow,run_id,head_sha,tree_git,checks_json,status,observed_at_ms) VALUES (?,?,?,?,?,?,?,?,?,?)", (root_dag_id, car_id, car["repo"], observed["workflow"], observed["run_id"], observed["head_sha"], observed["tree_git"], json.dumps(observed["checks"], sort_keys=True), "pass", now))
        conn.execute("UPDATE merge_cars SET gate_run_id=?, ci_result='pass', updated_at_ms=? WHERE root_dag_id=? AND car_id=? AND merged_commit_git IS NULL", (observed["run_id"], now, root_dag_id, car_id)); conn.execute("UPDATE durable_timers SET state='cancelled' WHERE root_dag_id=? AND kind='car_timeout' AND subject_id=? AND effect_key=? AND state='scheduled'", (root_dag_id, car_id, f"{car_id}:gate"))
        receipt = intents.append_receipt(conn, root_dag_id, f"car:{car_id}:gate_observed", {"event": "gate_observed", "car_id": car_id, "run_id": observed["run_id"], "head_sha": observed["head_sha"], "tree_git": observed["tree_git"], "workflow": observed["workflow"], "checks": [c["id"] for c in observed["checks"]]})
    return {**observed, "car_id": car_id, "ci_result": "pass", "receipt_seq": receipt["seq"]}
def publish_car(conn, *, root_dag_id, car_id, expected_old_main, expected_run_id, expected_tree, owner, fencing_epoch, git_dir, remote, client, branch="main", readback_ms=300000, actor_did="did:key:service:rail"):
    _require_root(conn, root_dag_id); car, members = _load_car(conn, root_dag_id, car_id)
    if car["merged_commit_git"] is not None: return {**_car_manifest(car, members), "merged_commit_git": car["merged_commit_git"], "replayed": True}
    require_rail_owner(conn, root_dag_id=root_dag_id, repo=car["repo"], owner=owner, fencing_epoch=fencing_epoch)
    if car["ci_result"] == "abandoned": fail("car_abandoned", "car was rolled back/abandoned", car_id=car_id)
    if expected_old_main != car["expected_old_main_git"]: fail("expected_old_mismatch", "expected old main does not match the car", car_id=car_id)
    if expected_tree != car["integrated_tree_git"]: fail("changed_tree", "expected tree does not match the car integrated tree", car_id=car_id)
    expected_run_id = str(expected_run_id); gate = conn.execute("SELECT * FROM gate_runs WHERE root_dag_id=? AND car_id=?", (root_dag_id, car_id)).fetchone()
    if gate is None or car["ci_result"] != "pass" or car["gate_run_id"] != expected_run_id or gate["run_id"] != expected_run_id: fail("gate_not_passed", "car has no single observed passing gate.yml run bound to this exact SHA/tree", car_id=car_id)
    if gate["head_sha"] != car["integrated_commit_git"] or gate["tree_git"] != car["integrated_tree_git"] or gate["status"] != "pass": fail("gate_identity_mismatch", "bound gate run does not match the car exact SHA/tree", car_id=car_id)
    if any(c.get("conclusion") != "success" for c in json.loads(gate["checks_json"])): fail("gate_failed", "bound gate run has failing checks", car_id=car_id)
    for kind, key in (("push_train", f"{car_id}:train"), ("gate_submit", f"{car_id}:gate")):
        if (row := conn.execute("SELECT * FROM outbox_intents WHERE root_dag_id=? AND effect_domain='rail' AND effect_kind=? AND effect_key=?", (root_dag_id, kind, key)).fetchone()) is None or row["effect_status"] != "acknowledged": fail("effect_not_acknowledged", f"{kind} intent is not acknowledged", car_id=car_id, effect_kind=kind)
    verify_car(conn, root_dag_id=root_dag_id, car_id=car_id, git_dir=git_dir, client=client)
    intent = intents.prepare_intent(conn, root_dag_id=root_dag_id, node_id=car_id, node_version=1, effect_domain="rail", effect_kind="ff_main", effect_key=f"{car_id}:main:{expected_old_main}", request={"car_id": car_id, "repo": car["repo"], "branch": branch, "expected_old_main": expected_old_main, "new_commit": car["integrated_commit_git"], "tree_git": expected_tree, "gate_run_id": expected_run_id}, actor_did=actor_did, expected_epoch=fencing_epoch, attempt_fence=1, provider_key=car["repo"])
    row = intents.dispatch_intent(conn, root_dag_id, intent["intent_id"], FastForwardAdapter(git_dir, remote=remote, branch=branch, expected_old=expected_old_main, new_commit=car["integrated_commit_git"], tree_git=expected_tree))
    if row["effect_status"] == "rejected":
        with write_tx(conn): conn.execute("UPDATE merge_cars SET ci_result='fail', updated_at_ms=? WHERE root_dag_id=? AND car_id=? AND merged_commit_git IS NULL", (now_ms(conn), root_dag_id, car_id)); intents.append_receipt(conn, root_dag_id, f"car:{car_id}:publish_rejected", {"event": "publish_rejected", "car_id": car_id, "error_class": row["last_error_class"], "expected_old_main": expected_old_main})
        fail(row["last_error_class"] or "publish_rejected", "expected-old-main CAS refused the fast-forward; rebuild on current main instead of forcing", car_id=car_id, error_class=row["last_error_class"])
    if row["effect_status"] != "acknowledged": fail("effect_unknown_hold", "provider result is unknown; reconcile by read-back before any retry", car_id=car_id, intent_id=row["intent_id"], timer_id=_readback_timer(conn, root_dag_id, car_id, row["intent_id"], fencing_epoch, readback_ms))
    with write_tx(conn):
        require_rail_owner(conn, root_dag_id=root_dag_id, repo=car["repo"], owner=owner, fencing_epoch=fencing_epoch); now = now_ms(conn)
        if (updated := conn.execute("UPDATE merge_cars SET merged_commit_git=?, updated_at_ms=? WHERE root_dag_id=? AND car_id=? AND merged_commit_git IS NULL AND ci_result='pass'", (car["integrated_commit_git"], now, root_dag_id, car_id))).rowcount != 1: fail("publish_race", "car state changed before the merge receipt could commit", car_id=car_id)
        for m in members: conn.execute("UPDATE nodes SET state='merged', updated_at_ms=? WHERE id=? AND state IN ('queued','leased','running','review','merge_car')", (now, m["node_id"]))
        conn.execute("UPDATE durable_timers SET state='cancelled' WHERE root_dag_id=? AND kind='car_timeout' AND subject_id=? AND effect_key=? AND state='scheduled'", (root_dag_id, car_id, f"{car_id}:gate")); receipt = intents.append_receipt(conn, root_dag_id, f"car:{car_id}:published", {"event": "car_published", "car_id": car_id, "repo": car["repo"], "base_git_commit": car["base_git_commit"], "merged_commit_git": car["integrated_commit_git"], "integrated_tree_git": car["integrated_tree_git"], "gate_run_id": expected_run_id, "gate_workflow": car["gate_workflow"], "owner": owner})
    return {"car_id": car_id, "repo": car["repo"], "merged_commit_git": car["integrated_commit_git"], "integrated_tree_git": expected_tree, "gate_run_id": expected_run_id, "branch": branch, "receipt_seq": receipt["seq"], "replayed": False}
def reconcile_car(conn, *, root_dag_id, car_id, git_dir, remote, client, branch="main"):
    car, members = _load_car(conn, root_dag_id, car_id)
    rows = conn.execute("SELECT * FROM outbox_intents WHERE root_dag_id=? AND effect_domain='rail' AND effect_key LIKE ? AND effect_status IN ('dispatched','unknown') ORDER BY prepared_at_ms", (root_dag_id, f"{car_id}:%")).fetchall()
    adapters = {"push_train": lambda: PushTrainAdapter(git_dir, remote, f"train/batch-{car['batch_no']}", car["integrated_commit_git"]), "gate_submit": lambda: GateSubmitAdapter(client, exact_sha=car["integrated_commit_git"], expected_tree=car["integrated_tree_git"], workflow=car["gate_workflow"]), "ff_main": lambda: FastForwardAdapter(git_dir, remote=remote, branch=branch, expected_old=car["expected_old_main_git"], new_commit=car["integrated_commit_git"], tree_git=car["integrated_tree_git"])}
    return {"car_id": car_id, "reconciled": [{"intent_id": (d := intents.reconcile_intent(conn, root_dag_id, r["intent_id"], adapters[r["effect_kind"]]()))["intent_id"], "effect_kind": r["effect_kind"], "effect_status": d["effect_status"]} for r in rows if r["effect_kind"] in adapters]}
def rollback_car(conn, *, root_dag_id, car_id, reason, failed_node, evidence, owner=None, fencing_epoch=None, actor_did="did:key:service:rail"):
    _require_root(conn, root_dag_id); car, members = _load_car(conn, root_dag_id, car_id)
    if car["merged_commit_git"] is not None: fail("already_merged", "public main rollback requires its own P0 card and gate; the rail only rolls back unmerged cars", car_id=car_id)
    if owner is not None or fencing_epoch is not None: require_rail_owner(conn, root_dag_id=root_dag_id, repo=car["repo"], owner=owner, fencing_epoch=fencing_epoch)
    if failed_node not in (member_ids := [m["node_id"] for m in members]): fail("member_not_found", f"{failed_node} is not a member of car {car_id}", car_id=car_id)
    remaining = [n for n in member_ids if n != failed_node]; rollback_id = "rb-" + canonical_sha256({"root": root_dag_id, "car": car_id, "failed_node": failed_node, "evidence": evidence})[:24]; req = {"car_id": car_id, "reason": reason, "failed_node": failed_node, "evidence": evidence, "remaining_nodes": remaining}
    with write_tx(conn):
        now = now_ms(conn)
        conn.execute("UPDATE merge_cars SET ci_result='abandoned', failure_owner_pr=?, updated_at_ms=? WHERE root_dag_id=? AND car_id=? AND merged_commit_git IS NULL", (failed_node, now, root_dag_id, car_id)); conn.execute("INSERT OR REPLACE INTO rail_rollbacks(rollback_id,root_dag_id,car_id,reason,failed_node,evidence_digest,successor_car_id,created_at_ms) VALUES (?,?,?,?,?,?,?,?)", (rollback_id, root_dag_id, car_id, reason, failed_node, evidence, None, now))
        intent = intents._prepare(conn, root_dag_id=root_dag_id, node_id=car_id, node_version=1, effect_domain="rail", effect_kind="rollback", effect_key=f"{car_id}:rollback", request=req, actor_did=actor_did, expected_epoch=fencing_epoch or 0, attempt_fence=1, receipt_event_id=f"car:{car_id}:rollback_prepared")
        receipt = intents.append_receipt(conn, root_dag_id, f"car:{car_id}:rolled_back", {"event": "car_rolled_back", "car_id": car_id, "rollback_id": rollback_id, "failed_node": failed_node, "reason": reason, "evidence": evidence, "remaining_nodes": remaining})
    done = intents.dispatch_intent(conn, root_dag_id, intent["intent_id"], _AckAdapter(req))
    return {"car_id": car_id, "rollback_id": rollback_id, "failed_node": failed_node, "remaining_nodes": remaining, "ci_result": "abandoned", "intent_id": intent["intent_id"], "effect_status": done["effect_status"], "receipt_seq": receipt["seq"]}
