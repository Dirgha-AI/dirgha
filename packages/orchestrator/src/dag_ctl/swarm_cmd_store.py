import json
from pathlib import Path

from . import swarm_store
from .db import fail, session


def _load_spec(path):
    file_path = Path(path)
    if not file_path.is_file(): fail("file_not_found", f"spec file not found: {path}", path=str(path))
    text = file_path.read_text(encoding="utf-8")
    try:
        return json.loads(text)
    except ValueError:
        pass
    try:
        import yaml
    except ImportError:
        fail("validation_error", "spec file must be JSON when PyYAML is not installed", path=str(path))
    try:
        return yaml.safe_load(text)
    except Exception as exc:
        fail("validation_error", f"could not parse spec file: {exc}", path=str(path))


def _cmd_init(args):
    spec = _load_spec(args.spec)
    if not isinstance(spec, dict): fail("validation_error", "spec must be an object", path=str(args.spec))
    if args.root: spec = {**spec, "root_dag_id": args.root}
    with session(args.state_dir) as conn:
        return swarm_store.create_run(conn, spec, adapter=args.adapter)


def _cmd_claim(args):
    with session(args.state_dir) as conn:
        return swarm_store.claim_node(conn, args.root, worker=args.worker, ttl_s=args.ttl_s, node_id=args.node)


def _cmd_renew(args):
    with session(args.state_dir) as conn:
        return swarm_store.renew_lease(conn, args.root, args.lease, fence_token=args.fence, ttl_s=args.ttl_s)


def _cmd_reap(args):
    with session(args.state_dir) as conn:
        return swarm_store.reap_expired(conn, args.root)


def _cmd_status(args):
    with session(args.state_dir) as conn:
        return swarm_store.run_status(conn, args.root)


def register(swarm_subparsers):
    parser = swarm_subparsers.add_parser("store", help="swarm run store: nodes, leases, fencing and reaper")
    sub = parser.add_subparsers(dest="store_command", required=True)
    init = sub.add_parser("init", help="create a run from a normalised swarm spec")
    init.add_argument("--spec", required=True, help="normalised spec file (JSON, or YAML with PyYAML)")
    init.add_argument("--adapter", default="shared-host", choices=("local", "shared-host"))
    init.add_argument("--root", help="override root_dag_id")
    init.set_defaults(handler=_cmd_init)
    claim = sub.add_parser("claim", help="claim a ready node with a path lease")
    claim.add_argument("--root", required=True)
    claim.add_argument("--worker", required=True)
    claim.add_argument("--ttl-s", type=int, default=30)
    claim.add_argument("--node", help="claim this specific node id")
    claim.set_defaults(handler=_cmd_claim)
    renew = sub.add_parser("renew", help="extend an active lease under its fence token")
    renew.add_argument("--root", required=True)
    renew.add_argument("--lease", required=True)
    renew.add_argument("--fence", required=True, type=int)
    renew.add_argument("--ttl-s", type=int, default=30)
    renew.set_defaults(handler=_cmd_renew)
    reap = sub.add_parser("reap", help="expire overdue leases and requeue or orphan their nodes")
    reap.add_argument("--root", required=True)
    reap.set_defaults(handler=_cmd_reap)
    status = sub.add_parser("status", help="summarise run, node states, active leases and receipts")
    status.add_argument("--root", required=True)
    status.set_defaults(handler=_cmd_status)
    return parser
