import json
from pathlib import Path

import yaml
from jsonschema import Draft202012Validator

from .db import fail

SCHEMA_PATH = Path(__file__).resolve().parents[2] / "schemas" / "swarm-yaml-v0.schema.json"
SCHEMA_ID = "dirgha.swarm-yaml/v0"
DEFAULT_DENY_PATHS = ["**/.env", "**/.env.*", "**/secrets*", ".git/**"]
DEFAULT_BUDGET = {"max_tokens": 2_000_000, "max_cost_usd": 0.0, "max_minutes": 20.0, "max_in_flight": 1}
_VALIDATOR = Draft202012Validator(json.loads(SCHEMA_PATH.read_text(encoding="utf-8")))


def _error_path(parts):
    return "$" + "".join(f"[{p}]" if isinstance(p, int) else f".{p}" for p in parts)


def _valid_glob(value):
    return isinstance(value, str) and value != "" and "\x00" not in value and not value.startswith("/") and ".." not in value.split("/")


def _semantic_errors(doc):
    errors = []

    def err(path, message):
        errors.append({"path": path, "message": message})

    prompts = doc.get("prompts") or {}
    names = [agent["name"] for agent in doc["agents"]]
    swarm = {**DEFAULT_BUDGET, **(doc.get("budget") or {})}
    for index, agent in enumerate(doc["agents"]):
        path, name, prompt = f"$.agents[{index}]", agent["name"], agent["prompt"]
        if name in names[:index]:
            err(f"{path}.name", f"duplicate agent name {name!r}")
        if not (prompts[prompt] if prompt in prompts else prompt).strip():
            err(f"{path}.prompt", f"prompt {prompt!r} is blank")
        for target in agent.get("can_send_to") or []:
            if target == name:
                err(f"{path}.can_send_to", f"agent {name!r} must not send to itself")
            elif target != "*" and target not in names:
                err(f"{path}.can_send_to", f"unknown agent {target!r}")
        budget = agent.get("budget") or {}
        for key in ("max_tokens", "max_cost_usd"):
            if budget.get(key, 0) > swarm[key]:
                err(f"{path}.budget.{key}", f"agent {key} exceeds the swarm budget")
        for j, glob in enumerate(agent.get("write_paths") or []):
            if not _valid_glob(glob):
                err(f"{path}.write_paths[{j}]", f"glob {glob!r} must be a relative glob without '..' or NUL")
    policies = doc.get("policies") or {}
    for key in ("write_paths", "deny_paths"):
        for j, glob in enumerate(policies.get(key) or []):
            if not _valid_glob(glob):
                err(f"$.policies.{key}[{j}]", f"glob {glob!r} must be a relative glob without '..' or NUL")
    return errors


def _normalise(doc):
    prompts, policies = dict(doc.get("prompts") or {}), doc.get("policies") or {}
    shared_paths = list(policies.get("write_paths") or [])
    agents = []
    for agent in doc["agents"]:
        prompt_ref = agent["prompt"] if agent["prompt"] in prompts else None
        budget = agent.get("budget") or {}
        agents.append({
            "name": agent["name"], "role": agent["role"], "model": agent["model"],
            "prompt": prompts[prompt_ref] if prompt_ref else agent["prompt"], "prompt_name": prompt_ref,
            "budget": {"max_tokens": int(budget.get("max_tokens", 0)), "max_cost_usd": float(budget.get("max_cost_usd", 0))},
            "can_send_to": list(agent.get("can_send_to") or []),
            "write_paths": list(agent.get("write_paths") or shared_paths),
        })
    return {
        "schema": SCHEMA_ID, "name": doc["name"], "budget": {**DEFAULT_BUDGET, **(doc.get("budget") or {})},
        "prompts": prompts, "agents": agents,
        "policies": {"default_send": policies.get("default_send", "deny"), "write_paths": shared_paths,
                     "deny_paths": list(policies.get("deny_paths") or DEFAULT_DENY_PATHS)},
    }


def validate_swarm_yaml(doc):
    if not isinstance(doc, dict):
        fail("validation_error", "swarm.yaml must be a mapping", errors=[{"path": "$", "message": "swarm.yaml must be a mapping"}])
    errors = [{"path": _error_path(e.absolute_path), "message": e.message} for e in _VALIDATOR.iter_errors(doc)]
    if errors:
        fail("validation_error", f"swarm.yaml failed schema validation ({len(errors)} error(s))", errors=errors[:50])
    errors.extend(_semantic_errors(doc))
    if errors:
        fail("validation_error", f"swarm.yaml failed validation ({len(errors)} error(s))", errors=errors[:50])
    return _normalise(doc)


def parse_swarm_yaml(text):
    try:
        doc = yaml.safe_load(text)
    except yaml.YAMLError as exc:
        fail("invalid_yaml", f"swarm.yaml is not valid YAML: {exc}")
    return validate_swarm_yaml(doc)


def load_swarm_yaml(path):
    target = Path(path)
    if not target.is_file():
        fail("file_not_found", f"swarm.yaml file not found: {target}", path=str(target))
    try:
        return parse_swarm_yaml(target.read_text(encoding="utf-8"))
    except OSError as exc:
        fail("file_not_found", f"swarm.yaml file is not readable: {target}", path=str(target), reason=str(exc))
