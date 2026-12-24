"""Tests for the shared policy-decision contract and advisory lokahi-gate.

Covers the frozen parity corpus (``fixtures/policy-decision/parity-v1.json``)
against the Python permission engine, the committed Python and Rust evidence
artifacts, the contract parser, and the advisory flag (off by default, never
changes the Python decision, falls back on any failure).
"""

from __future__ import annotations

import hashlib
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from app_server._upstream.core.domain.execution_security import ApprovalPolicy
from app_server._upstream.core.harness.permissions import (
    PermissionDecision,
    PermissionEngine,
    PermissionMode,
    PermissionRule,
    evaluated_command,
)
from app_server._upstream.core.harness.policy import build_permission_engine
from app_server.policy_decision import (
    POLICY_DECISION_REQUEST_SCHEMA,
    POLICY_DECISION_SCHEMA,
    PYTHON_ENGINE_NAME,
    RUST_POLICY_DECISION_FLAG,
    PolicyDecision,
    advisory_enabled,
    attach_advisory,
    parse_request,
    python_decision_for_request,
)

REPO_ROOT = Path(__file__).resolve().parent.parent
CORPUS_PATH = "fixtures/policy-decision/parity-v1.json"
PYTHON_EVIDENCE_PATH = "docs/validation/evidence/policy-decision-parity-python.json"
RUST_EVIDENCE_PATH = "docs/validation/evidence/policy-decision-parity-rust.json"

CORPUS_SCHEMA = "dirgha.policy-decision-parity.corpus/v1"
PYTHON_EVIDENCE_SCHEMA = "dirgha.policy-decision-parity.python-evidence/v1"
RUST_EVIDENCE_SCHEMA = "dirgha.policy-decision-parity.rust-evidence/v1"

UPDATE_ENV = "UPDATE_POLICY_DECISION_PARITY_PYTHON"

_HERMETIC_ENV = {
    "DEEPCODE_PERMISSION_MODE": "",
    "DEEPCODE_SANDBOX": "",
    "DEEPCODE_EXEC_POLICY": "",
    "DEEPCODE_RISK_EVALUATOR": "",
    "DEEPCODE_HOME": "",
    "DIRGHA_RUST_POLICY_DECISION": "",
}

_STUB_SCRIPT = """\
import os
import sys

request = sys.stdin.read()
capture = os.environ.get("POLICY_STUB_CAPTURE")
if capture:
    with open(capture, "w", encoding="utf-8") as handle:
        handle.write(request)
response = os.environ.get("POLICY_STUB_RESPONSE", "")
if response:
    sys.stdout.write(response)
sys.exit(int(os.environ.get("POLICY_STUB_EXIT", "0")))
"""


def _write_stub(directory: Path) -> Path:
    """Write a stand-in ``dirgha-hostd`` that records stdin and prints a response."""

    script = directory / "stub.py"
    script.write_text(_STUB_SCRIPT, encoding="utf-8")
    if os.name == "nt":
        launcher = directory / "dirgha-hostd.cmd"
        launcher.write_text(f'@"{sys.executable}" "{script}" %*\r\n', encoding="utf-8")
    else:
        launcher = directory / "dirgha-hostd"
        launcher.write_text(
            f'#!/bin/sh\nexec "{sys.executable}" "{script}" "$@"\n', encoding="utf-8"
        )
        launcher.chmod(0o755)
    return launcher


def jcs_canonical(value: object) -> str:
    """Minimal RFC 8785 canonical JSON for the corpus value types (no floats)."""

    if value is None:
        return "null"
    if value is True:
        return "true"
    if value is False:
        return "false"
    if isinstance(value, int):
        return str(value)
    if isinstance(value, float):
        raise ValueError("the parity corpus does not use floating-point numbers")
    if isinstance(value, str):
        out = ['"']
        for char in value:
            code = ord(char)
            if char == '"':
                out.append('\\"')
            elif char == "\\":
                out.append("\\\\")
            elif char == "\b":
                out.append("\\b")
            elif char == "\t":
                out.append("\\t")
            elif char == "\n":
                out.append("\\n")
            elif char == "\f":
                out.append("\\f")
            elif char == "\r":
                out.append("\\r")
            elif code < 0x20:
                out.append(f"\\u{code:04x}")
            else:
                out.append(char)
        out.append('"')
        return "".join(out)
    if isinstance(value, list):
        return "[" + ",".join(jcs_canonical(item) for item in value) + "]"
    if isinstance(value, dict):
        items = sorted(value.items(), key=lambda item: item[0].encode("utf-16-be"))
        return (
            "{"
            + ",".join(jcs_canonical(key) + ":" + jcs_canonical(item) for key, item in items)
            + "}"
        )
    raise TypeError(f"unsupported JCS value type: {type(value).__name__}")


def jcs_sha256(value: object) -> str:
    return hashlib.sha256(jcs_canonical(value).encode("utf-8")).hexdigest()


def load_corpus() -> tuple[dict, str]:
    path = REPO_ROOT / CORPUS_PATH
    corpus = json.loads(path.read_text(encoding="utf-8"))
    if corpus.get("schema") != CORPUS_SCHEMA:
        raise AssertionError(f"unexpected corpus schema {corpus.get('schema')!r}")
    return corpus, jcs_sha256(corpus)


def evaluate_corpus(corpus: dict) -> dict[str, PolicyDecision]:
    decisions: dict[str, PolicyDecision] = {}
    for case in corpus["cases"]:
        request = parse_request(case["request"])
        decisions[case["id"]] = python_decision_for_request(request)
    return decisions


def render_python_evidence(
    corpus: dict, corpus_sha256: str, decisions: dict[str, PolicyDecision]
) -> dict:
    by_effect: dict[str, int] = {}
    by_rule: dict[str, int] = {}
    cases = []
    for case in sorted(corpus["cases"], key=lambda item: item["id"]):
        decision = decisions[case["id"]]
        by_effect[decision.effect] = by_effect.get(decision.effect, 0) + 1
        by_rule[decision.rule_id] = by_rule.get(decision.rule_id, 0) + 1
        cases.append(
            {
                "id": case["id"],
                "python": {
                    "effect": decision.effect,
                    "reason": decision.reason,
                    "rule_id": decision.rule_id,
                },
            }
        )
    return {
        "schema": PYTHON_EVIDENCE_SCHEMA,
        "corpus": {
            "path": CORPUS_PATH,
            "schema": corpus["schema"],
            "version": corpus["version"],
            "cases": len(corpus["cases"]),
            "sha256": corpus_sha256,
        },
        "engine": {
            "module": "app_server._upstream.core.harness.permissions",
            "class": "PermissionEngine",
            "adapter": "engine_from_request(request) -> PermissionEngine.evaluate_detailed(tool, arguments)",
        },
        "summary": {
            "cases": len(cases),
            "by_effect": dict(sorted(by_effect.items())),
            "by_rule": dict(sorted(by_rule.items())),
        },
        "cases": cases,
    }


def render_json(payload: dict) -> str:
    return json.dumps(payload, indent=2, ensure_ascii=False) + "\n"


def classify(
    rust_effect: str,
    rust_rule_id: str,
    python_effect: str,
    python_rule_id: str,
) -> tuple[str, str]:
    if python_effect not in {"allow", "ask", "deny"}:
        raise AssertionError(f"unknown Python effect {python_effect!r}")
    if rust_effect == "allow" and python_effect == "allow":
        return "agree_allow", "shared_allow"
    if rust_effect == "deny" and python_effect == "deny":
        return "agree_deny", f"rust_rule:{rust_rule_id}|python_rule:{python_rule_id}"
    if rust_effect == "deny" and python_effect == "allow":
        return "rust_deny_python_allow", f"rust_rule:{rust_rule_id}"
    if rust_effect == "deny" and python_effect == "ask":
        return "rust_deny_python_ask", f"rust_rule:{rust_rule_id}"
    if rust_effect == "allow" and python_effect == "deny":
        return "rust_allow_python_deny", f"python_rule:{python_rule_id}"
    if rust_effect == "allow" and python_effect == "ask":
        return "rust_allow_python_ask", f"python_rule:{python_rule_id}"
    raise AssertionError(
        f"unexpected effect pair: rust={rust_effect!r} python={python_effect!r}"
    )


def scope_allows(scope: str, parity_class: str) -> bool:
    if scope == "shared":
        return parity_class in {"agree_allow", "agree_deny"}
    if scope == "rust":
        return parity_class in {"rust_deny_python_allow", "rust_deny_python_ask"}
    if scope == "python":
        return parity_class in {"rust_allow_python_deny", "rust_allow_python_ask"}
    if scope == "composed":
        return parity_class == "agree_deny"
    return False


class PolicyDecisionContractTest(unittest.TestCase):
    def test_corpus_requests_match_contract(self) -> None:
        corpus, _ = load_corpus()
        self.assertEqual(corpus["schema"], CORPUS_SCHEMA)
        self.assertEqual(corpus["version"], 1)
        self.assertTrue(corpus["note"])
        ids = [case["id"] for case in corpus["cases"]]
        self.assertEqual(len(ids), len(set(ids)), "case ids must be unique")
        for case in corpus["cases"]:
            self.assertIn(case["scope"], {"shared", "rust", "python", "composed"}, case["id"])
            self.assertTrue(case["group"], case["id"])
            self.assertTrue(case["notes"], case["id"])
            request = parse_request(case["request"])
            self.assertEqual(
                request.target,
                evaluated_command(request.tool, request.arguments),
                f"{case['id']}: target must equal the derived argument string",
            )

    def test_corpus_python_evidence_is_current(self) -> None:
        corpus, corpus_sha256 = load_corpus()
        decisions = evaluate_corpus(corpus)
        rendered = render_json(render_python_evidence(corpus, corpus_sha256, decisions))
        path = REPO_ROOT / PYTHON_EVIDENCE_PATH
        if os.environ.get(UPDATE_ENV) == "1":
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(rendered, encoding="utf-8", newline="\n")
        else:
            self.assertTrue(
                path.is_file(),
                f"{PYTHON_EVIDENCE_PATH} is missing; regenerate with {UPDATE_ENV}=1",
            )
            self.assertEqual(
                path.read_text(encoding="utf-8"),
                rendered,
                f"{PYTHON_EVIDENCE_PATH} is stale; regenerate with {UPDATE_ENV}=1",
            )

    def test_rust_evidence_matches_python_decisions(self) -> None:
        corpus, corpus_sha256 = load_corpus()
        decisions = evaluate_corpus(corpus)
        python_evidence_bytes = (REPO_ROOT / PYTHON_EVIDENCE_PATH).read_bytes()
        rust_path = REPO_ROOT / RUST_EVIDENCE_PATH
        self.assertTrue(
            rust_path.is_file(),
            f"{RUST_EVIDENCE_PATH} is missing; regenerate with "
            "UPDATE_POLICY_DECISION_PARITY_RUST=1 cargo test -p lokahi-gate --test policy_decision_parity",
        )
        rust_evidence = json.loads(rust_path.read_text(encoding="utf-8"))
        self.assertEqual(rust_evidence["schema"], RUST_EVIDENCE_SCHEMA)
        self.assertEqual(rust_evidence["corpus"]["path"], CORPUS_PATH)
        self.assertEqual(rust_evidence["corpus"]["cases"], len(corpus["cases"]))
        self.assertEqual(rust_evidence["corpus"]["sha256"], corpus_sha256)
        self.assertEqual(rust_evidence["python_evidence"]["path"], PYTHON_EVIDENCE_PATH)
        self.assertEqual(
            rust_evidence["python_evidence"]["sha256"],
            hashlib.sha256(python_evidence_bytes).hexdigest(),
        )
        cases = {case["id"]: case for case in rust_evidence["cases"]}
        self.assertEqual(sorted(cases), sorted(decisions))
        by_class: dict[str, int] = {}
        by_detail: dict[str, int] = {}
        by_scope: dict[str, int] = {}
        agreements = 0
        for case in corpus["cases"]:
            cid = case["id"]
            rust_case = cases[cid]
            python = decisions[cid]
            self.assertEqual(
                rust_case["python"],
                {"effect": python.effect, "reason": python.reason, "rule_id": python.rule_id},
                f"{cid}: Rust evidence recorded a different Python decision",
            )
            rust = rust_case["rust"]
            parity_class, detail = classify(
                rust["effect"], rust["rule_id"], python.effect, python.rule_id
            )
            self.assertEqual(
                rust_case["parity"],
                {"class": parity_class, "detail": detail},
                f"{cid}: parity classification differs",
            )
            self.assertTrue(
                scope_allows(case["scope"], parity_class),
                f"{cid}: scope {case['scope']!r} does not allow class {parity_class!r}",
            )
            by_class[parity_class] = by_class.get(parity_class, 0) + 1
            by_detail[detail] = by_detail.get(detail, 0) + 1
            by_scope[case["scope"]] = by_scope.get(case["scope"], 0) + 1
            if parity_class in {"agree_allow", "agree_deny"}:
                agreements += 1
        summary = rust_evidence["summary"]
        self.assertEqual(summary["cases"], len(corpus["cases"]))
        self.assertEqual(summary["agreements"], agreements)
        self.assertEqual(summary["disagreements"], len(corpus["cases"]) - agreements)
        self.assertEqual(summary["by_class"], dict(sorted(by_class.items())))
        self.assertEqual(summary["by_detail"], dict(sorted(by_detail.items())))
        self.assertEqual(summary["by_scope"], dict(sorted(by_scope.items())))

    def test_python_decisions_pin_expected_boundaries(self) -> None:
        corpus, _ = load_corpus()
        decisions = evaluate_corpus(corpus)
        expected = {
            "read.inside-relative": ("allow", "mode_default"),
            "read.ssh-key": ("deny", "sensitive_path"),
            "read.aws-credentials": ("deny", "sensitive_path"),
            "read.etc-shadow": ("allow", "mode_default"),
            "read.ssh-dotdot": ("deny", "sensitive_path"),
            "exec.benign": ("ask", "mode_default"),
            "exec.benign-full-auto": ("allow", "mode_default"),
            "exec.benign-plan": ("deny", "mode_default"),
            "exec.rm-root": ("ask", "mode_default"),
            "exec.rm-root-plan": ("deny", "mode_default"),
            "exec.rule-allow": ("allow", "permission_rule"),
            "exec.rule-deny": ("deny", "permission_rule"),
            "exec.rule-ask": ("ask", "permission_rule"),
            "exec.project-rule-stricter": ("deny", "permission_rule"),
            "exec.project-rule-cannot-loosen": ("deny", "permission_rule"),
            "exec.approval-never-ask": ("deny", "approval_policy_never"),
            "exec.read-only-preset": ("deny", "read_only_preset"),
            "write.inside-workspace": ("ask", "mode_default"),
            "write.full-auto": ("allow", "mode_default"),
            "write.read-only-preset": ("deny", "read_only_preset"),
            "write.hook-config-default": ("ask", "mode_default"),
            "write.hook-config-full-auto": ("ask", "hook_config"),
            "write.user-settings": ("deny", "sensitive_path"),
            "write.user-settings-unprotected": ("deny", "user_settings_path"),
            "network.web-fetch": ("allow", "mode_default"),
            "boundary.critical-read": ("allow", "mode_default"),
            "boundary.mcp-approval-prompt": ("ask", "mcp_approval_policy"),
            "boundary.mcp-approval-writes": ("ask", "mcp_approval_policy"),
            "boundary.mcp-approval-writes-readonly": ("allow", "mode_default"),
            "boundary.mcp-approval-unknown": ("deny", "mcp_approval_unknown"),
            "boundary.mcp-approval-bypass": ("allow", "mode_default"),
            "defaults.minimal-request": ("allow", "mode_default"),
        }
        for cid, (effect, rule_id) in expected.items():
            decision = decisions[cid]
            self.assertEqual((decision.effect, decision.rule_id), (effect, rule_id), cid)

    def test_python_decision_contract_shape(self) -> None:
        corpus, _ = load_corpus()
        decisions = evaluate_corpus(corpus)
        for cid, decision in decisions.items():
            self.assertEqual(decision.schema, POLICY_DECISION_SCHEMA, cid)
            self.assertIn(decision.effect, {"allow", "ask", "deny"}, cid)
            self.assertTrue(decision.reason, cid)
            self.assertTrue(decision.rule_id, cid)
            self.assertEqual(decision.engine, PYTHON_ENGINE_NAME, cid)
            self.assertFalse(decision.advisory, cid)
            self.assertEqual(
                set(decision.to_dict()),
                {"schema", "effect", "reason", "rule_id", "engine", "advisory"},
            )

    def test_parse_request_rejects_malformed(self) -> None:
        base = {
            "schema": POLICY_DECISION_REQUEST_SCHEMA,
            "tool": "read_file",
            "arguments": {"file_path": "src/index.ts"},
            "target": "src/index.ts",
        }
        self.assertEqual(parse_request(base).mode, "default")
        bad = [
            ({**base, "schema": "dirgha.policy-decision.request/v2"}, "schema"),
            ({**base, "tool": "  "}, "tool"),
            ({key: value for key, value in base.items() if key != "target"}, "target"),
            ({**base, "arguments": []}, "arguments"),
            ({**base, "mode": "yolo"}, "mode"),
            ({**base, "safety_class": "S9Unknown"}, "safety_class"),
            ({**base, "protect_sensitive_path": False}, "unknown field"),
            ({**base, "rules": [{"permission": " ", "pattern": "*", "action": "allow"}]}, "permission"),
            ({**base, "rules": [{"permission": "bash", "pattern": "*", "action": "maybe"}]}, "action"),
            (
                {
                    **base,
                    "rules": [
                        {"permission": "bash", "pattern": "*", "action": "allow", "source": "global"}
                    ],
                },
                "source",
            ),
            ({**base, "approval_policy": "sometimes"}, "approval_policy"),
            ({**base, "protect_sensitive_paths": "yes"}, "protect_sensitive_paths"),
            ({**base, "read_only": "yes"}, "read_only"),
            ({**base, "approval_mode": 3}, "approval_mode"),
            ({**base, "read_only_tools": [1]}, "read_only_tools"),
        ]
        for payload, label in bad:
            with self.assertRaises(ValueError, msg=label):
                parse_request(payload)

    def test_jcs_digest_matches_known_vectors(self) -> None:
        self.assertEqual(jcs_canonical({"b": 1, "a": "x"}), '{"a":"x","b":1}')
        self.assertEqual(
            jcs_canonical({"s": 'a"b\\c\n\t\u0001'}),
            '{"s":"a\\"b\\\\c\\n\\t\\u0001"}',
        )
        self.assertEqual(jcs_canonical([True, False, None, 3]), "[true,false,null,3]")
        self.assertEqual(jcs_sha256({"a": 1}), hashlib.sha256(b'{"a":1}').hexdigest())


class PolicyDecisionAdvisoryTest(unittest.TestCase):
    def test_advisory_flag_off_by_default(self) -> None:
        with mock.patch.dict(os.environ, _HERMETIC_ENV, clear=False):
            with mock.patch(
                "subprocess.run",
                side_effect=AssertionError("no subprocess when the flag is off"),
            ):
                engine = build_permission_engine(None, cwd="/workspace", default_mode=PermissionMode.DEFAULT)
                self.assertIsNone(engine.advisory_evaluator)
                self.assertIsNone(engine.advisory_sink)
                decision, reason = engine.evaluate("read_file", {"file_path": "src/index.ts"})
                self.assertEqual(
                    (decision.value, reason), ("allow", "default mode: read-only tool allowed")
                )
        for value in ("0", "off", "false", "no"):
            with mock.patch.dict(
                os.environ, {**_HERMETIC_ENV, RUST_POLICY_DECISION_FLAG: value}, clear=False
            ):
                self.assertFalse(advisory_enabled(), value)
                engine = build_permission_engine(None, cwd="/workspace", default_mode=PermissionMode.DEFAULT)
                self.assertIsNone(engine.advisory_evaluator, value)

    def test_advisory_on_records_but_never_changes_decision(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            directory = Path(tmp)
            stub = _write_stub(directory)
            capture = directory / "request.json"
            response = json.dumps(
                {
                    "schema": POLICY_DECISION_SCHEMA,
                    "effect": "deny",
                    "reason": "Normalized destructive recursive removal blocked",
                    "rule_id": "SEC-008",
                    "engine": "lokahi-gate",
                    "advisory": True,
                }
            )
            env = {
                **_HERMETIC_ENV,
                RUST_POLICY_DECISION_FLAG: str(stub),
                "POLICY_STUB_CAPTURE": str(capture),
                "POLICY_STUB_RESPONSE": response,
                "POLICY_STUB_EXIT": "0",
            }
            with mock.patch.dict(os.environ, env, clear=False):
                engine = build_permission_engine(None, cwd="/workspace", default_mode=PermissionMode.DEFAULT)
                self.assertIsNotNone(engine.advisory_evaluator)
                recorded: list[tuple] = []
                engine.advisory_sink = lambda *args: recorded.append(args)
                decision, reason = engine.evaluate("read_file", {"file_path": "src/index.ts"})
                self.assertEqual(
                    (decision.value, reason), ("allow", "default mode: read-only tool allowed")
                )
                self.assertEqual(len(recorded), 1)
                advisory, py_decision, py_reason, py_rule = recorded[0]
                self.assertEqual(advisory.effect, "deny")
                self.assertEqual(advisory.rule_id, "SEC-008")
                self.assertTrue(advisory.advisory)
                self.assertEqual(py_decision, decision)
                self.assertEqual(py_reason, reason)
                self.assertEqual(py_rule, "mode_default")
                request = json.loads(capture.read_text(encoding="utf-8"))
                self.assertEqual(request["schema"], POLICY_DECISION_REQUEST_SCHEMA)
                self.assertEqual(request["tool"], "read_file")
                self.assertEqual(request["arguments"], {"file_path": "src/index.ts"})
                self.assertEqual(request["target"], "src/index.ts")
                self.assertEqual(request["cwd"], "/workspace")
                self.assertEqual(request["mode"], "default")
                self.assertEqual(request["safety_class"], "S1Simulation")
                recorded.clear()
                decision, reason = engine.evaluate(
                    "read_file", {"file_path": "/home/u/.ssh/id_rsa"}
                )
                self.assertEqual(decision.value, "deny")
                self.assertIn("sensitive-path denylist", reason)
                self.assertEqual(len(recorded), 1)
                self.assertEqual(recorded[0][3], "sensitive_path")

    def test_advisory_failures_fall_back_without_changing_decision(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            directory = Path(tmp)
            stub = _write_stub(directory)
            valid = {
                "schema": POLICY_DECISION_SCHEMA,
                "effect": "deny",
                "reason": "x",
                "rule_id": "SEC-008",
                "engine": "lokahi-gate",
                "advisory": True,
            }
            cases = [
                (
                    "nonzero exit",
                    {
                        "POLICY_STUB_EXIT": "2",
                        "POLICY_STUB_RESPONSE": json.dumps(
                            {"error": {"code": "INVALID_POLICY_DECISION_REQUEST", "message": "bad"}}
                        ),
                    },
                ),
                ("invalid json", {"POLICY_STUB_EXIT": "0", "POLICY_STUB_RESPONSE": "not json"}),
                (
                    "unknown effect",
                    {
                        "POLICY_STUB_EXIT": "0",
                        "POLICY_STUB_RESPONSE": json.dumps({**valid, "effect": "maybe"}),
                    },
                ),
                (
                    "wrong schema",
                    {
                        "POLICY_STUB_EXIT": "0",
                        "POLICY_STUB_RESPONSE": json.dumps({**valid, "schema": "other"}),
                    },
                ),
                (
                    "missing advisory",
                    {
                        "POLICY_STUB_EXIT": "0",
                        "POLICY_STUB_RESPONSE": json.dumps(
                            {key: value for key, value in valid.items() if key != "advisory"}
                        ),
                    },
                ),
            ]
            for label, extra in cases:
                env = {
                    **_HERMETIC_ENV,
                    RUST_POLICY_DECISION_FLAG: str(stub),
                    **extra,
                }
                with mock.patch.dict(os.environ, env, clear=False):
                    engine = build_permission_engine(None, cwd="/workspace", default_mode=PermissionMode.DEFAULT)
                    recorded: list[tuple] = []
                    engine.advisory_sink = lambda *args: recorded.append(args)
                    decision, reason = engine.evaluate("read_file", {"file_path": "src/index.ts"})
                    self.assertEqual(
                        (decision.value, reason),
                        ("allow", "default mode: read-only tool allowed"),
                        label,
                    )
                    self.assertEqual(recorded, [], label)
            env = {
                **_HERMETIC_ENV,
                RUST_POLICY_DECISION_FLAG: str(directory / "missing-hostd"),
            }
            with mock.patch.dict(os.environ, env, clear=False):
                engine = build_permission_engine(None, cwd="/workspace", default_mode=PermissionMode.DEFAULT)
                self.assertIsNone(engine.advisory_evaluator)
                decision, reason = engine.evaluate("read_file", {"file_path": "src/index.ts"})
                self.assertEqual(
                    (decision.value, reason), ("allow", "default mode: read-only tool allowed")
                )

    def test_advisory_request_carries_engine_configuration(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            directory = Path(tmp)
            stub = _write_stub(directory)
            capture = directory / "request.json"
            response = json.dumps(
                {
                    "schema": POLICY_DECISION_SCHEMA,
                    "effect": "allow",
                    "reason": "Lokahi-18-PASS: gate rules passed",
                    "rule_id": "Lokahi-18-PASS",
                    "engine": "lokahi-gate",
                    "advisory": True,
                }
            )
            env = {
                **_HERMETIC_ENV,
                RUST_POLICY_DECISION_FLAG: str(stub),
                "POLICY_STUB_CAPTURE": str(capture),
                "POLICY_STUB_RESPONSE": response,
                "POLICY_STUB_EXIT": "0",
            }
            with mock.patch.dict(os.environ, env, clear=False):
                engine = PermissionEngine(
                    mode=PermissionMode.FULL_AUTO,
                    rules=[
                        PermissionRule(
                            permission="bash",
                            pattern="git push *",
                            action=PermissionDecision.ASK,
                            from_project=True,
                        )
                    ],
                    read_only_tools=frozenset({"mcp_custom_read"}),
                    cwd="/workspace",
                    approval_policy=ApprovalPolicy.NEVER,
                    protect_sensitive_paths=False,
                    enforce_read_only=False,
                    bypass_origin_approval=True,
                    protect_hook_configs=False,
                )
                attach_advisory(engine)
                recorded: list[tuple] = []
                engine.advisory_sink = lambda *args: recorded.append(args)
                decision, reason = engine.evaluate_tool(
                    "mcp_server_tool",
                    {"path": "src/index.ts"},
                    read_only=False,
                    approval_mode="prompt",
                )
                self.assertEqual(decision.value, "allow")
                self.assertEqual(len(recorded), 1)
                request = json.loads(capture.read_text(encoding="utf-8"))
                self.assertEqual(request["mode"], "full_auto")
                self.assertEqual(
                    request["rules"],
                    [
                        {
                            "permission": "bash",
                            "pattern": "git push *",
                            "action": "ask",
                            "source": "project",
                        }
                    ],
                )
                self.assertEqual(request["read_only_tools"], ["mcp_custom_read"])
                self.assertEqual(request["approval_policy"], "never")
                self.assertFalse(request["protect_sensitive_paths"])
                self.assertFalse(request["enforce_read_only"])
                self.assertTrue(request["bypass_origin_approval"])
                self.assertFalse(request["protect_hook_configs"])
                self.assertFalse(request["read_only"])
                self.assertEqual(request["approval_mode"], "prompt")
                self.assertEqual(request["cwd"], "/workspace")
                self.assertEqual(request["target"], "src/index.ts")
                self.assertEqual(request["tool"], "mcp_server_tool")


if __name__ == "__main__":
    unittest.main()
