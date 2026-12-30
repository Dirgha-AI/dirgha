import importlib, pkgutil
from pathlib import Path

from . import swarm_spec


def _cmd_validate(args):
    spec = swarm_spec.validate_spec(swarm_spec.load_spec(args.spec))
    return {"valid": True, "schema": spec["schema"], "id": spec["id"], "root_dag_id": spec["root_dag_id"],
            "spec_sha256": swarm_spec.spec_sha256(spec), "node_count": len(spec["nodes"])}


def _cmd_plan(args):
    return swarm_spec.plan_spec(swarm_spec.load_spec(args.spec))


def register(subparsers):
    parser = subparsers.add_parser("swarm", help="swarm spec validation, planning and runtime")
    sub = parser.add_subparsers(dest="swarm_command", required=True)
    validate = sub.add_parser("validate", help="validate a SwarmSpec v1 YAML file")
    validate.add_argument("spec")
    validate.set_defaults(handler=_cmd_validate)
    plan = sub.add_parser("plan", help="validate a SwarmSpec and compute waves, ceilings and budgets")
    plan.add_argument("spec")
    plan.set_defaults(handler=_cmd_plan)
    for info in sorted(pkgutil.iter_modules([str(Path(__file__).resolve().parent)]), key=lambda m: m.name):
        if info.name.startswith("swarm_cmd_"):
            module = importlib.import_module(f"{__package__}.{info.name}")
            module_register = getattr(module, "register", None)
            if callable(module_register):
                module_register(sub)
