import json

from . import sandbox
from .db import fail, session

def _cmd_validate(args):
    return sandbox.load_policy(args.file)

def _cmd_show(args):
    with session(args.state_dir) as conn:
        row = conn.execute("SELECT lease_id,node_id,box_id,sandbox_id,sandbox_state,sandbox_policy_sha256,preflight_id,status FROM leases WHERE lease_id=?", (args.lease,)).fetchone()
        if row is None:
            fail("lease_not_found", f"lease {args.lease} does not exist", lease_id=args.lease)
        events = conn.execute("SELECT event_seq,sandbox_id,event_type,actor,detail_json,created_at_ms FROM sandbox_events WHERE lease_id=? ORDER BY event_seq", (args.lease,)).fetchall()
        return {**dict(row), "events": [{**dict(e), "detail": json.loads(e["detail_json"])} for e in events]}

def register(subparsers):
    parser = subparsers.add_parser("sandbox", help="sandbox policy validation and lease sandbox inspection")
    sub = parser.add_subparsers(dest="sandbox_command", required=True)
    validate = sub.add_parser("validate", help="validate a sandbox policy document and print its digest")
    validate.add_argument("--file", required=True)
    validate.set_defaults(handler=_cmd_validate)
    show = sub.add_parser("show", help="show sandbox state and lifecycle events for one lease")
    show.add_argument("--lease", required=True)
    show.set_defaults(handler=_cmd_show)
