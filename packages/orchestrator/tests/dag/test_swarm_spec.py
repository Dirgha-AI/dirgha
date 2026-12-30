import argparse, copy, json, sys, types
from pathlib import Path

import pytest
import yaml

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "src"))

from dag_ctl import cli, cmd_swarm, swarm_spec
from dag_ctl.db import DagError

FIXTURE = ROOT / "fixtures" / "swarm-spec-v1.example.yaml"


@pytest.fixture
def doc():
    return yaml.safe_load(FIXTURE.read_text(encoding="utf-8"))


def minimal():
    return {"schema": "dirgha.swarm/v1", "id": "min-swarm",
            "comms": {"roles": {"worker": {"can_send_to": [], "max_sends": 1}}},
            "routes": {"models": {"r1": {"model": "m1"}}, "role_routes": {"worker": ["r1"]}},
            "nodes": [{"id": "a", "title": "a", "role": "worker", "scope": ["out/a.txt"]}]}


def run_cli(capsys, *argv):
    code = cli.main(list(argv))
    return code, json.loads(capsys.readouterr().out)


def test_fixture_validates_and_plans():
    spec = swarm_spec.validate_spec(swarm_spec.load_spec(FIXTURE))
    assert spec["schema"] == "dirgha.swarm/v1" and spec["id"] == "swarm-demo" and spec["root_dag_id"] == "root-demo"
    assert spec["nodes"][0]["route"] == "local-fast"
    assert spec["nodes"][0]["stop_rules"] == {"max_attempts": 3, "max_review_rounds": 2}
    assert spec["gates"]["edit"]["secrets"] is True and spec["gates"]["red_green"] is None
    plan = swarm_spec.plan_spec(swarm_spec.load_spec(FIXTURE))
    assert plan["schema"] == "dirgha.swarm-plan/v1" and plan["within_budget"] is True and plan["node_count"] == 3
    assert plan["waves"] == [["n01"], ["n02"], ["n03"]]
    assert [n["wave"] for n in plan["nodes"]] == [0, 1, 2]
    assert plan["expected_calls"] == 4 and plan["expected_tokens"] == 2500 and plan["cost_ceiling_usd"] == 0.0
    assert plan["route_caps"]["local-fast"] == {"max_in_flight": 2, "replicas": 2, "model": "local-echo", "wave_demand": 1}
    assert plan["route_caps"]["local-review"] == {"max_in_flight": 1, "replicas": 1, "model": "local-review", "wave_demand": 1}
    assert plan["comms_ceiling"] == {"max_sends_total": 75, "max_reads_total": 300}
    assert plan["concurrency"] == 1 and plan["spec_sha256"] == swarm_spec.spec_sha256(spec)
    assert len(plan["spec_sha256"]) == 71 and plan["budget"] == spec["budget"]


def test_defaults_are_filled():
    spec = swarm_spec.validate_spec(minimal())
    assert spec["root_dag_id"] == "min-swarm" and spec["adapter"] == "local"
    assert spec["budget"] == {"max_tokens": 100000, "max_cost_usd": 0.0, "max_calls": 1, "max_messages": 1000, "max_in_flight": 1}
    assert spec["comms"]["default"] == "deny"
    assert spec["comms"]["roles"]["worker"] == {"can_send_to": [], "max_sends": 1, "max_recipients": 1, "max_chars": 2000, "max_reads": 100}
    assert spec["routes"]["models"]["r1"] == {"provider": "local", "model": "m1", "cost_per_1k_tokens_usd": 0.0, "max_in_flight": 1, "replicas": 1}
    assert spec["routes"]["allowed_models"] == {}
    node = spec["nodes"][0]
    assert node["route"] == "r1" and node["action"] is None and node["notify"] is None
    assert node["expected_calls"] == 1 and node["expected_tokens"] == 0
    assert node["stop_rules"] == {"max_attempts": 3, "max_review_rounds": 2}
    assert spec["gates"] == {
        "edit": {"deny_paths": swarm_spec.DEFAULT_DENY_PATHS, "max_bytes": 1048576, "secrets": True},
        "red_green": None, "review": {"family_disjoint": True, "max_review_rounds": 2}}
    assert swarm_spec.node_route(spec, {"role": "worker", "route": None}) == "r1"
    assert swarm_spec.node_route(spec, {"role": "worker", "route": "r1"}) == "r1"
    assert swarm_spec.node_scope(spec, node) == ["out/a.txt"]


def test_load_spec_errors(tmp_path):
    with pytest.raises(DagError) as exc:
        swarm_spec.load_spec(tmp_path / "missing.yaml")
    assert exc.value.code == "file_not_found"
    bad = tmp_path / "bad.yaml"
    bad.write_text("schema: [unclosed\n", encoding="utf-8")
    with pytest.raises(DagError) as exc:
        swarm_spec.load_spec(bad)
    assert exc.value.code == "invalid_yaml"


def test_non_mapping_document_is_rejected():
    with pytest.raises(DagError) as exc:
        swarm_spec.validate_spec(["not", "a", "spec"])
    assert exc.value.code == "validation_error" and exc.value.details["errors"][0]["path"] == "$"


@pytest.mark.parametrize("mutate, fragment", [
    (lambda d: d.update(schema="dirgha.swarm/v2"), "schema"),
    (lambda d: d.update(id="Bad_ID"), "id"),
    (lambda d: d.update(root_dag_id="-bad"), "root_dag_id"),
    (lambda d: d.update(adapter="cloud"), "adapter"),
    (lambda d: d["budget"].update(max_tokens=-1), "budget"),
    (lambda d: d["budget"].update(max_calls=0), "budget"),
    (lambda d: d["budget"].update(max_in_flight=0), "budget"),
    (lambda d: d["budget"].update(max_cost_usd="free"), "budget"),
    (lambda d: d["comms"].update(roles={}), "comms"),
    (lambda d: d["comms"]["roles"]["maker"].update(can_send_to=["maker"]), "can_send_to"),
    (lambda d: d["comms"]["roles"]["maker"].update(can_send_to=["ghost"]), "can_send_to"),
    (lambda d: d["comms"]["roles"]["maker"].update(max_sends=-1), "max_sends"),
    (lambda d: d["routes"].update(models={}), "routes"),
    (lambda d: d["routes"]["role_routes"].pop("maker"), "role_routes"),
    (lambda d: d["routes"]["role_routes"].update(maker=[]), "role_routes"),
    (lambda d: d["routes"]["role_routes"].update(maker=["ghost"]), "role_routes"),
    (lambda d: d.update(nodes=[]), "nodes"),
    (lambda d: d["nodes"].append(dict(d["nodes"][0])), "id"),
    (lambda d: d["nodes"][0].update(role="ghost"), "role"),
    (lambda d: d["nodes"][1].update(depends_on=["ghost"]), "depends_on"),
    (lambda d: d["nodes"][1].update(depends_on=["n02"]), "depends_on"),
    (lambda d: d["nodes"][0].update(depends_on=["n03"]), "nodes"),
    (lambda d: d["nodes"][0].update(scope=[]), "scope"),
    (lambda d: d["nodes"][0].update(scope=["../out.txt"]), "scope"),
    (lambda d: d["nodes"][0].update(scope=["/abs/out.txt"]), "scope"),
    (lambda d: d["nodes"][0].update(scope=["out/\x00x"]), "scope"),
    (lambda d: d["nodes"][0].update(action={"kind": "write", "path": "elsewhere/x.txt", "content": "x"}), "action"),
    (lambda d: d["nodes"][0].update(action={"kind": "write", "path": "../out/n01.txt", "content": "x"}), "action"),
    (lambda d: d["nodes"][0].update(action={"kind": "exec", "argv": []}), "action"),
    (lambda d: d["nodes"][0].update(action={"kind": "exec", "argv": ["true"], "timeout_s": 0}), "action"),
    (lambda d: d["nodes"][0].update(action={"kind": "sleep", "seconds": 0}), "action"),
    (lambda d: d["nodes"][0].update(action={"kind": "teleport"}), "action"),
    (lambda d: d["nodes"][0].update(notify={"to": "ghost", "body": "x"}), "notify"),
    (lambda d: d["nodes"][0].update(stop_rules={"max_attempts": 11}), "stop_rules"),
    (lambda d: d["nodes"][0].update(stop_rules={"max_attempts": 0}), "stop_rules"),
    (lambda d: d["nodes"][0].update(stop_rules={"max_review_rounds": 11}), "stop_rules"),
    (lambda d: d["nodes"][0].update(route="ghost"), "route"),
    (lambda d: d["nodes"][0].update(route="local-review"), "route"),
    (lambda d: d["nodes"][0].update(title=123), "title"),
    (lambda d: d["nodes"][0].update(bogus=1), "nodes"),
])
def test_validation_rejections(doc, mutate, fragment):
    mutate(doc)
    with pytest.raises(DagError) as exc:
        swarm_spec.validate_spec(doc)
    assert exc.value.code == "validation_error"
    paths = [e["path"] for e in exc.value.details["errors"]]
    assert any(fragment in path for path in paths), paths


def test_route_allowed_when_role_has_no_allowlist(doc):
    doc["routes"].pop("allowed_models")
    doc["nodes"][0]["route"] = "local-review"
    spec = swarm_spec.validate_spec(doc)
    assert spec["nodes"][0]["route"] == "local-review"


def test_exec_action_gets_default_timeout():
    doc = minimal()
    doc["nodes"][0]["action"] = {"kind": "exec", "argv": ["true"]}
    doc["nodes"][0]["scope"] = ["out/**"]
    spec = swarm_spec.validate_spec(doc)
    assert spec["nodes"][0]["action"] == {"kind": "exec", "argv": ["true"], "timeout_s": 60}


def test_spec_sha256_stable_and_sensitive(doc):
    spec = swarm_spec.validate_spec(doc)
    first = swarm_spec.spec_sha256(spec)
    assert first == swarm_spec.spec_sha256(spec) and first.startswith("sha256:") and len(first) == 71
    doc["nodes"][0]["title"] = "different"
    assert swarm_spec.spec_sha256(swarm_spec.validate_spec(doc)) != first


def test_plan_budget_exceeded_max_calls(doc):
    doc["budget"]["max_calls"] = 3
    with pytest.raises(DagError) as exc:
        swarm_spec.plan_spec(doc)
    assert exc.value.code == "budget_exceeded" and exc.value.details == {"metric": "max_calls", "required": 4, "budget": 3}


def test_plan_budget_exceeded_max_tokens(doc):
    doc["budget"]["max_tokens"] = 2000
    with pytest.raises(DagError) as exc:
        swarm_spec.plan_spec(doc)
    assert exc.value.code == "budget_exceeded" and exc.value.details["metric"] == "max_tokens"
    assert exc.value.details["required"] == 2500 and exc.value.details["budget"] == 2000


def test_plan_budget_exceeded_max_cost(doc):
    doc["routes"]["models"]["local-fast"]["cost_per_1k_tokens_usd"] = 2.0
    doc["budget"]["max_cost_usd"] = 1.0
    with pytest.raises(DagError) as exc:
        swarm_spec.plan_spec(doc)
    assert exc.value.code == "budget_exceeded" and exc.value.details["metric"] == "max_cost_usd"
    assert exc.value.details["required"] == 4.0 and exc.value.details["budget"] == 1.0


def test_plan_budget_exceeded_max_messages(doc):
    doc["budget"]["max_messages"] = 74
    with pytest.raises(DagError) as exc:
        swarm_spec.plan_spec(doc)
    assert exc.value.code == "budget_exceeded" and exc.value.details["metric"] == "max_messages"
    assert exc.value.details["required"] == 75 and exc.value.details["budget"] == 74


def test_cli_validate_and_plan(capsys, tmp_path):
    base = ["--state-dir", str(tmp_path), "--json", "swarm"]
    code, payload = run_cli(capsys, *base, "validate", str(FIXTURE))
    assert code == 0 and payload["ok"] is True
    result = payload["result"]
    assert result["valid"] is True and result["schema"] == "dirgha.swarm/v1" and result["id"] == "swarm-demo"
    assert result["root_dag_id"] == "root-demo" and result["node_count"] == 3 and len(result["spec_sha256"]) == 71
    code, payload = run_cli(capsys, *base, "plan", str(FIXTURE))
    assert code == 0 and payload["ok"] is True
    assert payload["result"]["schema"] == "dirgha.swarm-plan/v1"
    assert payload["result"]["waves"] == [["n01"], ["n02"], ["n03"]] and payload["result"]["within_budget"] is True


def test_cli_errors(capsys, tmp_path):
    base = ["--state-dir", str(tmp_path), "--json", "swarm"]
    code, payload = run_cli(capsys, *base, "validate", str(tmp_path / "missing.yaml"))
    assert code == 1 and payload["ok"] is False and payload["error"]["code"] == "file_not_found"
    bad = tmp_path / "bad.yaml"
    bad.write_text(yaml.safe_dump({**minimal(), "adapter": "cloud"}), encoding="utf-8")
    code, payload = run_cli(capsys, *base, "validate", str(bad))
    assert code == 1 and payload["error"]["code"] == "validation_error" and payload["error"]["details"]["errors"]
    over = tmp_path / "over.yaml"
    d = minimal()
    d["nodes"][0]["expected_calls"] = 5
    d["budget"] = {"max_calls": 4}
    over.write_text(yaml.safe_dump(d), encoding="utf-8")
    code, payload = run_cli(capsys, *base, "plan", str(over))
    assert code == 1 and payload["error"]["code"] == "budget_exceeded"
    assert payload["error"]["details"]["metric"] == "max_calls"


def test_cmd_swarm_discovers_sibling_modules(monkeypatch):
    called = []
    fake = types.ModuleType("dag_ctl.swarm_cmd_fake")
    fake.register = lambda sub: (called.append(True), sub.add_parser("fake").set_defaults(handler=lambda a: {}))
    monkeypatch.setitem(sys.modules, "dag_ctl.swarm_cmd_fake", fake)
    info = types.SimpleNamespace(name="swarm_cmd_fake")
    monkeypatch.setattr(cmd_swarm.pkgutil, "iter_modules", lambda paths=None: iter([info]))
    parser = argparse.ArgumentParser()
    subs = parser.add_subparsers(dest="command")
    cmd_swarm.register(subs)
    assert called == [True]
    assert parser.parse_args(["swarm", "fake"]).swarm_command == "fake"
