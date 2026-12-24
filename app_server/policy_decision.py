"""Shared policy-decision contract and advisory lokahi-gate client.

Phase 2 slice 1 of the Rust runtime conversion
(``docs/architecture/POLICY-DECISION-CONTRACT.md``): one input shape
(``dirgha.policy-decision.request/v1``) and one decision shape
(``dirgha.policy-decision/v1``) shared by the Python permission engine
(``app_server._upstream.core.harness.permissions.PermissionEngine``) and the
Rust ``lokahi-gate`` crate.

The Python engine stays the enforcing decision-maker. ``lokahi-gate`` runs
advisory-only behind ``DIRGHA_RUST_POLICY_DECISION`` (off by default): when the
flag is set, ``build_permission_engine`` attaches an advisory evaluator that
sends each call to ``dirgha-hostd policy-decision`` and records the Rust
decision through a sink. The Python decision and reason are never changed, and
a missing binary, non-zero exit, malformed output or timeout is logged and
ignored.

Flag values: unset, empty, ``0``, ``false``, ``off`` and ``no`` keep the
advisory off. ``1``, ``true``, ``on``, ``yes`` and ``auto`` resolve the
``dirgha-hostd`` binary from the frozen sidecar bundle, then ``PATH``, then the
repo release build. Any other value is treated as an explicit binary path.
"""

from __future__ import annotations

import json
import logging
import os
import shutil
import subprocess
import sys
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Callable, Mapping

from app_server._upstream.core.domain.execution_security import ApprovalPolicy
from app_server._upstream.core.harness.permissions import (
    PermissionDecision,
    PermissionEngine,
    PermissionMode,
    PermissionRule,
    evaluated_command,
)

_LOGGER = logging.getLogger(__name__)

#: Schema identifier of a policy-decision request.
POLICY_DECISION_REQUEST_SCHEMA = "dirgha.policy-decision.request/v1"
#: Schema identifier of a policy decision.
POLICY_DECISION_SCHEMA = "dirgha.policy-decision/v1"
#: Flag selecting the advisory Rust ``lokahi-gate`` second opinion.
RUST_POLICY_DECISION_FLAG = "DIRGHA_RUST_POLICY_DECISION"
#: Engine name carried on decisions produced by the Python permission engine.
PYTHON_ENGINE_NAME = "python-permission-engine"

_HOSTD_BINARY = "dirgha-hostd"
_HOSTD_SUBCOMMAND = "policy-decision"
_NATIVE_TIMEOUT_SECONDS = 10.0
_ON_FLAG_VALUES = frozenset({"1", "true", "on", "yes", "auto"})
_OFF_FLAG_VALUES = frozenset({"", "0", "false", "off", "no"})
_EFFECTS = frozenset({"allow", "ask", "deny"})
_MODES = frozenset({"default", "plan", "full_auto"})
_RULE_ACTIONS = frozenset({"allow", "ask", "deny"})
_RULE_SOURCES = frozenset({"user", "project"})
_APPROVAL_POLICIES = frozenset({"on_request", "never"})
_SAFETY_CLASSES = frozenset({"S0ReadOnly", "S1Simulation", "S2HardwareOrCritical"})
_REQUEST_KEYS = frozenset(
    {
        "schema",
        "tool",
        "arguments",
        "target",
        "cwd",
        "mode",
        "rules",
        "read_only_tools",
        "approval_policy",
        "protect_sensitive_paths",
        "enforce_read_only",
        "bypass_origin_approval",
        "protect_hook_configs",
        "safety_class",
        "read_only",
        "approval_mode",
    }
)


class _NativePolicyDecisionError(Exception):
    """The Rust CLI could not produce a trustworthy decision."""


@dataclass(frozen=True)
class PolicyRule:
    """One ordered ``(permission, pattern) -> action`` rule."""

    permission: str
    pattern: str
    action: str
    source: str = "user"

    def to_dict(self) -> dict[str, str]:
        return {
            "permission": self.permission,
            "pattern": self.pattern,
            "action": self.action,
            "source": self.source,
        }


@dataclass(frozen=True)
class PolicyDecisionRequest:
    """Shared input contract (``dirgha.policy-decision.request/v1``)."""

    tool: str
    arguments: Mapping[str, Any]
    target: str
    cwd: str = ""
    mode: str = "default"
    rules: tuple[PolicyRule, ...] = ()
    read_only_tools: tuple[str, ...] = ()
    approval_policy: str = "on_request"
    protect_sensitive_paths: bool = True
    enforce_read_only: bool = False
    bypass_origin_approval: bool = False
    protect_hook_configs: bool = True
    safety_class: str = "S1Simulation"
    read_only: bool | None = None
    approval_mode: str | None = None
    schema: str = POLICY_DECISION_REQUEST_SCHEMA

    def to_dict(self) -> dict[str, Any]:
        payload: dict[str, Any] = {
            "schema": self.schema,
            "tool": self.tool,
            "arguments": dict(self.arguments),
            "target": self.target,
            "cwd": self.cwd,
            "mode": self.mode,
            "rules": [rule.to_dict() for rule in self.rules],
            "read_only_tools": list(self.read_only_tools),
            "approval_policy": self.approval_policy,
            "protect_sensitive_paths": self.protect_sensitive_paths,
            "enforce_read_only": self.enforce_read_only,
            "bypass_origin_approval": self.bypass_origin_approval,
            "protect_hook_configs": self.protect_hook_configs,
            "safety_class": self.safety_class,
        }
        if self.read_only is not None:
            payload["read_only"] = self.read_only
        if self.approval_mode is not None:
            payload["approval_mode"] = self.approval_mode
        return payload


@dataclass(frozen=True)
class PolicyDecision:
    """Shared decision contract (``dirgha.policy-decision/v1``)."""

    effect: str
    reason: str
    rule_id: str
    engine: str
    advisory: bool
    schema: str = POLICY_DECISION_SCHEMA

    def to_dict(self) -> dict[str, Any]:
        return {
            "schema": self.schema,
            "effect": self.effect,
            "reason": self.reason,
            "rule_id": self.rule_id,
            "engine": self.engine,
            "advisory": self.advisory,
        }


def parse_request(payload: Mapping[str, Any]) -> PolicyDecisionRequest:
    """Validate a request object against the contract, applying its defaults.

    Unknown fields are rejected so a misspelled flag cannot silently fall back
    to a default (the Rust side uses ``deny_unknown_fields`` for the same
    reason).
    """

    if not isinstance(payload, Mapping):
        raise ValueError("policy-decision request must be a JSON object")
    unknown = sorted(set(payload) - _REQUEST_KEYS)
    if unknown:
        raise ValueError(f"policy-decision request has unknown field {unknown[0]!r}")
    schema = payload.get("schema")
    if schema != POLICY_DECISION_REQUEST_SCHEMA:
        raise ValueError(
            f"unsupported schema {schema!r}; expected {POLICY_DECISION_REQUEST_SCHEMA!r}"
        )
    tool = payload.get("tool")
    if not isinstance(tool, str) or not tool.strip():
        raise ValueError("tool must be a non-empty string")
    arguments = payload.get("arguments")
    if not isinstance(arguments, Mapping):
        raise ValueError("arguments must be a JSON object")
    target = payload.get("target")
    if not isinstance(target, str):
        raise ValueError("target must be a string")
    cwd = payload.get("cwd", "")
    if not isinstance(cwd, str):
        raise ValueError("cwd must be a string")
    mode = payload.get("mode", "default")
    if mode not in _MODES:
        raise ValueError(f"mode must be one of {sorted(_MODES)}")
    rules_raw = payload.get("rules", [])
    if not isinstance(rules_raw, list):
        raise ValueError("rules must be an array")
    rules: list[PolicyRule] = []
    for index, raw in enumerate(rules_raw):
        if not isinstance(raw, Mapping):
            raise ValueError(f"rules[{index}] must be an object")
        unknown_rule = sorted(set(raw) - {"permission", "pattern", "action", "source"})
        if unknown_rule:
            raise ValueError(f"rules[{index}] has unknown field {unknown_rule[0]!r}")
        permission = raw.get("permission")
        if not isinstance(permission, str) or not permission.strip():
            raise ValueError(f"rules[{index}].permission must be a non-empty string")
        pattern = raw.get("pattern")
        if not isinstance(pattern, str):
            raise ValueError(f"rules[{index}].pattern must be a string")
        action = raw.get("action")
        if action not in _RULE_ACTIONS:
            raise ValueError(f"rules[{index}].action must be one of {sorted(_RULE_ACTIONS)}")
        source = raw.get("source", "user")
        if source not in _RULE_SOURCES:
            raise ValueError(f"rules[{index}].source must be one of {sorted(_RULE_SOURCES)}")
        rules.append(
            PolicyRule(permission=permission, pattern=pattern, action=action, source=source)
        )
    read_only_tools_raw = payload.get("read_only_tools", [])
    if not isinstance(read_only_tools_raw, list) or not all(
        isinstance(name, str) for name in read_only_tools_raw
    ):
        raise ValueError("read_only_tools must be an array of strings")
    approval_policy = payload.get("approval_policy", "on_request")
    if approval_policy not in _APPROVAL_POLICIES:
        raise ValueError(f"approval_policy must be one of {sorted(_APPROVAL_POLICIES)}")
    flags: dict[str, bool] = {}
    for name, default in (
        ("protect_sensitive_paths", True),
        ("enforce_read_only", False),
        ("bypass_origin_approval", False),
        ("protect_hook_configs", True),
    ):
        value = payload.get(name, default)
        if not isinstance(value, bool):
            raise ValueError(f"{name} must be a boolean")
        flags[name] = value
    safety_class = payload.get("safety_class", "S1Simulation")
    if safety_class not in _SAFETY_CLASSES:
        raise ValueError(f"safety_class must be one of {sorted(_SAFETY_CLASSES)}")
    read_only = payload.get("read_only")
    if read_only is not None and not isinstance(read_only, bool):
        raise ValueError("read_only must be a boolean or null")
    approval_mode = payload.get("approval_mode")
    if approval_mode is not None and not isinstance(approval_mode, str):
        raise ValueError("approval_mode must be a string or null")
    return PolicyDecisionRequest(
        tool=tool,
        arguments=dict(arguments),
        target=target,
        cwd=cwd,
        mode=mode,
        rules=tuple(rules),
        read_only_tools=tuple(read_only_tools_raw),
        approval_policy=approval_policy,
        protect_sensitive_paths=flags["protect_sensitive_paths"],
        enforce_read_only=flags["enforce_read_only"],
        bypass_origin_approval=flags["bypass_origin_approval"],
        protect_hook_configs=flags["protect_hook_configs"],
        safety_class=safety_class,
        read_only=read_only,
        approval_mode=approval_mode,
    )


def engine_from_request(request: PolicyDecisionRequest) -> PermissionEngine:
    """Build the Python permission engine a contract request describes."""

    rules = [
        PermissionRule(
            permission=rule.permission,
            pattern=rule.pattern,
            action=PermissionDecision(rule.action),
            from_project=rule.source == "project",
        )
        for rule in request.rules
    ]
    return PermissionEngine(
        mode=PermissionMode(request.mode),
        rules=rules,
        read_only_tools=frozenset(request.read_only_tools),
        cwd=request.cwd or None,
        approval_policy=ApprovalPolicy(request.approval_policy),
        protect_sensitive_paths=request.protect_sensitive_paths,
        enforce_read_only=request.enforce_read_only,
        bypass_origin_approval=request.bypass_origin_approval,
        protect_hook_configs=request.protect_hook_configs,
    )


def python_decision(
    engine: PermissionEngine,
    tool_name: str,
    arguments: Mapping[str, object] | None = None,
    *,
    read_only: bool | None = None,
    approval_mode: str | None = None,
) -> PolicyDecision:
    """The Python engine's decision in the shared contract shape."""

    decision, reason, rule_id = engine.evaluate_detailed(
        tool_name, arguments, read_only=read_only, approval_mode=approval_mode
    )
    return PolicyDecision(
        effect=decision.value,
        reason=reason,
        rule_id=rule_id,
        engine=PYTHON_ENGINE_NAME,
        advisory=False,
    )


def python_decision_for_request(request: PolicyDecisionRequest) -> PolicyDecision:
    """Evaluate one contract request with the Python permission engine."""

    engine = engine_from_request(request)
    return python_decision(
        engine,
        request.tool,
        request.arguments,
        read_only=request.read_only,
        approval_mode=request.approval_mode,
    )


def request_from_engine(
    engine: PermissionEngine,
    tool_name: str,
    arguments: Mapping[str, object] | None = None,
    *,
    read_only: bool | None = None,
    approval_mode: str | None = None,
    safety_class: str = "S1Simulation",
) -> PolicyDecisionRequest:
    """Build the contract request for a call the Python engine is evaluating."""

    args = dict(arguments or {})
    rules = tuple(
        PolicyRule(
            permission=rule.permission,
            pattern=rule.pattern,
            action=rule.action.value,
            source="project" if rule.from_project else "user",
        )
        for rule in engine.rules
    )
    approval_mode_value = (
        str(getattr(approval_mode, "value", approval_mode))
        if approval_mode is not None
        else None
    )
    return PolicyDecisionRequest(
        tool=tool_name,
        arguments=args,
        target=evaluated_command(tool_name, args),
        cwd=engine.cwd or "",
        mode=str(getattr(engine.mode, "value", engine.mode)),
        rules=rules,
        read_only_tools=tuple(sorted(engine.read_only_tools)),
        approval_policy=str(getattr(engine.approval_policy, "value", engine.approval_policy)),
        protect_sensitive_paths=engine.protect_sensitive_paths,
        enforce_read_only=engine.enforce_read_only,
        bypass_origin_approval=engine.bypass_origin_approval,
        protect_hook_configs=engine.protect_hook_configs,
        safety_class=safety_class,
        read_only=read_only,
        approval_mode=approval_mode_value,
    )


def advisory_enabled() -> bool:
    """Whether the advisory lokahi-gate second opinion is switched on."""

    raw = os.environ.get(RUST_POLICY_DECISION_FLAG, "").strip().lower()
    return raw not in _OFF_FLAG_VALUES


def _hostd_executable_name() -> str:
    return f"{_HOSTD_BINARY}.exe" if os.name == "nt" else _HOSTD_BINARY


def _bundled_hostd_path() -> Path | None:
    if not getattr(sys, "frozen", False):
        return None
    return Path(sys.executable).resolve().parent / _hostd_executable_name()


def _repo_release_hostd_path() -> Path:
    return (
        Path(__file__).resolve().parent.parent
        / "target"
        / "release"
        / _hostd_executable_name()
    )


def _searched_hostd_locations() -> str:
    locations = []
    if getattr(sys, "frozen", False):
        locations.append("the frozen sidecar bundle")
    locations.append("PATH")
    locations.append("the repo target/release build")
    return ", ".join(locations)


def _resolve_hostd(flag: str) -> str | None:
    if flag.lower() not in _ON_FLAG_VALUES:
        candidate = Path(flag)
        if candidate.is_file():
            return str(candidate)
        return shutil.which(flag)
    bundled = _bundled_hostd_path()
    if bundled is not None and bundled.is_file():
        return str(bundled)
    found = shutil.which(_HOSTD_BINARY)
    if found:
        return found
    repo_build = _repo_release_hostd_path()
    if repo_build.is_file():
        return str(repo_build)
    return None


def _validate_decision(payload: Any) -> PolicyDecision:
    if not isinstance(payload, dict):
        raise _NativePolicyDecisionError("policy-decision output is not a JSON object")
    if payload.get("schema") != POLICY_DECISION_SCHEMA:
        raise _NativePolicyDecisionError(
            f"policy-decision output has unexpected schema {payload.get('schema')!r}"
        )
    effect = payload.get("effect")
    if effect not in _EFFECTS:
        raise _NativePolicyDecisionError(
            f"policy-decision output has unknown effect {effect!r}"
        )
    reason = payload.get("reason")
    if not isinstance(reason, str):
        raise _NativePolicyDecisionError("policy-decision output has no string 'reason'")
    rule_id = payload.get("rule_id")
    if not isinstance(rule_id, str) or not rule_id:
        raise _NativePolicyDecisionError("policy-decision output has no non-empty 'rule_id'")
    engine = payload.get("engine")
    if not isinstance(engine, str) or not engine:
        raise _NativePolicyDecisionError("policy-decision output has no non-empty 'engine'")
    advisory = payload.get("advisory")
    if not isinstance(advisory, bool):
        raise _NativePolicyDecisionError("policy-decision output has no boolean 'advisory'")
    return PolicyDecision(
        effect=effect,
        reason=reason,
        rule_id=rule_id,
        engine=engine,
        advisory=advisory,
    )


def _native_decision(binary: str, request: Mapping[str, Any]) -> PolicyDecision:
    try:
        completed = subprocess.run(
            [binary, _HOSTD_SUBCOMMAND],
            input=json.dumps(request),
            capture_output=True,
            text=True,
            timeout=_NATIVE_TIMEOUT_SECONDS,
            check=False,
        )
    except (OSError, subprocess.SubprocessError) as error:
        raise _NativePolicyDecisionError(
            f"cannot run {binary} {_HOSTD_SUBCOMMAND}: {error}"
        ) from error
    if completed.returncode != 0:
        detail = completed.stderr.strip().splitlines()
        message = f"{_HOSTD_SUBCOMMAND} exited {completed.returncode}"
        if detail:
            message = f"{message}: {detail[-1]}"
        raise _NativePolicyDecisionError(message)
    try:
        payload = json.loads(completed.stdout)
    except json.JSONDecodeError as error:
        raise _NativePolicyDecisionError(
            f"{_HOSTD_SUBCOMMAND} wrote invalid JSON: {error}"
        ) from error
    return _validate_decision(payload)


def log_advisory(
    advisory: PolicyDecision,
    decision: PermissionDecision,
    reason: str,
    rule_id: str,
) -> None:
    """Record one advisory decision; never changes the Python decision."""

    effect = str(getattr(decision, "value", decision))
    if advisory.effect == effect:
        _LOGGER.debug(
            "policy decision advisory: lokahi-gate agrees (%s, %s)",
            effect,
            advisory.rule_id,
        )
        return
    _LOGGER.warning(
        "policy decision advisory: lokahi-gate would %s (%s) while the Python engine "
        "decided %s (%s); advisory only, the Python decision stands",
        advisory.effect,
        advisory.rule_id,
        effect,
        rule_id,
    )


def _advisory_evaluator(
    engine: PermissionEngine, binary: str, *, safety_class: str
) -> Callable[..., PolicyDecision | None]:
    def evaluate(
        tool_name: str,
        arguments: Mapping[str, object] | None = None,
        *,
        read_only: bool | None = None,
        approval_mode: str | None = None,
    ) -> PolicyDecision | None:
        request = request_from_engine(
            engine,
            tool_name,
            arguments,
            read_only=read_only,
            approval_mode=approval_mode,
            safety_class=safety_class,
        )
        try:
            return _native_decision(binary, request.to_dict())
        except _NativePolicyDecisionError as error:
            _LOGGER.warning("policy decision advisory: %s", error)
            return None

    return evaluate


def attach_advisory(engine: PermissionEngine, *, safety_class: str = "S1Simulation") -> PermissionEngine:
    """Attach the advisory lokahi-gate evaluator when the flag is on.

    Off by default: with ``DIRGHA_RUST_POLICY_DECISION`` unset, empty or a
    false value the engine is returned untouched, so every decision and reason
    is identical to the engine without this module.
    """

    if not advisory_enabled():
        return engine
    raw_flag = os.environ.get(RUST_POLICY_DECISION_FLAG, "").strip()
    lowered = raw_flag.lower()
    flag = raw_flag if lowered not in _ON_FLAG_VALUES else "auto"
    binary = _resolve_hostd(flag)
    if binary is None:
        _LOGGER.warning(
            "policy decision advisory: %s=%r: %s binary not found (searched %s); "
            "lokahi-gate advisory stays off",
            RUST_POLICY_DECISION_FLAG,
            raw_flag,
            _HOSTD_BINARY,
            _searched_hostd_locations(),
        )
        return engine
    engine.advisory_evaluator = _advisory_evaluator(engine, binary, safety_class=safety_class)
    engine.advisory_sink = log_advisory
    return engine


__all__ = [
    "POLICY_DECISION_REQUEST_SCHEMA",
    "POLICY_DECISION_SCHEMA",
    "PYTHON_ENGINE_NAME",
    "RUST_POLICY_DECISION_FLAG",
    "PolicyDecision",
    "PolicyDecisionRequest",
    "PolicyRule",
    "advisory_enabled",
    "attach_advisory",
    "engine_from_request",
    "log_advisory",
    "parse_request",
    "python_decision",
    "python_decision_for_request",
    "request_from_engine",
]
