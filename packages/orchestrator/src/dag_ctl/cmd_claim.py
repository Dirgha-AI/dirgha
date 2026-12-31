import json, os

from . import sandbox
from .db import fail, session
from .leases import CLAIM_CLASSES, DEFAULT_TTL_S, OWNER_KINDS, claim

def _cmd_claim(args):
    worker = args.worker or os.environ.get("DAG_WORKER_ID", "")
    policy = sandbox.load_policy(args.policy) if args.policy else None
    box_labels = None
    if args.box_labels:
        try:
            box_labels = json.loads(args.box_labels)
        except json.JSONDecodeError:
            fail("invalid_labels", "--box-labels must be a JSON object")
    with session(args.state_dir) as conn:
        return claim(conn, owner_kind=args.owner_kind, worker_id=worker, claim_class=args.claim_class, node_id=args.node, ttl_s=args.ttl_s, box_id=args.box, policy=policy, preflight_id=args.preflight, box_labels=box_labels)

def register(subparsers):
    parser = subparsers.add_parser("claim", help="atomically claim one ready node with a path lease")
    parser.add_argument("--owner-kind", required=True, choices=list(OWNER_KINDS))
    parser.add_argument("--worker", help="stable local worker id (owner = owner_kind:worker; falls back to DAG_WORKER_ID)")
    parser.add_argument("--class", dest="claim_class", default="execution", choices=list(CLAIM_CLASSES))
    parser.add_argument("--node", help="claim this specific node id instead of the next ready node")
    parser.add_argument("--ttl-s", type=int, default=DEFAULT_TTL_S)
    parser.add_argument("--box", help="preflighted host box id (required)")
    parser.add_argument("--policy", help="sandbox policy JSON file (required)")
    parser.add_argument("--preflight", help="specific preflight id for the box")
    parser.add_argument("--box-labels", help="JSON GPU labels of the target box (gpu, gpu_count, vram_gb, capabilities)")
    parser.set_defaults(handler=_cmd_claim)
