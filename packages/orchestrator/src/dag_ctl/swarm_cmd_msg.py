from pathlib import Path

import yaml

from . import swarm_messages
from .db import fail, session


def _spec_module():
    try:
        from . import swarm_spec
    except ImportError:
        return None
    return swarm_spec


def _fallback_load(path):
    p = Path(path)
    if not p.is_file():
        fail("file_not_found", f"swarm spec not found: {p}")
    try:
        doc = yaml.safe_load(p.read_text(encoding="utf-8"))
    except (OSError, UnicodeDecodeError, yaml.YAMLError) as exc:
        fail("invalid_yaml", f"cannot parse swarm spec: {exc}")
    if not isinstance(doc, dict):
        fail("validation_error", "swarm spec must be a mapping")
    raw_comms = doc.get("comms") or {}
    if not isinstance(raw_comms, dict) or not isinstance(raw_comms.get("roles"), dict) or not raw_comms["roles"]:
        fail("validation_error", "swarm spec comms.roles must be a non-empty mapping")
    roles = {}
    for role, cfg in raw_comms["roles"].items():
        if not isinstance(cfg, dict):
            fail("validation_error", f"swarm spec comms.roles.{role} must be a mapping", role=role)
        allowed = cfg.get("can_send_to", [])
        if not isinstance(allowed, list) or any(not isinstance(x, str) for x in allowed):
            fail("validation_error", f"swarm spec comms.roles.{role}.can_send_to must be a list of role names", role=role)
        roles[role] = {
            "can_send_to": list(allowed), "max_sends": cfg.get("max_sends"),
            "max_recipients": cfg.get("max_recipients", 1), "max_chars": cfg.get("max_chars", 2000),
            "max_reads": cfg.get("max_reads", 100),
        }
    root = doc.get("root_dag_id") or doc.get("id")
    if not isinstance(root, str) or not root:
        fail("validation_error", "swarm spec needs id or root_dag_id")
    default = raw_comms.get("default", "deny")
    if default not in ("deny", "allow"):
        fail("validation_error", "swarm spec comms.default must be deny or allow")
    return {**doc, "root_dag_id": root, "comms": {"default": default, "roles": roles}}


def _load_spec(path):
    spec_module = _spec_module()
    if spec_module is not None:
        return spec_module.validate_spec(spec_module.load_spec(path))
    return _fallback_load(path)


def _root_and_comms(args):
    spec = _load_spec(args.spec)
    root = args.root or spec["root_dag_id"]
    if not isinstance(root, str) or not root:
        fail("validation_error", "--root must be a non-empty string", field="root")
    return root, spec["comms"]


def _cmd_init(args):
    root, comms = _root_and_comms(args)
    with session(args.state_dir) as conn:
        roles = swarm_messages.register_from_spec(conn, root, comms)
    return {"root_dag_id": root, "roles": roles}


def _cmd_send(args):
    root, comms = _root_and_comms(args)
    with session(args.state_dir) as conn:
        return swarm_messages.send_message(
            conn, root, sender=args.sender, recipient=args.recipient, body=args.body, comms=comms, worker=args.worker,
        )


def _cmd_read(args):
    root, comms = _root_and_comms(args)
    with session(args.state_dir) as conn:
        return swarm_messages.read_messages(
            conn, root, role=args.role, comms=comms, after_seq=args.after, limit=args.limit,
        )


def _cmd_digest(args):
    root = args.root
    if not isinstance(root, str) or not root:
        fail("validation_error", "--root must be a non-empty string", field="root")
    with session(args.state_dir) as conn:
        return swarm_messages.message_log_digest(conn, root)


def register(subparsers):
    msg = subparsers.add_parser("msg", help="swarm message log with send and read budgets")
    sub = msg.add_subparsers(dest="msg_command", required=True)
    init = sub.add_parser("init", help="register role send and read budgets from a swarm spec")
    init.add_argument("--spec", required=True)
    init.add_argument("--root")
    init.set_defaults(handler=_cmd_init)
    send = sub.add_parser("send", help="send one budgeted message")
    send.add_argument("--spec", required=True)
    send.add_argument("--root")
    send.add_argument("--sender", required=True)
    send.add_argument("--recipient", required=True)
    send.add_argument("--body", required=True)
    send.add_argument("--worker")
    send.set_defaults(handler=_cmd_send)
    read = sub.add_parser("read", help="read messages addressed to a role")
    read.add_argument("--spec", required=True)
    read.add_argument("--root")
    read.add_argument("--role", required=True)
    read.add_argument("--after", type=int, default=0)
    read.add_argument("--limit", type=int, default=50)
    read.set_defaults(handler=_cmd_read)
    digest = sub.add_parser("digest", help="message log digest for a root")
    digest.add_argument("--root", required=True)
    digest.set_defaults(handler=_cmd_digest)
