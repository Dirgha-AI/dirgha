from . import leases, queue
from .db import session


def _renew(args):
    with session(args.state_dir) as conn:
        return leases.renew(conn, args.lease, fence_token=args.fence_token, ttl_s=args.ttl_s)


def _release(args):
    with session(args.state_dir) as conn:
        return queue.release_claim(conn, args.lease, fence_token=args.fence_token, node_state=args.state, actor=args.actor)


def register(subparsers):
    parser = subparsers.add_parser("lease", help="renew or release an active lease")
    sub = parser.add_subparsers(dest="lease_command", required=True)
    renew = sub.add_parser("renew", help="heartbeat an active lease and extend its deadline")
    renew.add_argument("--lease", required=True)
    renew.add_argument("--fence-token", type=int, required=True)
    renew.add_argument("--ttl-s", type=int, default=leases.DEFAULT_TTL_S)
    renew.set_defaults(handler=_renew)
    release = sub.add_parser("release", help="release an active lease, destroy its sandbox and advance the node")
    release.add_argument("--lease", required=True)
    release.add_argument("--fence-token", type=int, required=True)
    release.add_argument("--state", default="review", choices=("review", "queued", "failed"))
    release.add_argument("--actor", default="system:release")
    release.set_defaults(handler=_release)
