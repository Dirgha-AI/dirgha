from . import sandbox
from .db import session, write_tx

def _cmd_preflight(args):
    with session(args.state_dir) as conn:
        with write_tx(conn):
            return sandbox.record_preflight(conn, box_id=args.box, filesystem=args.path, require_bytes=args.require_free_bytes, probe_free_bytes=args.probe_free_bytes, ttl_s=args.ttl_s, measured_free_bytes=args.free_bytes)

def register(subparsers):
    parser = subparsers.add_parser("host", help="host preflight for sandbox admission")
    sub = parser.add_subparsers(dest="host_command", required=True)
    preflight = sub.add_parser("preflight", help="measure free space on a host filesystem and record a preflight")
    preflight.add_argument("--box", required=True, help="host box id")
    preflight.add_argument("--path", required=True, help="filesystem path that will hold the sandbox workspace")
    preflight.add_argument("--require-free-bytes", type=int, default=sandbox.DISK_FLOOR_BYTES)
    preflight.add_argument("--probe-free-bytes", type=int, help="deterministic fixture probe; production measures statvfs")
    preflight.add_argument("--free-bytes", type=int, help="free bytes measured on a remote host, for boxes preflighted over the transport")
    preflight.add_argument("--ttl-s", type=int, default=sandbox.PREFLIGHT_TTL_S)
    preflight.set_defaults(handler=_cmd_preflight)
