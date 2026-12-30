import argparse, json
from pathlib import Path

from .db import DagError, session
from .imports import fail_node, import_node, list_nodes, show_node

def _cmd_add(args):
    path = Path(args.file)
    if not path.is_file(): raise DagError("file_not_found", f"node file not found: {path}")
    try:
        doc = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise DagError("invalid_json", f"cannot parse node file: {exc}")
    with session(args.state_dir) as conn:
        return import_node(conn, doc, strict=args.strict)

def _cmd_list(args):
    with session(args.state_dir) as conn:
        return {"nodes": list_nodes(conn, state=args.state, priority=args.priority, wave=args.wave)}

def _cmd_show(args):
    with session(args.state_dir) as conn:
        return show_node(conn, args.node_id)

def _cmd_fail(args):
    with session(args.state_dir) as conn:
        return fail_node(conn, args.node_id, reason=args.reason, actor=args.actor)

def register(subparsers):
    parser = subparsers.add_parser("node", help="import and inspect DAG nodes")
    sub = parser.add_subparsers(dest="node_command", required=True)
    add = sub.add_parser("add", help="import one typed node spec")
    add.add_argument("--file", required=True)
    add.add_argument("--strict", action=argparse.BooleanOptionalAction, default=True)
    add.set_defaults(handler=_cmd_add)
    listing = sub.add_parser("list", help="list nodes in queue order")
    for flag in ("--state", "--priority", "--wave"):
        listing.add_argument(flag)
    listing.set_defaults(handler=_cmd_list)
    show = sub.add_parser("show", help="show one node with active lease and events")
    show.add_argument("node_id")
    show.set_defaults(handler=_cmd_show)
    failed = sub.add_parser("fail", help="move a queued node to the terminal failed state without a lease")
    failed.add_argument("node_id")
    failed.add_argument("--reason", default="host_unreachable")
    failed.add_argument("--actor", default="fleet:dispatch")
    failed.set_defaults(handler=_cmd_fail)
