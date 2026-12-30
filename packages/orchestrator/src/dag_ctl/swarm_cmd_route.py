from pathlib import Path

from . import swarm_routes
from .db import fail, session


def _load_spec(spec_path):
    try:
        from . import swarm_spec
    except ImportError:
        swarm_spec = None
    if swarm_spec is not None:
        return swarm_spec.validate_spec(swarm_spec.load_spec(spec_path))
    import yaml
    path = Path(spec_path)
    if not path.is_file():
        fail("file_not_found", f"spec file {path} does not exist", path=str(path))
    try:
        doc = yaml.safe_load(path.read_text(encoding="utf-8"))
    except yaml.YAMLError as exc:
        fail("invalid_yaml", f"spec {path} is not valid YAML: {exc}")
    if not isinstance(doc, dict) or not isinstance(doc.get("routes"), dict) or not isinstance(doc["routes"].get("models"), dict):
        fail("validation_error", "spec must be a mapping with routes.models")
    models = {}
    for name, cfg in doc["routes"]["models"].items():
        if not isinstance(cfg, dict):
            fail("validation_error", f"route {name} config must be a mapping", route=name)
        models[name] = {
            "provider": cfg.get("provider", "local"),
            "model": cfg.get("model"),
            "cost_per_1k_tokens_usd": cfg.get("cost_per_1k_tokens_usd", 0.0),
            "max_in_flight": cfg.get("max_in_flight", 1),
            "replicas": cfg.get("replicas", 1),
        }
    routes = doc["routes"]
    return {
        "id": doc.get("id"),
        "root_dag_id": doc.get("root_dag_id", doc.get("id")),
        "routes": {"models": models, "role_routes": routes.get("role_routes", {}), "allowed_models": routes.get("allowed_models", {})},
    }


def _cmd_route_init(args):
    spec = _load_spec(args.spec)
    root = args.root or spec["root_dag_id"]
    with session(args.state_dir) as conn:
        registered = swarm_routes.register_from_spec(conn, root, spec["routes"])
    return {"root_dag_id": root, "routes": registered}


def _cmd_route_acquire(args):
    spec = _load_spec(args.spec)
    root = args.root or spec["root_dag_id"]
    with session(args.state_dir) as conn:
        return swarm_routes.select_route(
            conn, root, role=args.role, attempt_id=args.attempt,
            role_routes=spec["routes"].get("role_routes", {}),
            allowed_models=spec["routes"].get("allowed_models"),
            ttl_s=args.ttl_s,
        )


def _cmd_route_release(args):
    with session(args.state_dir) as conn:
        return swarm_routes.release_slot(conn, args.root, slot_id=args.slot, attempt_id=args.attempt)


def _cmd_route_status(args):
    with session(args.state_dir) as conn:
        return swarm_routes.route_status(conn, args.root)


def register(swarm_subparsers):
    parser = swarm_subparsers.add_parser("route", help="route registration, in-flight caps and replica assignment")
    sub = parser.add_subparsers(dest="route_command", required=True)
    init = sub.add_parser("init", help="register routes from a swarm spec")
    init.add_argument("--spec", required=True)
    init.add_argument("--root")
    init.set_defaults(handler=_cmd_route_init)
    acquire = sub.add_parser("acquire", help="select a route for a role and acquire an in-flight slot")
    acquire.add_argument("--spec", required=True)
    acquire.add_argument("--root")
    acquire.add_argument("--role", required=True)
    acquire.add_argument("--attempt", required=True)
    acquire.add_argument("--ttl-s", type=int, default=60)
    acquire.set_defaults(handler=_cmd_route_acquire)
    release = sub.add_parser("release", help="release an in-flight slot")
    release.add_argument("--root", required=True)
    release.add_argument("--slot", required=True)
    release.add_argument("--attempt")
    release.set_defaults(handler=_cmd_route_release)
    status = sub.add_parser("status", help="report route caps, active and available slots")
    status.add_argument("--root", required=True)
    status.set_defaults(handler=_cmd_route_status)
