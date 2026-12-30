import hashlib, uuid

from . import intents
from .db import DagError, fail, now_ms, write_tx


def _require_str(value, name):
    if not isinstance(value, str) or not value:
        fail("validation_error", f"{name} must be a non-empty string", field=name)


def _require_int(value, name, minimum):
    if isinstance(value, bool) or not isinstance(value, int) or value < minimum:
        fail("validation_error", f"{name} must be an integer >= {minimum}", field=name, value=value)


def _route_row(conn, root_dag_id, route):
    row = conn.execute("SELECT * FROM swarm_routes WHERE root_dag_id=? AND route=?", (root_dag_id, route)).fetchone()
    return dict(row) if row is not None else None


def _sweep_expired(conn, root_dag_id, now):
    conn.execute("UPDATE swarm_route_slots SET status='expired' WHERE root_dag_id=? AND status='active' AND expires_at_ms <= ?", (root_dag_id, now))


def _validate_route(route, *, max_in_flight, replicas, model, provider, cost_per_1k_tokens_usd):
    _require_str(route, "route")
    _require_str(model, "model")
    _require_str(provider, "provider")
    _require_int(max_in_flight, "max_in_flight", 1)
    _require_int(replicas, "replicas", 1)
    if isinstance(cost_per_1k_tokens_usd, bool) or not isinstance(cost_per_1k_tokens_usd, (int, float)) or cost_per_1k_tokens_usd < 0:
        fail("validation_error", "cost_per_1k_tokens_usd must be a number >= 0", field="cost_per_1k_tokens_usd", value=cost_per_1k_tokens_usd)
    return {"route": route, "model": model, "provider": provider, "cost_per_1k_tokens_usd": float(cost_per_1k_tokens_usd),
            "max_in_flight": max_in_flight, "replicas": replicas}


def _upsert_route(conn, root_dag_id, spec, created_at_ms):
    conn.execute(
        "INSERT INTO swarm_routes(root_dag_id, route, model, provider, cost_per_1k_tokens_usd, max_in_flight, replicas, created_at_ms) "
        "VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(root_dag_id, route) DO UPDATE SET model=excluded.model, provider=excluded.provider, "
        "cost_per_1k_tokens_usd=excluded.cost_per_1k_tokens_usd, max_in_flight=excluded.max_in_flight, replicas=excluded.replicas",
        (root_dag_id, spec["route"], spec["model"], spec["provider"], spec["cost_per_1k_tokens_usd"], spec["max_in_flight"], spec["replicas"], created_at_ms),
    )


def register_route(conn, root_dag_id, route, *, max_in_flight, replicas=1, model, provider="local", cost_per_1k_tokens_usd=0.0):
    _require_str(root_dag_id, "root_dag_id")
    spec = _validate_route(route, max_in_flight=max_in_flight, replicas=replicas, model=model, provider=provider, cost_per_1k_tokens_usd=cost_per_1k_tokens_usd)
    created_at_ms = now_ms(conn)
    with write_tx(conn):
        _upsert_route(conn, root_dag_id, spec, created_at_ms)
    return _route_row(conn, root_dag_id, route)


def register_from_spec(conn, root_dag_id, routes):
    _require_str(root_dag_id, "root_dag_id")
    if not isinstance(routes, dict) or not isinstance(routes.get("models"), dict):
        fail("validation_error", "routes must be a mapping with a models mapping", field="routes")
    specs = []
    for route, cfg in routes["models"].items():
        _require_str(route, "route")
        if not isinstance(cfg, dict):
            fail("validation_error", f"route {route} config must be a mapping", route=route)
        specs.append(_validate_route(
            route,
            max_in_flight=cfg.get("max_in_flight", 1),
            replicas=cfg.get("replicas", 1),
            model=cfg.get("model"),
            provider=cfg.get("provider", "local"),
            cost_per_1k_tokens_usd=cfg.get("cost_per_1k_tokens_usd", 0.0),
        ))
    created_at_ms = now_ms(conn)
    with write_tx(conn):
        for spec in specs:
            _upsert_route(conn, root_dag_id, spec, created_at_ms)
    return [_route_row(conn, root_dag_id, spec["route"]) for spec in specs]


def assign_replica(attempt_id, route, replicas):
    _require_str(attempt_id, "attempt_id")
    _require_str(route, "route")
    _require_int(replicas, "replicas", 1)
    return int(hashlib.sha256(f"{route}:{attempt_id}".encode("utf-8")).hexdigest()[:8], 16) % replicas


def check_model_allowed(role, model, allowed_models):
    if allowed_models is None:
        return None
    if not isinstance(allowed_models, dict):
        fail("validation_error", "allowed_models must be a mapping of role to model list", field="allowed_models")
    if role not in allowed_models:
        return None
    allowed = allowed_models[role]
    if not isinstance(allowed, (list, tuple)):
        fail("validation_error", f"allowed_models[{role}] must be a list of model names", field="allowed_models", role=role)
    if model not in allowed:
        fail("model_not_allowed", f"model {model} is not allowed for role {role}", role=role, model=model, allowed=list(allowed))
    return None


def acquire_slot(conn, root_dag_id, *, route, attempt_id, ttl_s=60, at_ms=None):
    _require_str(root_dag_id, "root_dag_id")
    _require_str(route, "route")
    _require_str(attempt_id, "attempt_id")
    if isinstance(ttl_s, bool) or not isinstance(ttl_s, (int, float)) or int(ttl_s * 1000) < 1:
        fail("validation_error", "ttl_s must be a positive number of at least one millisecond", field="ttl_s", value=ttl_s)
    if at_ms is not None:
        _require_int(at_ms, "at_ms", 0)
    with write_tx(conn):
        now = at_ms if at_ms is not None else now_ms(conn)
        _sweep_expired(conn, root_dag_id, now)
        route_row = _route_row(conn, root_dag_id, route)
        if route_row is None:
            fail("route_not_found", f"route {route} is not registered", route=route)
        active = conn.execute("SELECT COUNT(*) FROM swarm_route_slots WHERE root_dag_id=? AND route=? AND status='active'", (root_dag_id, route)).fetchone()[0]
        if active >= route_row["max_in_flight"]:
            fail("route_cap_exceeded", f"route {route} is at its in-flight cap", route=route, max_in_flight=route_row["max_in_flight"], active=active)
        slot_id = "slot-" + uuid.uuid4().hex
        replica = assign_replica(attempt_id, route, route_row["replicas"])
        expires_at_ms = now + int(ttl_s * 1000)
        conn.execute(
            "INSERT INTO swarm_route_slots(slot_id, root_dag_id, route, attempt_id, replica, status, acquired_at_ms, expires_at_ms) "
            "VALUES (?,?,?,?,?,'active',?,?)",
            (slot_id, root_dag_id, route, attempt_id, replica, now, expires_at_ms),
        )
        intents.append_receipt(conn, root_dag_id, f"route:{slot_id}", {"event": "route_slot_acquired", "slot_id": slot_id, "route": route, "attempt_id": attempt_id, "replica": replica})
        return {"slot_id": slot_id, "route": route, "attempt_id": attempt_id, "replica": replica, "acquired_at_ms": now, "expires_at_ms": expires_at_ms, "active": 1}


def release_slot(conn, root_dag_id, *, slot_id, attempt_id=None, at_ms=None):
    _require_str(root_dag_id, "root_dag_id")
    _require_str(slot_id, "slot_id")
    if attempt_id is not None:
        _require_str(attempt_id, "attempt_id")
    if at_ms is not None:
        _require_int(at_ms, "at_ms", 0)
    with write_tx(conn):
        now = at_ms if at_ms is not None else now_ms(conn)
        row = conn.execute("SELECT * FROM swarm_route_slots WHERE root_dag_id=? AND slot_id=?", (root_dag_id, slot_id)).fetchone()
        if row is None:
            fail("slot_not_found", f"slot {slot_id} does not exist", slot_id=slot_id)
        if attempt_id is not None and row["attempt_id"] != attempt_id:
            fail("slot_owner_mismatch", f"slot {slot_id} belongs to another attempt", slot_id=slot_id, attempt_id=attempt_id)
        result = {"slot_id": slot_id, "route": row["route"], "attempt_id": row["attempt_id"], "replica": row["replica"], "status": "released"}
        if row["status"] == "released":
            return {**result, "released_at_ms": row["released_at_ms"], "replayed": True}
        conn.execute("UPDATE swarm_route_slots SET status='released', released_at_ms=? WHERE root_dag_id=? AND slot_id=?", (now, root_dag_id, slot_id))
        intents.append_receipt(conn, root_dag_id, f"route:{slot_id}:released", {"event": "route_slot_released", "slot_id": slot_id, "route": row["route"], "attempt_id": row["attempt_id"], "replica": row["replica"], "released_at_ms": now})
        return {**result, "released_at_ms": now, "replayed": False}


def select_route(conn, root_dag_id, *, role, attempt_id, role_routes, allowed_models=None, ttl_s=60, at_ms=None):
    _require_str(root_dag_id, "root_dag_id")
    _require_str(role, "role")
    _require_str(attempt_id, "attempt_id")
    if not isinstance(role_routes, dict):
        fail("validation_error", "role_routes must be a mapping", field="role_routes")
    if allowed_models is not None and not isinstance(allowed_models, dict):
        fail("validation_error", "allowed_models must be a mapping of role to model list", field="allowed_models")
    candidates = role_routes.get(role)
    if not isinstance(candidates, (list, tuple)) or not candidates:
        fail("no_route_for_role", f"role {role} has no configured routes", role=role)
    full = []
    for route in candidates:
        _require_str(route, "route")
        route_row = _route_row(conn, root_dag_id, route)
        if route_row is None:
            fail("route_not_found", f"route {route} is not registered", route=route)
        check_model_allowed(role, route_row["model"], allowed_models)
        try:
            slot = acquire_slot(conn, root_dag_id, route=route, attempt_id=attempt_id, ttl_s=ttl_s, at_ms=at_ms)
        except DagError as exc:
            if exc.code != "route_cap_exceeded":
                raise
            full.append({"route": route, "max_in_flight": exc.details.get("max_in_flight"), "active": exc.details.get("active")})
            continue
        return {**slot, "role": role, "model": route_row["model"]}
    fail("route_cap_exceeded", f"every route for role {role} is at its in-flight cap", role=role, routes=full)


def route_status(conn, root_dag_id, *, at_ms=None):
    _require_str(root_dag_id, "root_dag_id")
    if at_ms is not None:
        _require_int(at_ms, "at_ms", 0)
    now = at_ms if at_ms is not None else now_ms(conn)
    with write_tx(conn):
        _sweep_expired(conn, root_dag_id, now)
    routes, total_active, total_available = [], 0, 0
    for route_row in conn.execute("SELECT * FROM swarm_routes WHERE root_dag_id=? ORDER BY route", (root_dag_id,)):
        slots = [dict(r) for r in conn.execute(
            "SELECT slot_id, attempt_id, replica, acquired_at_ms, expires_at_ms FROM swarm_route_slots "
            "WHERE root_dag_id=? AND route=? AND status='active' ORDER BY acquired_at_ms, slot_id",
            (root_dag_id, route_row["route"]),
        )]
        active = len(slots)
        available = max(0, route_row["max_in_flight"] - active)
        total_active += active
        total_available += available
        routes.append({
            "route": route_row["route"], "model": route_row["model"], "provider": route_row["provider"],
            "cost_per_1k_tokens_usd": route_row["cost_per_1k_tokens_usd"],
            "max_in_flight": route_row["max_in_flight"], "replicas": route_row["replicas"],
            "active": active, "available": available, "active_slots": slots,
        })
    return {"root_dag_id": root_dag_id, "at_ms": now, "routes": routes, "total_active": total_active, "total_available": total_available}
