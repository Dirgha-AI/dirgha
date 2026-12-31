import copy, sys
from pathlib import Path

import pytest
import yaml

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "src"))

from dag_ctl import swarm_yaml
from dag_ctl.db import DagError

FIXTURE = ROOT / "fixtures" / "swarm-v0.example.yaml"


@pytest.fixture
def doc():
    return yaml.safe_load(FIXTURE.read_text(encoding="utf-8"))


def test_fixture_parses_and_normalises():
    team = swarm_yaml.load_swarm_yaml(FIXTURE)
    assert team["schema"] == "dirgha.swarm-yaml/v0" and team["name"] == "fix-queue-team"
    assert team["budget"] == {"max_tokens": 2000000, "max_cost_usd": 5.0, "max_minutes": 20.0, "max_in_flight": 3}
    fixer, reviewer, lead = team["agents"]
    assert [a["name"] for a in team["agents"]] == ["fixer", "reviewer", "lead"]
    assert fixer["prompt_name"] == "fixer" and fixer["prompt"].startswith("Take the next open row")
    assert fixer["budget"] == {"max_tokens": 500000, "max_cost_usd": 1.0}
    assert reviewer["budget"] == {"max_tokens": 0, "max_cost_usd": 0.0}
    assert fixer["write_paths"] == ["src/**", "packages/**", "tests/**"]
    assert reviewer["write_paths"] == team["policies"]["write_paths"] == ["src/**", "tests/**"]
    assert lead["can_send_to"] == ["*"] and team["policies"]["default_send"] == "deny"
    assert "changelog/**" in team["policies"]["deny_paths"]


def test_defaults_are_filled():
    team = swarm_yaml.parse_swarm_yaml(yaml.safe_dump({
        "schema": "dirgha.swarm-yaml/v0", "name": "min-team",
        "agents": [{"name": "solo", "role": "maker", "model": "m1", "prompt": "Do the unit."}]}))
    assert team["budget"] == {"max_tokens": 2000000, "max_cost_usd": 0.0, "max_minutes": 20.0, "max_in_flight": 1}
    solo = team["agents"][0]
    assert team["prompts"] == {} and solo["prompt"] == "Do the unit." and solo["prompt_name"] is None
    assert solo["can_send_to"] == [] and solo["write_paths"] == []
    assert team["policies"] == {"default_send": "deny", "write_paths": [], "deny_paths": swarm_yaml.DEFAULT_DENY_PATHS}


def test_load_errors(tmp_path):
    with pytest.raises(DagError) as exc:
        swarm_yaml.load_swarm_yaml(tmp_path / "missing.yaml")
    assert exc.value.code == "file_not_found"
    bad = tmp_path / "bad.yaml"
    bad.write_text("schema: [unclosed\n", encoding="utf-8")
    with pytest.raises(DagError) as exc:
        swarm_yaml.load_swarm_yaml(bad)
    assert exc.value.code == "invalid_yaml"
    with pytest.raises(DagError) as exc:
        swarm_yaml.validate_swarm_yaml(["not", "a", "mapping"])
    assert exc.value.code == "validation_error" and exc.value.details["errors"][0]["path"] == "$"


@pytest.mark.parametrize("mutate, fragment", [
    (lambda d: d["agents"].append(copy.deepcopy(d["agents"][0])), "agents[3].name"),
    (lambda d: d["agents"][0]["can_send_to"].append("ghost"), "agents[0].can_send_to"),
    (lambda d: d["agents"][0]["can_send_to"].append("fixer"), "agents[0].can_send_to"),
    (lambda d: d["agents"][0]["budget"].update(max_tokens=3000000), "agents[0].budget.max_tokens"),
    (lambda d: d["agents"][0]["write_paths"].append("/etc/passwd"), "agents[0].write_paths[3]"),
    (lambda d: d["policies"]["deny_paths"].append("a/../b"), "policies.deny_paths[5]"),
    (lambda d: d["prompts"].update(reviewer="   "), "agents[1].prompt"),
    (lambda d: d.update(schema="dirgha.swarm/v1"), "schema"),
    (lambda d: d["agents"][0].update(unknown_field=1), "agents[0]"),
])
def test_validation_rejections(doc, mutate, fragment):
    mutate(doc)
    with pytest.raises(DagError) as exc:
        swarm_yaml.validate_swarm_yaml(doc)
    assert exc.value.code == "validation_error"
    paths = [e["path"] for e in exc.value.details["errors"]]
    assert any(fragment in path for path in paths), paths
