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
