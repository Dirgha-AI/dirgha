import importlib.util
import json
import re
from html import escape
from html.parser import HTMLParser
from pathlib import Path

import pytest


PLUGIN_DIR = Path(__file__).resolve().parents[1]
SPEC = importlib.util.spec_from_file_location(
    "mujoco_eval_sidecar", PLUGIN_DIR / "mujoco_eval_sidecar.py"
)
assert SPEC is not None and SPEC.loader is not None
sidecar = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(sidecar)


HOSTILE_ROBOT_ID = "robot</script><img src=x onerror=alert('robot')> & \u2028\u2029"
HOSTILE_MJCF_BASENAME = '</script><img src=x onerror=alert("mjcf")> & \u2028\u2029.xml'


class ReplayParser(HTMLParser):
    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.elements = []

    def handle_starttag(self, tag, attrs):
        self.elements.append((tag, dict(attrs)))


def episode_records():
    return [
        {
            "episode": 0,
            "seed": 1000,
            "succeeded": True,
            "failure_mode": "NONE",
            "peak_velocity_rad_s": 1.25,
            "final_distance_m": 0.01,
            "frames": [
                {
                    "step": 0,
                    "q1": 0.1,
                    "q2": -0.2,
                    "eef_x": 0.3,
                    "eef_y": 0.4,
                    "vel_mag": 1.25,
                }
            ],
        }
    ]


def write_replay(tmp_path, resolved_id):
    records = episode_records()
    replay_path = tmp_path / "replay.html"
    sidecar.write_interactive_canvas_replay_html(
        str(replay_path),
        resolved_id,
        episodes=len(records),
        successes=1,
        ci_low=0.0,
        ci_high=1.0,
        max_vel_observed=1.25,
        safety_limit_rad_s=4.0,
        episode_records=records,
    )
    return replay_path.read_text(encoding="utf-8"), records


def assert_safe_replay(document, resolved_id, records):
    parser = ReplayParser()
    parser.feed(document)
    parser.close()

    tags = [tag for tag, _ in parser.elements]
    assert tags.count("script") == 1
    assert "img" not in tags
    assert not any(name.lower().startswith("on") for _, attrs in parser.elements for name in attrs)
    assert document.lower().count("<script") == 1
    assert document.lower().count("</script>") == 1
    assert "</script><img" not in document.lower()
    assert document.count(escape(resolved_id, quote=True)) == 2

    payload_match = re.search(r"^\s*const DATA = (.+);$", document, re.MULTILINE)
    assert payload_match is not None
    serialized_payload = payload_match.group(1)
    assert json.loads(serialized_payload) == {
        "robot_id": resolved_id,
        "mujoco_version": sidecar.mujoco.__version__,
        "safety_limit_rad_s": 4.0,
        "episodes": records,
    }
    for character in "&<>\u2028\u2029":
        assert character not in serialized_payload
    for escaped_character in (r"\u0026", r"\u003c", r"\u003e", r"\u2028", r"\u2029"):
        assert escaped_character in serialized_payload

    csp_values = [
        attrs["content"]
        for tag, attrs in parser.elements
        if tag == "meta" and attrs.get("http-equiv", "").lower() == "content-security-policy"
    ]
    assert len(csp_values) == 1
    directives = {}
    for directive in csp_values[0].split(";"):
        name, _, value = directive.strip().partition(" ")
        directives[name] = value.strip()
    assert directives["default-src"] == "'none'"
    assert directives["script-src-attr"] == "'none'"
    assert directives["style-src"] == "'unsafe-inline'"
    for name in ("connect-src", "font-src", "object-src", "base-uri", "form-action"):
        assert directives[name] == "'none'"
    script_attrs = next(attrs for tag, attrs in parser.elements if tag == "script")
    assert script_attrs["nonce"]
    assert directives["script-src"] == f"'nonce-{script_attrs['nonce']}'"

    for element_id in ("arm-canvas", "vel-canvas", "play-btn", "frame-slider", "ep-buttons"):
        assert f'id="{element_id}"' in document


@pytest.mark.parametrize(
    "resolved_id",
    [
        pytest.param(HOSTILE_ROBOT_ID, id="hostile-robot-id"),
        pytest.param(HOSTILE_MJCF_BASENAME, id="hostile-mjcf-basename"),
    ],
)
def test_replay_escapes_hostile_model_identifiers(tmp_path, resolved_id):
    document, records = write_replay(tmp_path, resolved_id)
    assert_safe_replay(document, resolved_id, records)


def test_script_safe_json_round_trips_nested_hostile_values():
    value = {"</script>": ["&<>", "\u2028", "\u2029", '"\\']}
    serialized = sidecar._script_safe_json(value)
    assert json.loads(serialized) == value
    assert all(character not in serialized for character in "&<>\u2028\u2029")


def test_run_suite_preserves_hostile_inline_robot_id(tmp_path, monkeypatch, capsys):
    monkeypatch.chdir(tmp_path)
    replay_path = tmp_path / "data" / "replays" / "replay.html"
    sidecar.run_suite(
        robot_id=HOSTILE_ROBOT_ID,
        episodes=1,
        steps_per_episode=1,
        mjcf_xml=sidecar.BUILTIN_MODELS["dirgha_2dof_reacher"],
        replay_html_path=str(replay_path),
    )

    result = json.loads(capsys.readouterr().out)
    assert result["ok"] is True
    assert result["robot_id"] == HOSTILE_ROBOT_ID
    document = replay_path.read_text(encoding="utf-8")
    payload_match = re.search(r"^\s*const DATA = (.+);$", document, re.MULTILINE)
    assert payload_match is not None
    records = json.loads(payload_match.group(1))["episodes"]
    assert records
    assert_safe_replay(document, HOSTILE_ROBOT_ID, records)

ACCEPTANCE_ROBOTS = ["dirgha_2dof_reacher", "so101_6dof_arm"]


@pytest.mark.parametrize("robot_id", ACCEPTANCE_ROBOTS)
def test_acceptance_labels_match_applied_perturbations(robot_id):
    specs = sidecar.sat_scenario_specs()
    assert len(specs) == sidecar.SAT_EXPECTED_SCENARIOS == 20
    xml = sidecar.sat_model_xml(robot_id)
    for spec in specs:
        model, data, eef_id, applied, _ = sidecar.apply_sat_perturbations(xml, spec)
        problems = sidecar.sat_label_problems([dict(spec, applied=applied)])
        assert problems == [], f"{spec['scenario_id']}: {problems}"


def test_label_consistency_rejects_a_future_scenario_with_a_wrong_label():
    specs = sidecar.sat_scenario_specs()
    xml = sidecar.sat_model_xml("dirgha_2dof_reacher")

    claims_payload_but_applies_nothing = dict(
        specs[0],
        scenario_id="SAT-21",
        label="PAYLOAD_MASS_PLUS_30PCT",
        description="+30% payload mass at max reach",
        perturbations={},
    )
    _, _, _, applied, _ = sidecar.apply_sat_perturbations(xml, claims_payload_but_applies_nothing)
    problems = sidecar.sat_label_problems([dict(claims_payload_but_applies_nothing, applied=applied)])
    assert any("requires payload_mass_scale" in problem for problem in problems)

    applies_payload_under_nominal_label = dict(
        specs[0],
        scenario_id="SAT-22",
        label="NOMINAL_PRECISION",
        description="Nominal reach, no perturbation",
        perturbations={"payload_mass_scale": 1.3},
    )
    _, _, _, applied, _ = sidecar.apply_sat_perturbations(xml, applies_payload_under_nominal_label)
    problems = sidecar.sat_label_problems([dict(applies_payload_under_nominal_label, applied=applied)])
    assert any("promises no perturbation" in problem for problem in problems)

    description_claims_a_different_sigma = dict(specs[8], scenario_id="SAT-23", description="Encoder Gaussian noise sigma=0.050 rad")
    _, _, _, applied, _ = sidecar.apply_sat_perturbations(xml, description_claims_a_different_sigma)
    problems = sidecar.sat_label_problems([dict(description_claims_a_different_sigma, applied=applied)])
    assert any("description claims encoder_noise_sigma_rad=0.05" in problem for problem in problems)

    unknown_label = dict(specs[0], scenario_id="SAT-24", label="TORQUE_RIPPLE", description="Torque ripple")
    problems = sidecar.sat_label_problems([dict(unknown_label, applied={})])
    assert any("no declared perturbation requirement" in problem for problem in problems)


def test_seed_variation_is_reported_outside_the_gate():
    results = [
        {"scenario_id": spec["scenario_id"], "severity": spec["severity"], "passed": True}
        for spec in sidecar.sat_scenario_specs()
    ]
    gate = sidecar.sat_gate(results)
    assert gate["gate_verdict"] == "PASS_GO_LIVE_APPROVED"
    assert gate["gating_scenarios"] == 14
    assert gate["signal_scenarios"] == 6
    assert gate["seed_variation"] == {"scenarios": 6, "passed": 6, "verdict": "STABLE_ACROSS_SEEDS"}

    results[12]["passed"] = False
    gate = sidecar.sat_gate(results)
    assert gate["gate_verdict"] == "PASS_GO_LIVE_APPROVED"
    assert gate["signal_failures"] == 1
    assert gate["seed_variation"] == {"scenarios": 6, "passed": 5, "verdict": "SEED_SENSITIVE"}

    results[0]["passed"] = False
    gate = sidecar.sat_gate(results)
    assert gate["gate_verdict"] == "BLOCKED_CRITICAL_FAILURE"
    assert gate["critical_failures"] == 1


def test_acceptance_matrix_reports_twenty_scenarios_with_applied_perturbations(capsys):
    sidecar.run_acceptance_matrix(robot_id="dirgha_2dof_reacher", site_name="Test_Cell_01", safety_limit_rad_s=4.0)
    result = json.loads(capsys.readouterr().out)
    assert result["total_scenarios"] == 20
    assert len(result["scenarios"]) == 20
    assert result["gating_scenarios"] == 14
    assert result["signal_scenarios"] == 6
    assert result["gating_scenarios"] + result["signal_scenarios"] == result["total_scenarios"]
    by_id = {scenario["scenario_id"]: scenario for scenario in result["scenarios"]}
    assert by_id["SAT-01"]["applied_perturbations"] == ["none"]
    assert by_id["SAT-05"]["applied_perturbations"] == ["payload_mass_scale=1.3"]
    assert by_id["SAT-07"]["applied_perturbations"] == ["payload_com_offset_m=0.03", "payload_mass_scale=1.3"]
    assert by_id["SAT-09"]["applied_perturbations"] == ["encoder_noise_sigma_rad=0.015"]
    assert by_id["SAT-17"]["applied_perturbations"] == ["torque_limit_fraction=0.85"]
    assert by_id["SAT-18"]["applied_perturbations"] == ["payload_mass_scale=1.15", "torque_limit_fraction=0.85"]
    assert by_id["SAT-13"]["severity"] == "SIGNAL"
    assert by_id["SAT-13"]["applied_perturbations"] == ["start_pose_seed=2012"]
    assert all(scenario["applied_perturbations"] for scenario in result["scenarios"])
    assert result["seed_variation"]["scenarios"] == 6
