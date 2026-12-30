import shlex
from pathlib import Path

from . import swarm_gate
from .db import fail, session


def _cmd_gate_edit(args):
    from . import swarm_spec
    spec = swarm_spec.load_spec(args.spec)
    root = args.root or spec["root_dag_id"]
    node = next((n for n in spec["nodes"] if n["id"] == args.node), None)
    if node is None:
        fail("node_not_found", f"node {args.node!r} is not in the spec", node_id=args.node)
    content = args.content
    if args.content_file:
        content = Path(args.content_file).read_text(encoding="utf-8")
    if content is None:
        fail("validation_error", "gate edit requires --content or --content-file")
    gate = spec["gates"]["edit"]
    with session(args.state_dir) as conn:
        return swarm_gate.apply_edit(
            conn, root, node_id=node["id"], role=node["role"], path=args.path, content=content,
            scope=node["scope"], deny_paths=gate["deny_paths"], max_bytes=gate["max_bytes"],
            worktree_root=args.worktree, secrets=gate["secrets"], worker=args.worker,
        )


def _cmd_check_red_green(args):
    argv = shlex.split(args.argv)
    if not argv:
        fail("validation_error", "--argv must name a command")
    root = args.root
    if args.spec:
        from . import swarm_spec
        spec = swarm_spec.load_spec(args.spec)
        root = root or spec["root_dag_id"]
    if not root:
        fail("validation_error", "check red-green requires --root or --spec")
    with session(args.state_dir) as conn:
        return swarm_gate.red_green(
            conn, root, node_id=args.node, argv=argv, base_dir=args.base, head_dir=args.worktree,
            timeout_s=args.timeout_s, worker=args.worker,
        )


def register(subparsers):
    gate = subparsers.add_parser("gate", help="pre-write edit validation gate")
    gsub = gate.add_subparsers(dest="gate_command", required=True)
    edit = gsub.add_parser("edit", help="validate and apply one edit inside a node scope")
    edit.add_argument("--spec", required=True)
    edit.add_argument("--node", required=True)
    edit.add_argument("--root")
    edit.add_argument("--path", required=True)
    source = edit.add_mutually_exclusive_group(required=True)
    source.add_argument("--content")
    source.add_argument("--content-file")
    edit.add_argument("--worktree", required=True)
    edit.add_argument("--worker")
    edit.set_defaults(handler=_cmd_gate_edit)

    check = subparsers.add_parser("check", help="post-edit checks")
    csub = check.add_subparsers(dest="check_command", required=True)
    rg = csub.add_parser("red-green", help="confirm the check fails on base and passes on head")
    rg.add_argument("--node", required=True)
    rg.add_argument("--worktree", required=True)
    rg.add_argument("--base", required=True)
    rg.add_argument("--argv", required=True)
    rg.add_argument("--spec")
    rg.add_argument("--root")
    rg.add_argument("--timeout-s", type=int, default=60)
    rg.add_argument("--worker")
    rg.set_defaults(handler=_cmd_check_red_green)
