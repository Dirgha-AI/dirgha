import json, re
from functools import lru_cache
from pathlib import Path

import yaml
from jsonschema import Draft202012Validator

from .db import fail
from .models import canonical_sha256

SCHEMA_PATH = Path(__file__).resolve().parents[2] / "schemas" / "swarm-spec-v1.schema.json"
SPEC_SCHEMA, PLAN_SCHEMA = "dirgha.swarm/v1", "dirgha.swarm-plan/v1"
SPEC_ID_RE = re.compile(r"^[a-z0-9][a-z0-9._-]{0,63}$")
NODE_ID_RE = re.compile(r"^[a-z0-9][a-z0-9._-]{0,127}$")
DEFAULT_DENY_PATHS = ["**/.env", "**/.env.*", "**/secrets*", ".git/**"]
_VALIDATOR = Draft202012Validator(json.loads(SCHEMA_PATH.read_text(encoding="utf-8")))


def _error_path(parts):
    return "$" + "".join(f"[{p}]" if isinstance(p, int) else f".{p}" for p in parts)


@lru_cache(maxsize=256)
def _glob_regex(pattern):
    out, i = [], 0
    while i < len(pattern):
        ch = pattern[i]
        if ch == "*":
            if pattern[i + 1:i + 2] == "*":
                i += 2
                if pattern[i:i + 1] == "/":
                    out.append("(?:.*/)?"); i += 1
                else:
                    out.append(".*")
                continue
            out.append("[^/]*")
        elif ch == "?":
            out.append("[^/]")
        else:
            out.append(re.escape(ch))
        i += 1
    return re.compile("^" + "".join(out) + "$")


def _glob_match(pattern, path):
    return bool(_glob_regex(pattern).match(path))


def _valid_glob(value):
    return isinstance(value, str) and value != "" and "\x00" not in value and not value.startswith("/") and ".." not in value.split("/")


def _valid_rel_path(value):
    if not isinstance(value, str) or value == "" or value.startswith("/") or "\x00" in value:
        return False
    return all(part not in ("", ".", "..") for part in value.split("/"))


def load_spec(path):
    if not isinstance(path, (str, Path)) or str(path) == "":
        fail("validation_error", "spec path must be a non-empty string")
    target = Path(path)
    if not target.is_file():
        fail("file_not_found", f"swarm spec file not found: {target}", path=str(target))
    try:
        return yaml.safe_load(target.read_text(encoding="utf-8"))
    except (yaml.YAMLError, UnicodeDecodeError) as exc:
        fail("invalid_yaml", f"swarm spec is not valid YAML: {exc}", path=str(target))
    except OSError as exc:
        fail("file_not_found", f"swarm spec file is not readable: {target}", path=str(target), reason=str(exc))


def _semantic_errors(doc):
    errors = []

    def err(path, message):
        errors.append({"path": path, "message": message})

    roles_raw = doc["comms"]["roles"]
    role_names = set(roles_raw)
    for role, cfg in roles_raw.items():
        for target in cfg["can_send_to"]:
            if target == "*":
                continue
            if target == role:
                err(f"$.comms.roles.{role}.can_send_to", f"role {role!r} must not send to itself")
            elif target not in role_names:
                err(f"$.comms.roles.{role}.can_send_to", f"unknown role {target!r}")
    models_raw, role_routes_raw = doc["routes"]["models"], doc["routes"]["role_routes"]
    allowed_models_raw = doc["routes"].get("allowed_models") or {}
    for role in roles_raw:
        if role not in role_routes_raw:
            err("$.routes.role_routes", f"missing role_routes for role {role!r}")
        elif not role_routes_raw[role]:
            err(f"$.routes.role_routes.{role}", f"role {role!r} needs at least one route")
    for role, routes_list in role_routes_raw.items():
        for route_name in routes_list:
            if route_name not in models_raw:
                err(f"$.routes.role_routes.{role}", f"unknown route {route_name!r}")
    for role in allowed_models_raw:
        if role not in role_names:
            err(f"$.routes.allowed_models.{role}", f"unknown role {role!r}")
    nodes_raw = doc["nodes"]
    seen_ids, known_ids = set(), {n["id"] for n in nodes_raw}
    for index, node in enumerate(nodes_raw):
        node_id, path = node["id"], f"$.nodes[{index}]"
        if node_id in seen_ids:
            err(f"{path}.id", f"duplicate node id {node_id!r}")
        seen_ids.add(node_id)
        role = node["role"]
        if role not in role_names:
            err(f"{path}.role", f"unknown role {role!r}")
        for dep in node.get("depends_on") or []:
            if dep == node_id:
                err(f"{path}.depends_on", f"node {node_id!r} cannot depend on itself")
            elif dep not in known_ids:
                err(f"{path}.depends_on", f"unknown dependency {dep!r}")
        scope = node["scope"]
        for j, glob in enumerate(scope):
            if not _valid_glob(glob):
                err(f"{path}.scope[{j}]", f"scope glob {glob!r} must be a non-empty relative glob without '..' or NUL")
        route = node.get("route")
        if route is None:
            candidates = role_routes_raw.get(role) or []
            route = candidates[0] if candidates else None
        if route is not None:
            if route not in models_raw:
                err(f"{path}.route", f"unknown route {route!r}")
            elif role in allowed_models_raw and models_raw[route]["model"] not in allowed_models_raw[role]:
                err(f"{path}.route", f"route {route!r} model {models_raw[route]['model']!r} is not allowed for role {role!r}")
        action = node.get("action")
        if action is not None:
            if action["kind"] == "write":
                target_path = action["path"]
                if not _valid_rel_path(target_path):
                    err(f"{path}.action.path", f"write path {target_path!r} must be a relative path without '..'")
                elif not any(_glob_match(glob, target_path) for glob in scope):
                    err(f"{path}.action.path", f"write path {target_path!r} is outside the node scope")
            elif action["kind"] == "exec" and not action["argv"]:
                err(f"{path}.action.argv", "exec argv must be a non-empty list of strings")
        notify = node.get("notify")
        if notify is not None and notify["to"] not in role_names:
            err(f"{path}.notify.to", f"unknown notify role {notify['to']!r}")
        stop_rules = node.get("stop_rules") or {}
        if not 1 <= stop_rules.get("max_attempts", 3) <= 10:
            err(f"{path}.stop_rules.max_attempts", "max_attempts must be between 1 and 10")
        if not 0 <= stop_rules.get("max_review_rounds", 2) <= 10:
            err(f"{path}.stop_rules.max_review_rounds", "max_review_rounds must be between 0 and 10")
    if _has_cycle(nodes_raw):
        err("$.nodes", "dependency graph contains a cycle")
    return errors


def _has_cycle(nodes_raw):
    indegree = {n["id"]: len(set(n.get("depends_on") or [])) for n in nodes_raw}
    children = {n["id"]: [] for n in nodes_raw}
    for node in nodes_raw:
        for dep in set(node.get("depends_on") or []):
            if dep in children:
                children[dep].append(node["id"])
    queue = [nid for nid, deg in indegree.items() if deg == 0]
    visited = 0
    while queue:
        nid = queue.pop()
        visited += 1
        for child in children[nid]:
            indegree[child] -= 1
            if indegree[child] == 0:
                queue.append(child)
    return visited != len(indegree)


def _normalise(doc):
    nodes_raw = doc["nodes"]
    budget_raw = doc.get("budget") or {}
    budget = {"max_tokens": int(budget_raw.get("max_tokens", 100000)), "max_cost_usd": float(budget_raw.get("max_cost_usd", 0)),
              "max_calls": int(budget_raw.get("max_calls", len(nodes_raw))), "max_messages": int(budget_raw.get("max_messages", 1000)),
              "max_in_flight": int(budget_raw.get("max_in_flight", 1))}
    comms_raw, routes_raw = doc["comms"], doc["routes"]
    comms = {"default": comms_raw.get("default", "deny"), "roles": {role: {
        "can_send_to": list(cfg["can_send_to"]), "max_sends": int(cfg["max_sends"]), "max_recipients": int(cfg.get("max_recipients", 1)),
        "max_chars": int(cfg.get("max_chars", 2000)), "max_reads": int(cfg.get("max_reads", 100))} for role, cfg in comms_raw["roles"].items()}}
    models = {name: {"provider": cfg.get("provider", "local"), "model": cfg["model"],
                     "cost_per_1k_tokens_usd": float(cfg.get("cost_per_1k_tokens_usd", 0)),
                     "max_in_flight": int(cfg.get("max_in_flight", 1)), "replicas": int(cfg.get("replicas", 1))}
              for name, cfg in routes_raw["models"].items()}
    role_routes = {role: list(routes) for role, routes in routes_raw["role_routes"].items()}
    allowed_models = {role: list(names) for role, names in (routes_raw.get("allowed_models") or {}).items()}
    nodes = []
    for node in nodes_raw:
        action, notify = node.get("action"), node.get("notify")
        if action is not None:
            if action["kind"] == "write":
                action = {"kind": "write", "path": action["path"], "content": action["content"]}
            elif action["kind"] == "exec":
                action = {"kind": "exec", "argv": list(action["argv"]), "timeout_s": int(action.get("timeout_s", 60))}
            else:
                action = {"kind": "sleep", "seconds": action["seconds"]}
        if notify is not None:
            notify = {"to": notify["to"], "body": notify["body"]}
        stop_rules = node.get("stop_rules") or {}
        nodes.append({
            "id": node["id"], "title": node["title"], "role": node["role"],
            "route": node.get("route") or role_routes[node["role"]][0], "depends_on": list(node.get("depends_on") or []),
            "scope": list(node["scope"]), "action": action, "notify": notify,
            "expected_calls": int(node.get("expected_calls", 1)), "expected_tokens": int(node.get("expected_tokens", 0)),
            "stop_rules": {"max_attempts": int(stop_rules.get("max_attempts", 3)), "max_review_rounds": int(stop_rules.get("max_review_rounds", 2))},
        })
    gates_raw = doc.get("gates") or {}
    edit_raw, red_green_raw, review_raw = gates_raw.get("edit") or {}, gates_raw.get("red_green"), gates_raw.get("review") or {}
    gates = {
        "edit": {"deny_paths": list(edit_raw.get("deny_paths", DEFAULT_DENY_PATHS)), "max_bytes": int(edit_raw.get("max_bytes", 1048576)),
                 "secrets": bool(edit_raw.get("secrets", True))},
        "red_green": None if red_green_raw is None else {"command": list(red_green_raw["command"]), "timeout_s": int(red_green_raw.get("timeout_s", 60))},
        "review": {"family_disjoint": bool(review_raw.get("family_disjoint", True)), "max_review_rounds": int(review_raw.get("max_review_rounds", 2))},
    }
    return {"schema": SPEC_SCHEMA, "id": doc["id"], "root_dag_id": doc.get("root_dag_id", doc["id"]), "adapter": doc.get("adapter", "local"),
            "budget": budget, "comms": comms,
            "routes": {"models": models, "role_routes": role_routes, "allowed_models": allowed_models},
            "nodes": nodes, "gates": gates}


def validate_spec(doc):
    if not isinstance(doc, dict):
        fail("validation_error", "swarm spec must be a mapping", errors=[{"path": "$", "message": "swarm spec must be a mapping"}])
    errors = [{"path": _error_path(e.absolute_path), "message": e.message} for e in _VALIDATOR.iter_errors(doc)]
    if errors:
        fail("validation_error", f"swarm spec failed schema validation ({len(errors)} error(s))", errors=errors[:50])
    for field in ("id", "root_dag_id"):
        if not SPEC_ID_RE.match(doc.get(field, doc["id"])):
            errors.append({"path": f"$.{field}", "message": f"{field} must match {SPEC_ID_RE.pattern}"})
    errors.extend(_semantic_errors(doc))
    if errors:
        fail("validation_error", f"swarm spec failed validation ({len(errors)} error(s))", errors=errors[:50])
    return _normalise(doc)


def spec_sha256(spec):
    return "sha256:" + canonical_sha256(validate_spec(spec))


def node_route(spec, node):
    if not isinstance(spec, dict) or not isinstance(node, dict):
        fail("validation_error", "spec and node must be mappings")
    if node.get("route"):
        return node["route"]
    role = node.get("role")
    candidates = ((spec.get("routes") or {}).get("role_routes") or {}).get(role) or []
    if not candidates:
        fail("validation_error", f"no route configured for role {role!r}", role=role)
    return candidates[0]


def node_scope(spec, node):
    if not isinstance(spec, dict) or not isinstance(node, dict):
        fail("validation_error", "spec and node must be mappings")
    scope = node.get("scope")
    return list(scope) if isinstance(scope, list) else []


def _waves(nodes):
    by_id = {node["id"]: node for node in nodes}
    indegree = {node["id"]: len(set(node["depends_on"])) for node in nodes}
    children = {node["id"]: [] for node in nodes}
    for node in nodes:
        for dep in set(node["depends_on"]):
            children[dep].append(node["id"])
    queue, order = sorted(nid for nid, deg in indegree.items() if deg == 0), []
    while queue:
        nid = queue.pop(0)
        order.append(nid)
        for child in children[nid]:
            indegree[child] -= 1
            if indegree[child] == 0:
                queue.append(child)
        queue.sort()
    wave = {}
    for nid in order:
        deps = by_id[nid]["depends_on"]
        wave[nid] = 0 if not deps else 1 + max(wave[dep] for dep in deps)
    waves = []
    for nid in order:
        while len(waves) <= wave[nid]:
            waves.append([])
        waves[wave[nid]].append(nid)
    return wave, waves


def plan_spec(doc):
    spec = validate_spec(doc)
    nodes = spec["nodes"]
    by_id = {node["id"]: node for node in nodes}
    wave, waves = _waves(nodes)
    total_calls = sum(node["expected_calls"] for node in nodes)
    total_tokens = sum(node["expected_tokens"] for node in nodes)
    models = spec["routes"]["models"]
    cost_ceiling = round(sum(node["expected_tokens"] / 1000 * models[node["route"]]["cost_per_1k_tokens_usd"] for node in nodes), 6)
    routes_used = []
    for node in nodes:
        if node["route"] not in routes_used:
            routes_used.append(node["route"])
    route_caps = {}
    for route in routes_used:
        model = models[route]
        demand = max((sum(1 for nid in wave_ids if by_id[nid]["route"] == route) for wave_ids in waves), default=0)
        route_caps[route] = {"max_in_flight": model["max_in_flight"], "replicas": model["replicas"],
                             "model": model["model"], "wave_demand": demand}
    roles, budget = spec["comms"]["roles"], spec["budget"]
    comms_ceiling = {"max_sends_total": sum(role["max_sends"] for role in roles.values()),
                     "max_reads_total": sum(role["max_reads"] for role in roles.values())}
    if total_calls > budget["max_calls"]:
        fail("budget_exceeded", f"expected_calls {total_calls} exceeds max_calls {budget['max_calls']}",
             metric="max_calls", required=total_calls, budget=budget["max_calls"])
    if total_tokens > budget["max_tokens"]:
        fail("budget_exceeded", f"expected_tokens {total_tokens} exceeds max_tokens {budget['max_tokens']}",
             metric="max_tokens", required=total_tokens, budget=budget["max_tokens"])
    if cost_ceiling > budget["max_cost_usd"] + 1e-9:
        fail("budget_exceeded", f"cost ceiling {cost_ceiling} exceeds max_cost_usd {budget['max_cost_usd']}",
             metric="max_cost_usd", required=cost_ceiling, budget=budget["max_cost_usd"])
    if comms_ceiling["max_sends_total"] > budget["max_messages"]:
        fail("budget_exceeded", f"max_sends_total {comms_ceiling['max_sends_total']} exceeds max_messages {budget['max_messages']}",
             metric="max_messages", required=comms_ceiling["max_sends_total"], budget=budget["max_messages"])
    concurrency = min(budget["max_in_flight"], sum(cap["max_in_flight"] for cap in route_caps.values()),
                      max(len(wave_ids) for wave_ids in waves))
    return {
        "schema": PLAN_SCHEMA, "spec_sha256": spec_sha256(spec), "id": spec["id"], "root_dag_id": spec["root_dag_id"],
        "adapter": spec["adapter"], "node_count": len(nodes),
        "nodes": [{"id": node["id"], "role": node["role"], "route": node["route"], "wave": wave[node["id"]],
                   "depends_on": node["depends_on"], "scope": node["scope"],
                   "expected_calls": node["expected_calls"], "expected_tokens": node["expected_tokens"]} for node in nodes],
        "waves": waves, "expected_calls": total_calls, "expected_tokens": total_tokens, "cost_ceiling_usd": cost_ceiling,
        "concurrency": concurrency, "route_caps": route_caps, "comms_ceiling": comms_ceiling, "budget": dict(budget), "within_budget": True,
    }
