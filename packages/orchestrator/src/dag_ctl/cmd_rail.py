import json, os
from pathlib import Path
from . import gitea, rail, runner_pool
from .db import DagError, session
def _client(a, repo=None):
    if not (repo := repo or getattr(a, "repo", None)): raise DagError("invalid_repo", "--repo is required")
    return gitea.GiteaClient(repo, base_url=a.gitea_url or os.environ.get("GITEA_URL"), token=a.gitea_token or os.environ.get("GITEA_TOKEN"))
def _car_repo(conn, root, car_id):
    if (row := conn.execute("SELECT repo FROM merge_cars WHERE root_dag_id=? AND car_id=?", (root, car_id)).fetchone()) is None: raise DagError("car_not_found", f"car {car_id} does not exist", {"car_id": car_id})
    return row["repo"]
def _csv(v): return [x.strip() for x in (v or "").split(",") if x.strip()]
def _state(a, fn):
    with session(a.state_dir) as conn: return fn(conn)
def _p(sub, name, handler, req=(), **opts):
    p = sub.add_parser(name)
    for flag in req: p.add_argument("--" + flag.replace("_", "-"), type=int if flag in ("epoch", "attempt") else str, required=True)
    for k, v in opts.items():
        f = "--" + k.replace("_", "-")
        if v is int: p.add_argument(f, type=int, required=True)
        elif isinstance(v, tuple): p.add_argument(f, type=v[0], default=v[1])
        elif v is True: p.add_argument(f, action="store_true")
        else: p.add_argument(f, type=v)
    p.set_defaults(handler=handler); return p
def _build(a):
    manifest = _state(a, lambda c: rail.build_car(c, root_dag_id=a.root, repo=a.repo, base=a.base, expected_old_main=a.expected_old_main, nodes=_csv(a.nodes), owner=a.owner, fencing_epoch=a.epoch, git_dir=a.git_dir, client=_client(a), allowed_admission=a.admission, hot_keys=json.loads(a.hot_keys) if a.hot_keys else None, max_files=a.max_files, lt_lines=a.lt_lines))
    if a.out: Path(a.out).write_text(json.dumps(manifest, sort_keys=True, indent=2), encoding="utf-8")
    return manifest
_acquire = lambda a: _state(a, lambda c: rail.acquire_rail_owner(c, root_dag_id=a.root, repo=a.repo, owner=a.owner, ttl_ms=a.ttl_ms))
_verify = lambda a: _state(a, lambda c: rail.verify_car(c, root_dag_id=a.root, car_id=a.car, git_dir=a.git_dir, client=_client(a) if (a.repo or a.gitea_url) else None, max_files=a.max_files, lt_lines=a.lt_lines))
_watch = lambda a: _state(a, lambda c: rail.watch_car(c, root_dag_id=a.root, car_id=a.car, event_digest=a.event_digest, expected_exact_head=a.expected_exact_head, client=_client(a, a.repo or _car_repo(c, a.root, a.car)), required_checks=tuple(dict.fromkeys(_csv(a.required_checks) + (gitea.load_gate_contract(a.gate_contract)["required_checks"] if a.gate_contract else []))), owner=a.owner, fencing_epoch=a.epoch))
_publish = lambda a: _state(a, lambda c: rail.publish_car(c, root_dag_id=a.root, car_id=a.car, expected_old_main=a.expected_old_main, expected_run_id=a.expected_run_id, expected_tree=a.expected_tree, owner=a.owner, fencing_epoch=a.epoch, git_dir=a.git_dir, remote=a.remote, client=_client(a, a.repo or _car_repo(c, a.root, a.car)), branch=a.branch))
_rollback = lambda a: _state(a, lambda c: rail.rollback_car(c, root_dag_id=a.root, car_id=a.car, reason=a.reason, failed_node=a.failed_node, evidence=a.evidence, owner=a.owner, fencing_epoch=a.epoch))
_reconcile = lambda a: _state(a, lambda c: rail.reconcile_car(c, root_dag_id=a.root, car_id=a.car, git_dir=a.git_dir, remote=a.remote, client=_client(a, a.repo or _car_repo(c, a.root, a.car)), branch=a.branch))
_gate_submit = lambda a: _state(a, lambda c: rail.gate_submit(c, root_dag_id=a.root, car_id=a.car, repo=a.repo, workflow=a.workflow, expected_tree=a.expected_tree, owner=a.owner, fencing_epoch=a.epoch, git_dir=a.git_dir, remote=a.remote, client=_client(a), timeout_ms=a.timeout_ms))
_runner_register = lambda a: _state(a, lambda c: runner_pool.register_runner(c, root_dag_id=a.root, runner_id=a.runner_id, label=a.label, workdir=a.workdir, capacity=a.capacity, local_forge=a.local_forge))
def register(sub):
    g = {"gitea_url": (str, None), "gitea_token": (str, None)}
    railp = sub.add_parser("rail").add_subparsers(dest="rail_command", required=True)
    _p(railp, "acquire", _acquire, ("root", "repo", "owner"), ttl_ms=(int, 60000))
    car = sub.add_parser("merge-car").add_subparsers(dest="car_command", required=True)
    _p(car, "build", _build, ("root", "repo", "base", "expected_old_main", "nodes", "owner", "git_dir", "epoch"), admission=(str, "normal"), hot_keys=(str, None), out=(str, None), max_files=(int, 15), lt_lines=(int, 800), **g)
    _p(car, "verify", _verify, ("root", "car", "git_dir"), repo=(str, None), max_files=(int, 15), lt_lines=(int, 800), **g)
    _p(car, "watch", _watch, ("root", "car", "event_digest", "expected_exact_head"), repo=(str, None), required_checks=(str, None), gate_contract=(str, None), owner=(str, None), epoch=(int, None), **g)
    _p(car, "publish", _publish, ("root", "car", "expected_old_main", "expected_run_id", "expected_tree", "owner", "git_dir", "remote", "epoch"), repo=(str, None), branch=(str, "main"), **g)
    _p(car, "rollback", _rollback, ("root", "car", "reason", "failed_node", "evidence"), owner=(str, None), epoch=(int, None))
    _p(car, "reconcile", _reconcile, ("root", "car", "git_dir", "remote"), repo=(str, None), branch=(str, "main"), **g)
    gate = sub.add_parser("gate").add_subparsers(dest="gate_command", required=True)
    _p(gate, "submit", _gate_submit, ("root", "car", "repo", "expected_tree", "owner", "git_dir", "remote", "epoch"), workflow=(str, "gate.yml"), timeout_ms=(int, 3600000), **g)
    runner = sub.add_parser("runner").add_subparsers(dest="runner_command", required=True)
    _p(runner, "register", _runner_register, ("root", "runner_id", "label", "workdir"), capacity=(int, 1), local_forge=True)
